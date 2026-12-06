/**
 * Claim table: which session owns which files.
 *
 * Two agents editing the same tree is not a locking problem — the engine lease already
 * serializes builds. It is an *attribution* problem: when a build fails, whose change is
 * the error? Without an explicit claim, an agent reads a flat error list and starts editing
 * files another session was mid-way through, which hides that session's bug or amplifies it.
 *
 * A claim is deliberately not a lock. It never blocks a write by itself; it makes ownership
 * visible so that crossing a boundary is a decision rather than an accident.
 *
 * Scope: the table lives in the project, so a second DSH process can read it. It is a
 * coordination hint, not a mutex: two processes claiming the same path both record the
 * claim, and the later one overwrites for display purposes. The engine lease remains the
 * only hard serialization.
 *
 * @module unreal-agentkit/lib/claims
 */

// @ts-check

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'

/** Claims live in the git-ignored scratch area, beside the cache. */
export function claimsPath(projectDir) {
  return join(projectDir, 'Saved', 'AgentScratch', 'claims.json')
}

/**
 * @typedef {object} Claim
 * @property {string} path Project-relative file or directory prefix, forward slashes.
 * @property {string} session The claiming session id.
 * @property {string} [note] Why it was claimed.
 * @property {number} at Epoch ms.
 */

/**
 * @typedef {object} ClaimTable
 * @property {Claim[]} claims
 */

/**
 * Read the table, tolerating a missing or corrupt file.
 * @param {string} projectDir
 * @returns {ClaimTable}
 */
export function readClaims(projectDir) {
  const path = claimsPath(projectDir)
  if (!existsSync(path)) return { claims: [] }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    const claims = Array.isArray(parsed?.claims) ? parsed.claims : []
    return {
      claims: claims.filter((claim) =>
        claim !== null && typeof claim === 'object'
        && typeof claim.path === 'string' && typeof claim.session === 'string'),
    }
  } catch {
    return { claims: [] }
  }
}

/**
 * Write the table atomically, so a concurrent reader never sees a partial file.
 * @param {string} projectDir
 * @param {ClaimTable} table
 */
function writeClaims(projectDir, table) {
  const path = claimsPath(projectDir)
  try {
    mkdirSync(join(projectDir, 'Saved', 'AgentScratch'), { recursive: true })
    const temp = `${path}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify({ version: 1, claims: table.claims }, null, 2), 'utf8')
    renameSync(temp, path)
  } catch {
    // A claim table that cannot be written must not fail the tool call; the in-memory
    // behaviour still holds for this process.
  }
}

/**
 * Normalise a path for comparison: forward slashes, no leading `./`, no trailing slash.
 * @param {string} value
 * @returns {string}
 */
export function normalizeClaimPath(value) {
  return value
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '')
}

/**
 * Whether a target falls under a claim.
 *
 * A claim on `Source/Game/` covers everything beneath it; a claim on one file covers only
 * that file. Comparison is case-insensitive, matching Windows path semantics.
 *
 * @param {string} claimPath
 * @param {string} target
 * @returns {boolean}
 */
export function claimCovers(claimPath, target) {
  const claim = normalizeClaimPath(claimPath).toLowerCase()
  const file = normalizeClaimPath(target).toLowerCase()
  if (claim.length === 0) return false
  if (claim === file) return true
  return file.startsWith(`${claim}/`)
}

/**
 * The session that owns a path, if any. A directory claim beats nothing; the most specific
 * claim wins when several cover the same file.
 *
 * @param {ClaimTable} table
 * @param {string} target
 * @returns {Claim | undefined}
 */
export function ownerOf(table, target) {
  /** @type {Claim | undefined} */
  let best
  for (const claim of table.claims) {
    if (!claimCovers(claim.path, target)) continue
    if (best === undefined || normalizeClaimPath(claim.path).length > normalizeClaimPath(best.path).length) {
      best = claim
    }
  }
  return best
}

/**
 * Every claim held by one session.
 * @param {ClaimTable} table
 * @param {string} session
 * @returns {Claim[]}
 */
export function claimsOf(table, session) {
  return table.claims.filter((claim) => claim.session === session)
}

/**
 * Whether a path is inside the session's own write set.
 * @param {ClaimTable} table
 * @param {string} session
 * @param {string} target
 * @returns {boolean}
 */
export function inWriteSet(table, session, target) {
  const owner = ownerOf(table, target)
  return owner !== undefined && owner.session === session
}

/**
 * Claim paths for a session.
 *
 * A path already claimed by the same session is refreshed rather than duplicated; a path
 * claimed by another session is *taken over*, which is exactly the deliberate act the caller
 * is performing.
 *
 * @param {object} options
 * @param {string} projectDir
 * @param {string} session
 * @param {string[]} paths
 * @param {string} [note]
 * @returns {{ claimed: string[], takenOver: { path: string, from: string }[], overlaps: { path: string, from: string }[], owner: string }}
 */
export function claimPaths(options) {
  const table = readClaims(options.projectDir)
  /** @type {string[]} */
  const claimed = []
  /** @type {{ path: string, from: string }[]} */
  const takenOver = []
  /** @type {{ path: string, from: string }[]} */
  const overlaps = []

  for (const raw of options.paths) {
    const path = normalizeClaimPath(raw)
    if (path.length === 0) continue
    const existing = ownerOf(table, path)
    if (existing !== undefined && existing.session !== options.session) {
      // Only an exact-path conflict is a takeover: replacing a broader claim would strip the
      // other session of every file it owned under that directory. A broader or narrower
      // overlapping claim is left in place and `ownerOf` resolves by specificity.
      if (normalizeClaimPath(existing.path) === path) {
        takenOver.push({ path: existing.path, from: existing.session })
        table.claims = table.claims.filter((claim) => claim !== existing)
      } else {
        overlaps.push({ path: existing.path, from: existing.session })
      }
    }
    table.claims = table.claims.filter((claim) =>
      !(claim.session === options.session && normalizeClaimPath(claim.path) === path))
    table.claims.push({
      path,
      session: options.session,
      ...(options.note === undefined ? {} : { note: options.note }),
      at: Date.now(),
    })
    claimed.push(path)
  }

  writeClaims(options.projectDir, table)
  return { claimed, takenOver, overlaps, owner: options.session }
}

/**
 * Release a session's claims. With no paths, release everything it holds.
 * @param {object} options
 * @param {string} projectDir
 * @param {string} session
 * @param {string[]} [paths]
 * @returns {{ released: string[] }}
 */
export function releaseClaims(options) {
  const table = readClaims(options.projectDir)
  /** @type {string[]} */
  const released = []

  if (options.paths === undefined || options.paths.length === 0) {
    for (const claim of claimsOf(table, options.session)) released.push(claim.path)
    table.claims = table.claims.filter((claim) => claim.session !== options.session)
  } else {
    const targets = new Set(options.paths.map(normalizeClaimPath))
    for (const claim of claimsOf(table, options.session)) {
      if (!targets.has(normalizeClaimPath(claim.path))) continue
      released.push(claim.path)
      table.claims = table.claims.filter((entry) => entry !== claim)
    }
  }

  writeClaims(options.projectDir, table)
  return { released }
}

/**
 * A session id for the running tool call.
 *
 * The value is used only as a label in the claim table; when the host gives no session, a
 * stable per-process fallback keeps claims attributable to *this* agent rather than to
 * everyone.
 *
 * @param {any} exec Tool execution context.
 * @returns {string}
 */
export function sessionIdOf(exec) {
  const candidates = [
    exec?.agent?.session?.id,
    exec?.agent?.sessionId,
    exec?.session?.id,
    exec?.sessionId,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate
  }
  // No session information: name this process, so claims are still distinguishable.
  return `process-${process.pid}`
}

/**
 * Drop the claims this session acquired implicitly, by writing a file.
 *
 * A claim's job is to attribute errors and to make crossing a boundary explicit. Once a build has
 * proved the session's files compile, neither applies, and the claim only lingers — so it is
 * released. Claims a human made deliberately are never touched: they carry no `auto:` note, and
 * removing them would discard a stated intent on the strength of one build.
 *
 * @param {object} options
 * @param {string} projectDir
 * @param {string} session
 * @returns {{ released: string[] }}
 */
export function releaseAutoClaims(options) {
  const table = readClaims(options.projectDir)
  /** @type {string[]} */
  const released = []

  for (const claim of claimsOf(table, options.session)) {
    if (!String(claim.note ?? '').startsWith('auto:')) continue
    released.push(claim.path)
    table.claims = table.claims.filter((entry) => entry !== claim)
  }

  if (released.length > 0) writeClaims(options.projectDir, table)
  return { released }
}
