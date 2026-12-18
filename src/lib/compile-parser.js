/**
 * Compiler and UnrealBuildTool diagnostics parsing.
 *
 * UBT and the toolchain emit three families of diagnostics over one merged
 * stream: MSVC `file(line,col): error C1234: ...`, clang/GCC
 * `file.cpp:12:3: error: ...`, and UBT's own `ERROR:`/`LogCompile:` lines. The
 * parser normalizes all three into one record shape and reports what it could not
 * classify instead of dropping it.
 *
 * @module unreal-agentkit/lib/compile-parser
 */

// @ts-check

/**
 * @typedef {object} CompileError
 * @property {string} [file]
 * @property {number} [line]
 * @property {'error'|'warning'} severity
 * @property {string} message
 * @property {string} [code]
 */

/** @typedef {'error'|'warning'} Severity */

/** Cap on retained diagnostics so one catastrophic build cannot flood the result. */
export const MAX_DIAGNOSTICS = 200

/**
 * MSVC: `C:\path\File.cpp(120,5): error C2065: 'x': undeclared identifier`
 * Also tolerates the `fatal error C####` and bare `error : message` forms.
 */
const MSVC = /^(?<file>[^\r\n]*?)\((?<line>\d+)(?:,(?<col>\d+))?\)\s*:\s*(?<severity>fatal error|error|warning)\s*(?<code>[A-Z]{1,3}\d{3,5})?\s*:\s*(?<message>.*)$/i

/** clang / GCC: `/path/file.cpp:12:3: error: message [-Wfoo]` */
const CLANG = /^(?<file>[^\r\n:]+?):(?<line>\d+)(?::(?<col>\d+))?:\s*(?<severity>fatal error|error|warning|note)\s*:\s*(?<message>.*)$/i

/** UBT runner: `ERROR: [file] message` or `[2024.01.01-12.00.00:123][  0]LogCompile: Error: ...` */
const UBT_LOG = /^\[\d{4}\.\d{2}\.\d{2}-\d{2}\.\d{2}\.\d{2}:\d{3}\]\[\s*\d+\](?:Log[A-Za-z]+):\s*(?<severity>Error|Warning|Fatal error)\s*:\s*(?<message>.*)$/

/** `ERROR: <message>` with no timestamp, including UAT's own prefix. */
const BARE_ERROR = /^(?:ERROR|FATAL ERROR)\s*:\s*(?<message>.*)$/

/** A UBT "file: line: error" pair printed as `...\n  file.cpp\n  line 12: message`. */
const UBT_FILE_LINE = /^\s+(?<file>[^\s].*\.(?:cpp|h|hpp|inl|cs|usf|ush))(?:\s+line\s+(?<line>\d+))?/

/**
 * Parse merged build output into structured diagnostics.
 *
 * @param {string} text Build output already merged from stdout and stderr.
 * @returns {{ errors: CompileError[], unclassified: string[], counts: { error: number, warning: number } }}
 */
export function parseCompileOutput(text) {
  /** @type {CompileError[]} */
  const errors = []
  /** @type {string[]} */
  const unclassified = []
  /** @type {Map<string, CompileError>} */
  const seen = new Map()
  /** @type {string|undefined} */
  let pendingFile

  // UBT writes CRLF on Windows. Splitting on \r?\n is not enough: a stray \r at the
  // end of a line defeats every $-anchored pattern, which silently dropped real
  // errors. Strip it before matching.
  for (const rawLine of text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')) {
    // -FromMsBuild makes UBT prefix diagnostics with MSBuild's project number and `EXEC :`
    // (`1>EXEC : error C2065: ...`). Without stripping those, every diagnostic is unclassifiable
    // and a failed build looks like one that produced no output at all.
    const line = rawLine.trimEnd().replace(/^\s*\d*>\s*/, '').replace(/^\s*EXEC\s*:\s*/i, '')
    if (line.trim().length === 0) continue

    const fileOnly = UBT_FILE_LINE.exec(line)
    if (fileOnly !== null && !hasSeverity(line)) {
      pendingFile = fileOnly.groups?.file
      continue
    }

    const parsed = parseLine(line, pendingFile)
    if (parsed !== null) {
      pendingFile = undefined
      const dedupeKey = `${parsed.severity}|${parsed.file ?? ''}|${parsed.line ?? ''}|${parsed.code ?? ''}|${parsed.message}`
      if (seen.has(dedupeKey)) continue
      seen.set(dedupeKey, parsed)
      errors.push(parsed)
      continue
    }

    // Unreal prints several lines of context around a real diagnostic; only keep
    // ones that look like an actual problem rather than routine progress.
    if (looksLikeProblem(line) && unclassified.length < 40) unclassified.push(line.trim())
  }

  const counts = {
    error: errors.filter((e) => e.severity === 'error').length,
    warning: errors.filter((e) => e.severity === 'warning').length,
  }

  const trimmed = errors.length > MAX_DIAGNOSTICS ? errors.slice(0, MAX_DIAGNOSTICS) : errors
  return { errors: trimmed, unclassified, counts }
}

/**
 * @param {string} line
 * @param {string|undefined} pendingFile
 * @returns {CompileError|null}
 */
function parseLine(line, pendingFile) {
  const msvc = MSVC.exec(line)
  if (msvc !== null && msvc.groups !== undefined) {
    const groups = msvc.groups
    return {
      ...(groups.file !== undefined && groups.file.length > 0 ? { file: cleanPath(groups.file) } : {}),
      ...(groups.line !== undefined ? { line: Number(groups.line) } : {}),
      severity: normalizeSeverity(groups.severity ?? ''),
      message: decodeUnrealText(groups.message ?? '').trim(),
      ...(groups.code !== undefined && groups.code !== '' ? { code: groups.code } : {}),
    }
  }

  const clang = CLANG.exec(line)
  if (clang !== null && clang.groups !== undefined) {
    const groups = clang.groups
    // `note:` lines are context for a real diagnostic; keep them out of the error list.
    const severity = normalizeSeverity(groups.severity ?? '')
    if (groups.severity?.toLowerCase() === 'note') return null
    return {
      ...(groups.file !== undefined ? { file: cleanPath(groups.file) } : {}),
      ...(groups.line !== undefined ? { line: Number(groups.line) } : {}),
      severity,
      message: (groups.message ?? '').trim(),
    }
  }

  const ubtLog = UBT_LOG.exec(line)
  if (ubtLog !== null && ubtLog.groups !== undefined) {
    return {
      severity: normalizeSeverity(ubtLog.groups.severity ?? ''),
      message: (ubtLog.groups.message ?? '').trim(),
      ...(pendingFile !== undefined ? { file: cleanPath(pendingFile) } : {}),
    }
  }

  const bare = BARE_ERROR.exec(line)
  if (bare !== null && bare.groups !== undefined) {
    return {
      severity: 'error',
      message: (bare.groups.message ?? '').trim(),
      ...(pendingFile !== undefined ? { file: cleanPath(pendingFile) } : {}),
    }
  }

  // -FromMsBuild (MSBuild's `EXEC :` format) prints the file on one line and the diagnostic on the
  // next, with no `file(line,col):` prefix on the error itself. MSVC_BARE catches `error C2065: ...`
  // and attaches the file that UBT_FILE_LINE parked in pendingFile.
  const msvcBare = /^(?<severity>fatal error|error|warning)\s+(?<code>[A-Z]{1,3}\d{3,5})\s*:\s*(?<message>.*)$/i.exec(line)
  if (msvcBare !== null && msvcBare.groups !== undefined) {
    return {
      ...(pendingFile !== undefined ? { file: cleanPath(pendingFile) } : {}),
      severity: normalizeSeverity(msvcBare.groups.severity ?? ''),
      message: decodeUnrealText(msvcBare.groups.message ?? '').trim(),
      code: msvcBare.groups.code,
    }
  }

  return null
}

/**
 * Unreal wraps paths in quotes inconsistently. Separators are left alone: a
 * forward-slash path may be legitimately POSIX, so rewriting every `/` to `\`
 * would corrupt it.
 * @param {string} p
 * @returns {string}
 */
function cleanPath(p) {
  return p.trim().replace(/^"|"$/g, '')
}

/**
 * @param {string} raw
 * @returns {Severity}
 */
function normalizeSeverity(raw) {
  const lower = raw.toLowerCase()
  if (lower.includes('warning')) return 'warning'
  return 'error'
}

/**
 * Unreal emits `\u00e9`-style escapes and doubled quotes in diagnostics.
 * @param {string} text
 * @returns {string}
 */
function decodeUnrealText(text) {
  return text.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
}

/**
 * @param {string} line
 * @returns {boolean}
 */
function hasSeverity(line) {
  return /\b(error|warning|fatal error)\b/i.test(line)
}

/**
 * Whether an unclassified line is worth surfacing as a probable failure.
 * @param {string} line
 * @returns {boolean}
 */
function looksLikeProblem(line) {
  return /\b(error|failed|failure|cannot|unable|missing|not found|denied)\b/i.test(line)
}

/**
 * Decide build success from facts, never from the presence of the word "error"
 * in unrelated log output.
 *
 * @param {object} input
 * @param {number|null} input.exitCode
 * @param {boolean} input.timedOut
 * @param {{ error: number, warning: number }} input.counts
 * @returns {boolean}
 */
export function decideBuildSuccess(input) {
  if (input.timedOut) return false
  if (input.exitCode !== 0) return false
  return input.counts.error === 0
}

/**
 * Say whether a successful build actually produced a fresh DLL, or found everything up to date.
 *
 * Why this matters: an agent that cannot tell "rebuilt" from "nothing to do" treats a successful but
 * quiet build as suspect, deletes `Binaries/*.dll` and `Intermediate/...`, and rebuilds — which throws
 * away UBT's makefile state and makes the *next* build slower and less reliable. Both states mean the
 * DLL is current; only the action differs. Making that explicit removes the reason to delete artifacts.
 *
 * The signals come from UBT's own output: `Building <targets>...`, `Linking ...`, and the action count
 * it prints when work was done. A quiet success is `up-to-date`.
 *
 * @param {string} text merged build output
 * @param {boolean} success whether the build succeeded
 * @returns {{ state: 'rebuilt'|'linked'|'up-to-date'|'failed', hint: string }}
 */
export function describeBuildState(text, success) {
  if (!success) {
    return {
      state: 'failed',
      hint: 'Errors must be fixed before the DLL can be trusted. Do not delete build artifacts to '
        + 'work around a compile error — fix the reported file and line, then rebuild.',
    }
  }
  const lines = text.replace(/\r/g, '\n').split('\n')
  let linked = false
  let compiled = false
  for (const line of lines) {
    if (/\bLinking\b/i.test(line)) linked = true
    if (/\bCompiling\b|\.cpp\b/i.test(line) && /\bwarning\b|\bcompile\b/i.test(line)) compiled = true
    if (/^Building\s+\S+/i.test(line.trim())) compiled = true
    // UBT prints the action count it executed; any non-zero count means real work happened.
    const count = /(\d+)\s+action(?:s)?\s+(?:have been|to be)?\s*(?:executed|built|run)/i.exec(line)
      ?? /Building\s+(\d+)\s+action/i.exec(line)
    if (count !== null && Number(count[1]) > 0) compiled = true
  }
  if (linked) {
    return {
      state: 'linked',
      hint: 'The module was compiled and linked; the DLL is current. Do not delete build artifacts to '
        + 'force another build — that discards UBT incremental state.',
    }
  }
  if (compiled) {
    return {
      state: 'rebuilt',
      hint: 'UBT rebuilt this target; the DLL is current. Do not delete build artifacts — the next '
        + 'incremental build is already correct.',
    }
  }
  return {
    state: 'up-to-date',
    hint: 'UBT found the target up to date: existing DLLs are valid and nothing needed rebuilding. '
      + 'Do not delete Binaries or Intermediate to force a rebuild — that only makes the next build slower.',
  }
}

/**
 * Group diagnostics into the handful of causes an agent can act on.
 *
 * A single Unreal build often prints dozens of cascading errors, most of which are
 * one root cause (a missing include, one UHT conflict, one link lock). Reporting
 * groups rather than a flat list is what makes the result actionable: the agent
 * fixes the cause instead of chasing symptom lines.
 *
 * @param {CompileError[]} errors
 * @returns {{ kind: string, count: number, sample: string, files: string[] }[]}
 */
export function groupDiagnostics(errors) {
  /** @type {Map<string, { kind: string, count: number, sample: string, files: Set<string> }>} */
  const groups = new Map()
  for (const entry of errors) {
    if (entry.severity !== 'error') continue
    const kind = classifyDiagnostic(entry)
    let group = groups.get(kind)
    if (group === undefined) {
      group = { kind, count: 0, sample: entry.message, files: new Set() }
      groups.set(kind, group)
    }
    group.count += 1
    if (entry.file !== undefined) group.files.add(entry.file)
  }
  return [...groups.values()]
    .map((g) => ({ kind: g.kind, count: g.count, sample: g.sample, files: [...g.files].slice(0, 8) }))
    .sort((a, b) => b.count - a.count)
}

/**
 * Map one diagnostic onto a stable cause label an agent can reason about.
 * @param {CompileError} entry
 * @returns {string}
 */
function classifyDiagnostic(entry) {
  const code = entry.code ?? ''
  const message = entry.message.toLowerCase()
  if (/^c\d{4}$/i.test(code)) {
    if (/undeclared identifier|not a member|no member named|is not a member/.test(message)) return 'undeclared-identifier'
    if (/cannot convert|no conversion|incompatible|cannot initialize/.test(message)) return 'type-mismatch'
    if (/redefinition|already defined|already contains a definition/.test(message)) return 'duplicate-definition'
    if (/missing.*(type specifier|declaration)|unexpected token/.test(message)) return 'syntax-missing-include'
    if (/unresolved external/.test(message)) return 'unresolved-external'
    return 'compile-error'
  }
  if (/^lnk\d{4}$/i.test(code)) {
    if (/lnk1104/.test(code.toLowerCase())) return 'dll-lock'
    if (/unresolved external/.test(message)) return 'unresolved-external'
    return 'link-error'
  }
  if (/^cs\d{4}$/i.test(code)) return 'build-rules-error'
  if (/two headers with the same name|duplicate filenames/.test(message)) return 'uht-duplicate-header'
  if (/uht|unrealheadertool/.test(message)) return 'uht-error'
  if (/generateprojectfiles|target rules|expecting to find a type to be declared/.test(message)) return 'target-rules-error'
  if (/missing.*module|module.*not found/.test(message)) return 'missing-module'
  return 'other'
}

/**
 * One-line human summary for the rendered tool output.
 * @param {object} input
 * @param {boolean} input.success
 * @param {number|null} input.exitCode
 * @param {boolean} input.timedOut
 * @param {{ error: number, warning: number }} input.counts
 * @param {number} input.durationMs
 * @returns {string}
 */
export function summarizeBuild(input) {
  const parts = []
  parts.push(input.success ? 'Build succeeded' : input.timedOut ? 'Build timed out' : 'Build failed')
  parts.push(`exit=${input.exitCode === null ? 'null' : input.exitCode}`)
  if (input.timedOut) parts.push('timedOut=true')
  parts.push(`errors=${input.counts.error}`)
  parts.push(`warnings=${input.counts.warning}`)
  parts.push(`${(input.durationMs / 1000).toFixed(1)}s`)
  return parts.join(' · ')
}

/**
 * Build the UBT argv tail for optional compile modes.
 *
 * Kept separate from the build loop so single-file / NoPCH wiring can be tested without running UBT.
 * UBT single-file mode always rebuilds the named file and does not link it, so it cannot surface
 * linker errors — that limit belongs here in the contract, not in a surprise at call time.
 *
 * @param {{ clean?: boolean, noPch?: boolean, singleFile?: string, buildDependents?: boolean }} args
 * @returns {string[]}
 */
export function compileModeArgs(args) {
  /** @type {string[]} */
  const out = []
  // Visual Studio invokes UBT with -FromMsBuild and -architecture=<arch>. UBT folds the command line
  // into the makefile fingerprint, so a build whose arguments differ from VS invalidates the
  // makefile and re-runs UHT plus the whole action graph on the next VS build. Align by default;
  // vsAlign:false keeps the raw UBT form when an agent deliberately wants it.
  if (args.vsAlign !== false) {
    // Exactly VS's set: -FromMsBuild and -architecture. No -NoHotReload, -Progress or
    // -NoLiveCoding — every extra argument is folded into the makefile fingerprint.
    out.push('-FromMsBuild')
    const arch = architectureForPlatform(args.platform)
    if (arch !== null) out.push(`-architecture=${arch}`)
  } else {
    // The raw UBT form, kept for callers that deliberately opt out of VS alignment.
    out.push('-NoHotReload', '-NoLiveCoding', '-Progress')
  }
  if (args.clean === true) out.push('-Clean')
  if (args.noPch === true) out.push('-NoPCH')
  if (typeof args.singleFile === 'string' && args.singleFile.length > 0) {
    out.push(`-SingleFile=${args.singleFile}`)
    if (args.buildDependents === true) out.push('-SingleFileBuildDependents')
  }
  return out
}

/**
 * The architecture Visual Studio passes for a platform.
 *
 * @param {string|undefined} platform
 * @returns {string|null}
 */
function architectureForPlatform(platform) {
  if (typeof platform !== 'string') return 'x64'
  const p = platform.toLowerCase()
  if (p === 'win64' || p === 'x64') return 'x64'
  if (p === 'win32' || p === 'x86') return 'x86'
  if (p === 'arm64') return 'arm64'
  return null
}
