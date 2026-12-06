/**
 * Write guard plugin half: install the pre-execute gate.
 *
 * The gate denies file writes that would land in engine-owned directories or in
 * `Content/` as a non-asset. It is deliberately narrow:
 * - It only inspects tools that take a path and write (`write`, `edit`, `apply_patch`).
 * - It only applies inside a directory that actually contains a `.uproject`.
 * - It denies only paths this module can prove are wrong; anything ambiguous is
 *   allowed, because a false denial costs more than a stray file.
 *
 * A denial names the path the caller should use instead, so the retry is mechanical
 * rather than another guess.
 *
 * @module unreal-agentkit/src/guard
 */

// @ts-check

import { checkWrite, describeDenial } from './lib/write-guard.js'
import { readdirSync } from 'node:fs'
import { readClaims, sessionIdOf, normalizeClaimPath } from './lib/claims.js'
import { blocksWrite } from './lib/build-attribution.js'
import { readEditorConfig, detectEncoding, matchesCharset } from './lib/encoding.js'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

/** Tools that write a file at a caller-supplied path. */
const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch'])

/** Parameter names those tools use for the target path, in priority order. */
const PATH_PARAMS = ['file_path', 'path', 'target_path', 'filename']

/**
 * Install the guard on the plugin context.
 *
 * @param {any} ctx
 * @param {{ enabled?: boolean }} [config]
 * @returns {void}
 */
export function installWriteGuard(ctx, config = {}) {
  if (config.enabled === false) return
  // The event seam is optional: a host without it simply gets no guard rather than
  // a plugin that fails to activate.
  if (typeof ctx.on !== 'function') return

  ctx.on('tools/pre-execute', async (/** @type {any} */ exec, /** @type {any} */ next) => {
    // Cheap rejection first: most tool calls are not writes.
    if (!WRITE_TOOLS.has(exec.name)) return next()

    const target = readTargetPath(exec)
    if (target === undefined) return next()

    const projectDir = findProjectRootForTarget(target)
    // Not inside a UE project: this guard has no opinion.
    if (projectDir === undefined) return next()

    // Rule: a file another session claims, and which their broken change already broke, is not
    // a file to edit casually. Writing there hides or amplifies their bug, so the caller must
    // claim it first — an explicit act, not an accident.
    const session = sessionIdOf(exec)
    const projectRelative = toRelative(projectDir, target)
    if (projectRelative !== undefined) {
      const claims = readClaims(projectDir)
      const blocked = blocksWrite({
        projectDir,
        claims,
        session,
        path: normalizeClaimPath(projectRelative),
      })
      if (blocked.blocked) {
        return {
          kind: 'deny',
          reason: `${projectRelative} is claimed by session ${blocked.owner} and that session's change is currently `
            + 'failing the build. Editing it directly would hide or amplify their error. '
            + `Claim it explicitly to take the work over (ue_workspace action:claim paths:["${projectRelative}"]), `
            + 'or wait for that session to fix it.',
          info: { name: 'UE_CLAIM_GUARD', code: 'UE_CLAIMED_BY_OTHER', owner: blocked.owner },
        }
      }
    }

    // Encoding is a project convention, not a per-write decision. A file that contradicts the
    // declared charset is refused rather than silently rewritten: a GBK file written as UTF-8
    // turns every Chinese comment into replacement characters, and nothing fails to compile.
    const charsetProblem = checkCharset(projectDir, target)
    if (charsetProblem !== undefined) {
      return {
        kind: 'deny',
        reason: charsetProblem,
        info: { name: 'UE_ENCODING_GUARD', code: 'UE_CHARSET_MISMATCH' },
      }
    }

    const decision = checkWrite({
      projectDir,
      targetPath: target,
      scratchDir: `${projectDir}\\Saved\\AgentScratch`,
      toolsDir: `${projectDir}\\Tools`,
    })
    if (decision.verdict === 'allow') return next()

    return {
      kind: 'deny',
      reason: describeDenial(decision, target),
      info: { name: 'UE_WRITE_GUARD', code: decision.rule ?? 'UE_WRITE_DENIED', rule: decision.rule },
    }
  })
}

/**
 * Whether an existing file's encoding contradicts `.editorconfig`.
 *
 * A new file is allowed: the writer applies the declared charset. Only an existing mismatch is
 * refused, because that is the case where a write would launder a violation into a permanent one.
 *
 * @param {string} projectDir
 * @param {string} target
 * @returns {string|undefined} A denial reason, or undefined when the file is fine.
 */
function checkCharset(projectDir, target) {
  if (!existsSync(target)) return undefined
  // Only source files are governed by the C++ charset rules.
  if (!/\.(cpp|h|hpp|inl|cs)$/i.test(target)) return undefined

  const config = readEditorConfig(projectDir)
  if (config.charset === undefined) return undefined

  let encoding
  try {
    encoding = detectEncoding(readFileSync(target))
  } catch {
    return undefined
  }
  const verdict = matchesCharset(encoding, config.charset)
  if (verdict.ok) return undefined

  return `${target} does not match the project's declared encoding: ${verdict.reason}. `
    + 'Writing it now would keep the mismatch. Convert the file first '
    + '(ue_workspace action:normalize_encoding), or change .editorconfig if the declaration is wrong.'
}

/**
 * The project-relative form of a target path, or undefined when it is outside the project.
 * @param {string} projectDir
 * @param {string} target
 * @returns {string|undefined}
 */
function toRelative(projectDir, target) {
  const base = projectDir.replace(/\\/g, '/').replace(/\/+$/, '')
  const resolved = target.replace(/\\/g, '/')
  // A relative target is already project-relative.
  if (!/^[A-Za-z]:/.test(resolved) && !resolved.startsWith('/')) return resolved.replace(/^\.\//, '')
  if (!resolved.toLowerCase().startsWith(`${base.toLowerCase()}/`)) return undefined
  return resolved.slice(base.length + 1)
}

/**
 * Read the path a write tool is targeting.
 * @param {any} exec
 * @returns {string|undefined}
 */
function readTargetPath(exec) {
  const args = exec.arguments ?? exec.args
  if (args === null || typeof args !== 'object') return undefined
  for (const key of PATH_PARAMS) {
    const value = args[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

/**
 * Find the `.uproject` directory that contains the target path.
 *
 * Starts from the target's directory (the file may not exist yet) and walks up to the
 * filesystem root, so a write into a not-yet-created subdirectory still resolves.
 *
 * @param {string} target
 * @returns {string|undefined}
 */
function findProjectRootForTarget(target) {
  let current = dirname(resolve(target))
  for (let depth = 0; depth < 12; depth += 1) {
    if (hasUproject(current)) return current
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
  return undefined
}

/**
 * @param {string} dir
 * @returns {boolean}
 */
function hasUproject(dir) {
  try {
    return readdirSync(dir).some((name) => name.endsWith('.uproject'))
  } catch {
    return false
  }
}
