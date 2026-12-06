/**
 * Crash detection for processes this plugin spawns.
 *
 * Scope is deliberate: this module only ever inspects a session the plugin
 * started itself — the child it spawned, its own exit facts, and the crash dumps
 * that session produced. It never scans for, attaches to, or reports a crash of an
 * editor the user was running on their own. A user's editor crashing is their
 * business; a crash inside a tool call is ours to explain.
 *
 * Unreal dies in ways an exit code alone does not describe: an access violation
 * exits with a huge negative NTSTATUS, an assertion aborts with a specific log
 * line, and a fatal error leaves a dump under Saved/Crashes. This module turns
 * those into one structured record so the agent can see why its call died instead
 * of guessing from a truncated log tail.
 *
 * @module unreal-agentkit/lib/crash
 */

// @ts-check

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/**
 * @typedef {object} CrashRecord
 * @property {'crash'|'ensure'} severity `ensure` is a handled assertion: reported, but the process survived.
 * @property {boolean} crashed
 * @property {string} kind Machine-readable crash family.
 * @property {string} message Human-readable one-line cause.
 * @property {number|null} exitCode
 * @property {string} [dumpPath] Newest crash dump this session produced, if any.
 * @property {string[]} evidence Log lines that established the crash.
 * @property {string[]} stack Frames and assert context pulled from the log, when readable.
 * @property {string} hint What the agent should do next.
 */

/**
 * Windows NTSTATUS values that mean the process died, not that it chose to exit.
 * Node reports them as unsigned numbers on Windows.
 */
const NTSTATUS = {
  0xC0000005: 'access-violation',
  3221225477: 'access-violation',
  0xC00000FD: 'stack-overflow',
  3221225725: 'stack-overflow',
  0xC0000094: 'integer-divide-by-zero',
  3221225620: 'integer-divide-by-zero',
  0xC0000374: 'heap-corruption',
  3221226356: 'heap-corruption',
  0xC0000409: 'stack-buffer-overrun',
  3221226505: 'stack-buffer-overrun',
  0xC0000135: 'dll-not-found',
  3221225781: 'dll-not-found',
  0xC0000142: 'dll-init-failed',
  3221225794: 'dll-init-failed',
}

/**
 * POSIX signals that mean the process died rather than choosing to exit.
 *
 * A Linux headless build reports death by signal, not by a Windows NTSTATUS, so
 * without this table a SIGSEGV would look like an ordinary non-zero exit and the
 * crash would be reported as a plain build failure.
 */
const FATAL_SIGNALS = {
  SIGSEGV: 'segmentation-fault',
  SIGABRT: 'aborted',
  SIGBUS: 'bus-error',
  SIGILL: 'illegal-instruction',
  SIGFPE: 'floating-point-exception',
  SIGSYS: 'bad-system-call',
}

/**
 * Log signatures Unreal prints when it is dying. Each is specific enough that
 * routine output does not match it.
 */
const LOG_SIGNATURES = [
  { re: /=== Critical error: ===/i, kind: 'critical-error' },
  { re: /Unhandled Exception:\s*EXCEPTION_(\w+)/i, kind: 'unhandled-exception' },
  { re: /Fatal error:?\s*(.*)/i, kind: 'fatal-error' },
  { re: /Assertion failed:\s*(.*)/i, kind: 'assertion' },
  { re: /LowLevelFatalError/i, kind: 'low-level-fatal' },
  { re: /LogWindows:\s*Error:\s*\[File:.*\]\[Line:.*\]/i, kind: 'windows-error' },
]

/**
 * Inspect the outcome of a session this plugin spawned.
 *
 * @param {object} input
 * @param {number|null} input.exitCode
 * @param {string|null} [input.signal]
 * @param {boolean} input.timedOut A timeout is a deliberate kill, not a crash.
 * @param {string} input.stdoutTail
 * @param {string} input.stderrTail
 * @param {string} [input.projectDir] Used to look for the session's crash dump.
 * @param {number} [input.startedAt] When the session began, so an old dump is not blamed on it.
 * @returns {CrashRecord|null} `null` when the process exited on its own terms.
 */
export function detectCrash(input) {
  // A timeout is this plugin killing the process; it is not the process crashing.
  if (input.timedOut) return null

  const text = `${input.stdoutTail}\n${input.stderrTail}`

  /** @type {string|undefined} */
  let kind
  /** @type {string[]} */
  const evidence = []

  for (const signature of LOG_SIGNATURES) {
    const match = signature.re.exec(text)
    if (match !== null) {
      kind = signature.kind
      evidence.push(match[0].trim().slice(0, 300))
      break
    }
  }

  const exitCode = input.exitCode
  if (kind === undefined && exitCode !== null && exitCode !== undefined) {
    const family = NTSTATUS[exitCode]
    if (family !== undefined) kind = family
  }

  // A POSIX death by signal carries no meaningful exit code.
  if (kind === undefined && typeof input.signal === 'string') {
    const family = FATAL_SIGNALS[input.signal]
    if (family !== undefined) {
      kind = family
      evidence.push(`process terminated by ${input.signal}`)
    }
  }

  // Unreal also writes a report for a handled `ensure`, which is an assertion the
  // process survived. Reporting that as a crash would be wrong, so the dump's own
  // CrashType decides before any dump is treated as fatal.
  const dump = input.projectDir === undefined
    ? undefined
    : input.startedAt === undefined
      ? newestCrashDump(input.projectDir)
      : crashDumpSince(input.projectDir, input.startedAt)

  const crashType = dump === undefined ? undefined : readCrashType(dump)
  const toleratedEnsure = crashType === 'Ensure' && kind === undefined
  if (toleratedEnsure) {
    return {
      severity: 'ensure',
      crashed: false,
      kind: 'ensure',
      message: (dump === undefined ? 'ensure failed' : readEnsureMessage(dump) ?? 'ensure failed'),
      ...(exitCode === undefined || exitCode === null ? {} : { exitCode }),
      ...(dump !== undefined ? { dumpPath: dump } : {}),
      evidence: [],
      hint: 'The editor logged a handled assertion and kept running. The result is still valid, but the cause above is worth fixing.',
    }
  }

  if (kind === undefined && dump === undefined) return null
  if (kind === undefined) kind = 'crash-dump'

  // A crash report is an XML file and a minidump: an agent cannot read either. Pull the
  // frames and assert context out of the log instead, which is plain text and is where
  // the cause is stated.
  const stack = extractStack(text, evidence[0])

  // Pull the most explanatory nearby line for the message.
  const message = evidence.length > 0
    ? evidence[0]
    : `process terminated abnormally (exitCode=${exitCode === null || exitCode === undefined ? 'null' : exitCode})`

  return {
    severity: 'crash',
    crashed: true,
    kind,
    message,
    ...(exitCode === undefined || exitCode === null ? {} : { exitCode }),
    ...(dump !== undefined ? { dumpPath: dump } : {}),
    evidence,
    stack,
    hint: hintForKind(kind, dump !== undefined),
  }
}

/**
 * Newest file under `<project>/Saved/Crashes`, which Unreal creates per crash.
 * @param {string} projectDir
 * @returns {string|undefined}
 */
export function newestCrashDump(projectDir) {
  const crashesDir = join(projectDir, 'Saved', 'Crashes')
  if (!existsSync(crashesDir)) return undefined

  /** @type {{ path: string, mtime: number }|undefined} */
  let newest
  // Only this process's own crash directory is meaningful; recurse one level since
  // Unreal nests each crash in a timestamped folder.
  const visit = (dir, depth) => {
    if (depth > 3) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        visit(full, depth + 1)
        continue
      }
      if (!/\.(dmp|log|xml)$/i.test(entry.name)) continue
      try {
        const { mtimeMs } = statSync(full)
        if (newest === undefined || mtimeMs > newest.mtime) newest = { path: full, mtime: mtimeMs }
      } catch {
        // A file that vanishes mid-scan is not a problem.
      }
    }
  }
  visit(crashesDir, 0)
  return newest?.path
}

/**
 * Read `CrashType` from a crash folder's `CrashContext.runtime-xml`.
 * @param {string} anyFile A file inside the crash folder.
 * @returns {string|undefined}
 */
export function readCrashType(anyFile) {
  const xmlPath = join(dirnameOf(anyFile), 'CrashContext.runtime-xml')
  if (!existsSync(xmlPath)) return undefined
  try {
    const text = readFileSync(xmlPath, 'utf8')
    const match = /<CrashType>([^<]*)<\/CrashType>/.exec(text)
    return match?.[1]?.trim()
  } catch {
    return undefined
  }
}

/**
 * Extract the ErrorMessage of an ensure, which names the violated condition.
 * @param {string} anyFile
 * @returns {string|undefined}
 */
export function readEnsureMessage(anyFile) {
  const xmlPath = join(dirnameOf(anyFile), 'CrashContext.runtime-xml')
  if (!existsSync(xmlPath)) return undefined
  try {
    const text = readFileSync(xmlPath, 'utf8')
    const match = /<ErrorMessage>([\s\S]*?)<\/ErrorMessage>/.exec(text)
    const raw = match?.[1]?.trim()
    if (raw === undefined) return undefined
    return raw.split('\n')[0].slice(0, 300)
  } catch {
    return undefined
  }
}

/**
 * @param {string} file
 * @returns {string}
 */
function dirnameOf(file) {
  const index = Math.max(file.lastIndexOf('\\'), file.lastIndexOf('/'))
  return index < 0 ? '.' : file.slice(0, index)
}

/**
 * Whether a crash dump was written at or after the session started, which ties the
 * dump to this call rather than to an earlier run.
 *
 * @param {string} projectDir
 * @param {number} startedAtMs
 * @returns {string|undefined}
 */
export function crashDumpSince(projectDir, startedAtMs) {
  const dump = newestCrashDump(projectDir)
  if (dump === undefined) return undefined
  try {
    // Allow a second of slack for filesystem timestamps.
    return statSync(dump).mtimeMs >= startedAtMs - 1000 ? dump : undefined
  } catch {
    return undefined
  }
}

/**
 * Collect the lines that describe a crash: stack frames, the asserting expression, and
 * the file/line pair Unreal prints beside it.
 *
 * @param {string} text
 * @param {string|undefined} anchor The line that established the crash.
 * @returns {string[]}
 */
export function extractStack(text, anchor) {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  let start = -1
  if (anchor !== undefined) {
    const needle = anchor.slice(0, 60)
    start = lines.findIndex((line) => line.includes(needle))
  }
  if (start < 0) {
    // Fall back to the first line that looks like a frame or an assertion.
    start = lines.findIndex((line) => /^\s*0x[0-9a-f]+|Assertion failed|Unhandled Exception/i.test(line))
  }
  if (start < 0) return []

  /** @type {string[]} */
  const out = []
  for (let i = start; i < lines.length && out.length < 12; i += 1) {
    const line = lines[i].trim()
    if (line.length === 0) continue
    if (/^\s*0x[0-9a-f]+/i.test(line) || /Assertion failed|Ensure condition failed|Unhandled Exception|\[File:.*\]\[Line:/i.test(line)) {
      out.push(line.slice(0, 240))
      continue
    }
    // Stop once the stack is clearly over.
    if (out.length > 0 && /^Log[A-Za-z]+:/.test(line)) break
  }
  return out
}

/**
 * @param {string} kind
 * @param {boolean} hasDump
 * @returns {string}
 */
function hintForKind(kind, hasDump) {
  const dumpNote = hasDump ? ' A crash dump was written beside the project.' : ''
  switch (kind) {
    case 'access-violation':
      return `The editor dereferenced bad memory. Re-run with a smaller scope (one asset or one graph) to isolate the input; if it recurs, the asset or code under test is the cause.${dumpNote}`
    case 'assertion':
      return `An engine assertion fired. The asserting expression in the log names the violated invariant; the input that reached it is usually the problem.${dumpNote}`
    case 'dll-not-found':
    case 'dll-init-failed':
      return 'A required module or DLL could not load. Build the project first (ue_compile) and confirm the target platform matches the running binary.'
    case 'stack-overflow':
      return `Recursion or a very deep graph exhausted the stack. Reduce the batch size.${dumpNote}`
    case 'segmentation-fault':
    case 'bus-error':
      return `The process dereferenced invalid memory. Narrow the input (one asset, one map) to isolate the cause.${dumpNote}`
    case 'aborted':
      return `The process aborted, usually a failed check or an uncaught exception. The last log lines name the assertion.${dumpNote}`
    case 'illegal-instruction':
    case 'floating-point-exception':
      return `The process hit an illegal instruction or an arithmetic fault, which often means a binary/CPU mismatch or bad numeric input.${dumpNote}`
    case 'critical-error':
    case 'low-level-fatal':
      return `The engine hit a fatal internal error. The last log lines before it name the failing subsystem.${dumpNote}`
    default:
      return `The editor process died without a clean exit. Treat the last log lines as the cause and narrow the request.${dumpNote}`
  }
}
