/**
 * Build-error attribution and pre-build change detection.
 *
 * A flat error list makes an agent treat every error as its own, including errors another
 * session introduced. It then edits a file someone else is mid-way through, which either
 * hides that session's bug or amplifies it. Attribution turns the list into "mine", "theirs",
 * and "nobody's" so the default action is to fix your own group only.
 *
 * The same record answers a cheaper question before a build starts: did anything outside my
 * write set change since the last build? That is a timeline signal, not a lock — knowing the
 * ground moved stops an agent chasing errors that are not its own.
 *
 * @module unreal-agentkit/lib/build-attribution
 */

// @ts-check

import { statSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { ownerOf } from './claims.js'

/**
 * @typedef {object} Attribution
 * @property {{ file: string, line?: number, message: string, code?: string }[]} mine Errors in files this session claimed.
 * @property {{ file: string, line?: number, message: string, code?: string, owner: string }[]} others Errors in files another session claimed.
 * @property {{ file: string, line?: number, message: string, code?: string }[]} unowned Errors in files nobody claimed.
 * @property {string[]} instructions What the caller should do about each group that is not empty.
 */

/**
 * Split diagnostics by which session owns the file.
 *
 * @param {object} input
 * @param {{ file?: string, line?: number, message: string, code?: string }[]} input.errors
 * @param {import('./claims.js').ClaimTable} input.claims
 * @param {string} input.session
 * @param {(absolute: string) => string} input.toProjectPath Converts an absolute diagnostic path.
 * @returns {Attribution}
 */
export function attributeErrors(input) {
  /** @type {Attribution} */
  const result = { mine: [], others: [], unowned: [], instructions: [] }

  for (const entry of input.errors) {
    const file = entry.file === undefined ? '' : input.toProjectPath(entry.file)

    // A Unreal diagnostic often names an intermediate artefact (a .uhtmanifest, a generated
    // file) while the file that actually caused it appears inside the message. Try the
    // mentioned source files too, or nothing that matters would ever be attributable.
    const candidates = file.length === 0
      ? sourceFilesInMessage(entry.message, input.toProjectPath)
      : [file, ...sourceFilesInMessage(entry.message, input.toProjectPath)]

    // Prefer a candidate this session owns: an error in my file is mine even when the same
    // message also names someone else's.
    const resolved = candidates
      .map((candidate) => ({ candidate, claim: ownerOf(input.claims, candidate) }))
      .filter((entry2) => entry2.claim !== undefined)
    const mine = resolved.find((entry2) => entry2.claim.session === input.session)
    const owned = mine ?? resolved[0]

    const base = {
      // Report the file the attribution was based on, which is the one to edit.
      file: owned?.candidate ?? file,
      ...(entry.line === undefined ? {} : { line: entry.line }),
      message: entry.message,
      ...(entry.code === undefined ? {} : { code: entry.code }),
    }

    if (owned === undefined) {
      // No file, and nothing owner-bearing in the message: this belongs to the build itself.
      result.unowned.push(base)
      continue
    }

    if (owned.claim.session === input.session) {
      result.mine.push(base)
      continue
    }
    result.others.push({ ...base, owner: owned.claim.session })
  }

  if (result.others.length > 0) {
    const owners = [...new Set(result.others.map((entry) => entry.owner))]
    result.instructions.push(
      `${result.others.length} error(s) come from file(s) claimed by ${owners.join(', ')}. Do not edit those files: `
      + 'the error is not yours, and changing the file will hide or amplify their bug. Wait for that session to fix '
      + 'it, or claim the file explicitly to take the work over.',
    )
  }
  if (result.mine.length > 0) {
    result.instructions.push(`${result.mine.length} error(s) are in files you claimed — fix these.`)
  }
  if (result.unowned.length > 0) {
    result.instructions.push(
      `${result.unowned.length} error(s) are in files no session claimed. They may be environmental or left from an `
      + 'earlier change; check before editing, and claim the file first if you do.',
    )
  }

  return result
}

/**
 * Source paths named inside a diagnostic message.
 *
 * Unreal prints absolute Windows paths in quotes when a build rule fails on two headers, so
 * the file that caused the error can be recovered even though the diagnostic's own file
 * field points at a generated artefact.
 *
 * @param {string} message
 * @param {(absolute: string) => string} toProjectPath
 * @returns {string[]}
 */
export function sourceFilesInMessage(message, toProjectPath) {
  /** @type {string[]} */
  const out = []
  for (const match of message.matchAll(/([A-Za-z]:[\\/][^'"\n]*?\.(?:h|cpp|hpp|cs))/g)) {
    out.push(toProjectPath(match[1]))
  }
  for (const match of message.matchAll(/(?:^|[\s'"])((?:Source|Plugins)\/[^'"\n]*?\.(?:h|cpp|hpp|cs))/g)) {
    out.push(match[1])
  }
  return [...new Set(out)]
}

/**
 * Per-project record of the last build, for the change-detection signal.
 *
 * @typedef {object} BuildRecord
 * @property {number} at
 * @property {string} session
 * @property {Record<string, { mtimeMs: number, size: number }>} snapshots
 * @property {string[]} errorFiles
 */

/** @type {Map<string, BuildRecord>} */
const buildRecords = new Map()

/**
 * Snapshot the metadata of a set of project-relative files.
 *
 * Metadata only: hashing every source file to detect change would cost more than the build
 * it is meant to inform.
 *
 * @param {string} projectDir
 * @param {string[]} paths Project-relative.
 * @returns {Record<string, { mtimeMs: number, size: number }>}
 */
export function snapshotFiles(projectDir, paths) {
  /** @type {Record<string, { mtimeMs: number, size: number }>} */
  const out = {}
  for (const path of paths) {
    const absolute = join(projectDir, path)
    if (!existsSync(absolute)) continue
    try {
      const stat = statSync(absolute)
      out[path] = { mtimeMs: stat.mtimeMs, size: stat.size }
    } catch {
      // A file removed between listing and stat is simply absent from the snapshot.
    }
  }
  return out
}

/**
 * Record the state a build started from, and the files it blamed.
 *
 * @param {object} input
 * @param {string} input.projectDir
 * @param {string} input.session
 * @param {Record<string, { mtimeMs: number, size: number }>} input.snapshots
 * @param {string[]} input.errorFiles
 */
export function recordBuild(input) {
  buildRecords.set(input.projectDir, {
    at: Date.now(),
    session: input.session,
    snapshots: input.snapshots,
    errorFiles: [...new Set(input.errorFiles)],
  })
}

/**
 * @param {string} projectDir
 * @returns {BuildRecord|undefined}
 */
export function lastBuild(projectDir) {
  return buildRecords.get(projectDir)
}

/**
 * Files changed since the last build that are outside this session's write set.
 *
 * This is the "the ground moved" signal. It does not block anything; it tells the caller that
 * some of the errors it is about to read may belong to another session's edit.
 *
 * @param {object} input
 * @param {string} input.projectDir
 * @param {string} input.session
 * @param {import('./claims.js').ClaimTable} input.claims
 * @param {Record<string, { mtimeMs: number, size: number }>} input.current
 * @returns {{ path: string, owner: string | null }[]}
 */
export function detectExternalChanges(input) {
  const record = buildRecords.get(input.projectDir)
  if (record === undefined) return []

  /** @type {{ path: string, owner: string | null }[]} */
  const out = []
  for (const [path, meta] of Object.entries(input.current)) {
    const before = record.snapshots[path]
    // New file since the last build, or metadata moved.
    const changed = before === undefined || before.mtimeMs !== meta.mtimeMs || before.size !== meta.size
    if (!changed) continue

    const owner = ownerOf(input.claims, path)
    if (owner !== undefined && owner.session === input.session) continue
    // `null` is not a string, and a declared `string` field that receives null fails the Host's
    // output validation. Absence of the key is the honest encoding of "nobody owns it".
    out.push({ path, ...(owner === undefined ? {} : { owner: owner.session }) })
  }
  return out
}

/**
 * Whether a file is both claimed by another session and named by the last build's errors.
 *
 * That combination is what the write guard refuses: it means the caller is about to edit a
 * file another session's broken change already broke.
 *
 * @param {object} input
 * @param {string} input.projectDir
 * @param {import('./claims.js').ClaimTable} input.claims
 * @param {string} input.session
 * @param {string} input.path Project-relative.
 * @returns {{ blocked: true, owner: string } | { blocked: false }}
 */
export function blocksWrite(input) {
  const owner = ownerOf(input.claims, input.path)
  if (owner === undefined || owner.session === input.session) return { blocked: false }

  const record = buildRecords.get(input.projectDir)
  if (record === undefined) return { blocked: false }
  if (!record.errorFiles.some((file) => file === input.path)) return { blocked: false }

  return { blocked: true, owner: owner.session }
}