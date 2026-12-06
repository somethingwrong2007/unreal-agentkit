/**
 * Unreal log reading, filtering and de-duplication.
 *
 * Unreal writes a plain-text log under `<project>/Saved/Logs/<Project>.log` and
 * keeps dated backups beside it. Reading that file — rather than only the stdout a
 * spawned process happened to capture — is what makes an agent able to follow a
 * running editor in real time and to inspect a session that already ended.
 *
 * Unreal logs are extremely repetitive: a per-frame warning can appear thousands of
 * times and bury the one line that matters. De-duplication here collapses runs of
 * the same message (ignoring the volatile timestamp prefix) and reports how many
 * occurrences each line stands for, so nothing is hidden but the noise is bounded.
 *
 * @module unreal-agentkit/lib/log-read
 */

// @ts-check

import { existsSync, readdirSync, statSync, openSync, readSync, closeSync } from 'node:fs'
import { join, basename } from 'node:path'

/** Leading `[2026.12.06-08.18.02:406][  2]` that every Unreal line carries. */
const TIMESTAMP_PREFIX = /^\[\d{4}\.\d{2}\.\d{2}-\d{2}\.\d{2}\.\d{2}:\d{3}\]\[\s*\d+\]/

/** A single log line longer than this is truncated so one blob cannot flood a result. */
const MAX_LINE_CHARS = 2000

/** Default and maximum bytes read per call, to keep a poll cheap on a huge file. */
export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024
export const MAX_MAX_BYTES = 16 * 1024 * 1024

/**
 * @typedef {object} LogFile
 * @property {string} path Absolute path.
 * @property {string} name File name.
 * @property {number} size Bytes.
 * @property {number} mtimeMs Last modification time.
 * @property {'live'|'backup'|'crash'} kind
 */

/**
 * Enumerate log files for a project: the live log, dated backups, and any crash
 * logs, newest first.
 *
 * @param {string} projectDir
 * @returns {LogFile[]}
 */
export function listLogFiles(projectDir) {
  /** @type {LogFile[]} */
  const out = []
  const logsDir = join(projectDir, 'Saved', 'Logs')
  if (existsSync(logsDir)) {
    let entries
    try {
      entries = readdirSync(logsDir, { withFileTypes: true })
    } catch {
      entries = []
    }
    for (const entry of entries) {
      if (!entry.isFile() || !/\.log$/i.test(entry.name)) continue
      const path = join(logsDir, entry.name)
      try {
        const { size, mtimeMs } = statSync(path)
        out.push({ path, name: entry.name, size, mtimeMs, kind: 'backup' })
      } catch {
        // A file removed mid-scan is not a problem.
      }
    }
  }

  // Crash folders hold the log captured at the moment of a fatal error; they are
  // often the only place a crash's last lines survive.
  const crashesDir = join(projectDir, 'Saved', 'Crashes')
  if (existsSync(crashesDir)) {
    for (const folder of safeReaddir(crashesDir)) {
      const folderPath = join(crashesDir, folder)
      if (!isDirectory(folderPath)) continue
      for (const file of safeReaddir(folderPath)) {
        if (!/\.log$/i.test(file)) continue
        const path = join(folderPath, file)
        try {
          const { size, mtimeMs } = statSync(path)
          out.push({ path, name: `${folder}/${file}`, size, mtimeMs, kind: 'crash' })
        } catch {
          // Ignore.
        }
      }
    }
  }

  out.sort((a, b) => b.mtimeMs - a.mtimeMs)
  // The newest plain log is the one the editor is appending to right now.
  if (out.length > 0 && out[0].kind === 'backup') out[0].kind = 'live'
  else {
    const live = out.find((entry) => entry.kind === 'backup')
    if (live !== undefined) live.kind = 'live'
  }
  return out
}

/**
 * Find the live log path for a project, used to tell a caller where to look next.
 * @param {string} projectDir
 * @param {string} projectName
 * @returns {string}
 */
export function liveLogPath(projectDir, projectName) {
  const canonical = join(projectDir, 'Saved', 'Logs', `${projectName}.log`)
  if (existsSync(canonical)) return canonical
  const files = listLogFiles(projectDir)
  return files.length > 0 ? files[0].path : canonical
}

/**
 * Read a slice of a log file and de-duplicate it.
 *
 * Reads from `fromByte` so a caller polling a growing file pays only for new bytes;
 * the returned `nextByte` is the cursor to pass to the next call. A trailing partial
 * line is left unread so the next poll sees it whole.
 *
 * @param {object} options
 * @param {string} options.path
 * @param {number} [options.fromByte] Cursor from a previous call; 0 reads from the start.
 * @param {number} [options.maxBytes]
 * @param {number} [options.maxLines]
 * @param {boolean} [options.dedupe] Collapse repeated messages. Default true.
 * @param {boolean} [options.aggregate] Sum counts across the whole slice, not just runs.
 * @param {'all'|'error'|'warning'|'display'|'log'} [options.severity]
 * @param {string} [options.contains] Case-insensitive substring filter.
 * @param {string} [options.regex] Regular-expression filter.
 * @returns {{
 *   lines: { n: number, text: string, count: number }[],
 *   nextByte: number,
 *   fileSize: number,
 *   eof: boolean,
 *   truncated: boolean,
 *   stats: { scanned: number, returned: number, filtered: number, collapsed: number },
 * }}
 */
export function readLog(options) {
  const fromByte = Math.max(0, Math.floor(options.fromByte ?? 0))
  const maxBytes = clamp(options.maxBytes ?? DEFAULT_MAX_BYTES, 1024, MAX_MAX_BYTES)
  const maxLines = clamp(options.maxLines ?? 200, 1, 2000)
  const dedupe = options.dedupe !== false
  const aggregate = options.aggregate === true

  const fileSize = safeSize(options.path)
  if (fileSize === 0 && !existsSync(options.path)) {
    throw codedError(`log file not found: ${options.path}`, 'UE_LOG_MISSING')
  }

  // A cursor past the end means the file rotated or was truncated between calls: the
  // live log became a dated backup and a fresh file took its place. Re-reading from
  // the start is the only sane recovery, and the caller is told it happened.
  const staleCursor = fromByte > fileSize
  const effectiveFrom = staleCursor ? 0 : fromByte

  const start = Math.min(effectiveFrom, fileSize)
  const length = Math.min(maxBytes, Math.max(0, fileSize - start))
  let text = ''
  if (length > 0) {
    const fd = openSync(options.path, 'r')
    try {
      const buffer = Buffer.allocUnsafe(length)
      const read = readSync(fd, buffer, 0, length, start)
      text = buffer.subarray(0, read).toString('utf8')
    } finally {
      closeSync(fd)
    }
  }

  // Drop a trailing partial line and say so: the editor writes continuously, so the
  // last line may be half-flushed. Withholding it keeps line boundaries honest, and
  // the flag tells the caller more is coming.
  let consumed = start + Buffer.byteLength(text, 'utf8')
  let partialLinePending = false
  const lastNewline = text.lastIndexOf('\n')
  if (lastNewline >= 0 && lastNewline < text.length - 1) {
    const partial = text.slice(lastNewline + 1)
    text = text.slice(0, lastNewline + 1)
    consumed -= Buffer.byteLength(partial, 'utf8')
    partialLinePending = true
  } else if (lastNewline < 0 && text.length > 0) {
    text = ''
    consumed = start
    partialLinePending = true
  }

  const rawLines = text.length === 0 ? [] : text.split('\n')
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop()

  const severityFilter = buildSeverityFilter(options.severity)
  const contains = options.contains !== undefined && options.contains.length > 0
    ? options.contains.toLowerCase()
    : undefined
  const regex = options.regex !== undefined && options.regex.length > 0
    ? buildRegex(options.regex)
    : undefined

  /** @type {{ n: number, text: string, count: number }[]} */
  const lines = []
  /** @type {Map<string, { index: number }>} */
  const aggregated = new Map()
  let scanned = 0
  let filtered = 0
  let collapsed = 0
  /** @type {string|undefined} */
  let lastKey
  let lineNo = countLinesBefore(options.path, start)

  const truncatedByLines = { value: false }

  for (const rawLine of rawLines) {
    scanned += 1
    lineNo += 1
    const line = rawLine.length > MAX_LINE_CHARS ? `${rawLine.slice(0, MAX_LINE_CHARS)}…` : rawLine

    if (severityFilter !== undefined && !severityFilter(line)) {
      filtered += 1
      continue
    }
    if (contains !== undefined && !line.toLowerCase().includes(contains)) {
      filtered += 1
      continue
    }
    if (regex !== undefined && !regex.test(line)) {
      filtered += 1
      continue
    }

    if (!dedupe) {
      if (lines.length >= maxLines) {
        truncatedByLines.value = true
        break
      }
      lines.push({ n: lineNo, text: line, count: 1 })
      continue
    }

    const key = normalizeForCompare(line)
    if (aggregate) {
      const existing = aggregated.get(key)
      if (existing !== undefined) {
        lines[existing.index].count += 1
        collapsed += 1
        continue
      }
      if (lines.length >= maxLines) {
        truncatedByLines.value = true
        break
      }
      aggregated.set(key, { index: lines.length })
      lines.push({ n: lineNo, text: line, count: 1 })
      continue
    }

    // Run-length collapse: identical consecutive messages (ignoring time) fold.
    if (key === lastKey && lines.length > 0) {
      lines[lines.length - 1].count += 1
      collapsed += 1
      continue
    }
    if (lines.length >= maxLines) {
      truncatedByLines.value = true
      break
    }
    lastKey = key
    lines.push({ n: lineNo, text: line, count: 1 })
  }

  return {
    lines,
    nextByte: consumed,
    fileSize,
    eof: consumed >= fileSize,
    truncated: truncatedByLines.value || start + length < fileSize,
    staleCursor,
    partialLinePending,
    stats: { scanned, returned: lines.length, filtered, collapsed },
  }
}

/**
 * Frequency summary: which messages dominate the log, most frequent first.
 *
 * This is the triage view an agent needs before reading anything: one call answers
 * "what is this log full of" without paging through it.
 *
 * @param {object} options
 * @param {string} options.path
 * @param {number} [options.fromByte]
 * @param {number} [options.maxBytes]
 * @param {number} [options.top] How many distinct messages to return. Default 20.
 * @param {'all'|'error'|'warning'|'display'|'log'} [options.severity]
 * @param {string} [options.contains]
 * @param {string} [options.regex]
 * @returns {{ entries: { count: number, text: string, firstLine: number }[], scanned: number, distinct: number, nextByte: number, fileSize: number }}
 */
export function summarizeLog(options) {
  const fromByte = Math.max(0, Math.floor(options.fromByte ?? 0))
  const maxBytes = clamp(options.maxBytes ?? DEFAULT_MAX_BYTES, 1024, MAX_MAX_BYTES)
  const top = clamp(options.top ?? 20, 1, 200)

  const fileSize = safeSize(options.path)
  if (fileSize === 0 && !existsSync(options.path)) {
    throw codedError(`log file not found: ${options.path}`, 'UE_LOG_MISSING')
  }
  // A cursor past the end means the file rotated or was truncated between calls: the
  // live log became a dated backup and a fresh file took its place. Re-reading from
  // the start is the only sane recovery, and the caller is told it happened.
  const staleCursor = fromByte > fileSize
  const effectiveFrom = staleCursor ? 0 : fromByte

  const start = Math.min(effectiveFrom, fileSize)
  const length = Math.min(maxBytes, Math.max(0, fileSize - start))
  let text = ''
  if (length > 0) {
    const fd = openSync(options.path, 'r')
    try {
      const buffer = Buffer.allocUnsafe(length)
      const read = readSync(fd, buffer, 0, length, start)
      text = buffer.subarray(0, read).toString('utf8')
    } finally {
      closeSync(fd)
    }
  }
  let consumed = start + Buffer.byteLength(text, 'utf8')
  const lastNewline = text.lastIndexOf('\n')
  if (lastNewline >= 0 && lastNewline < text.length - 1) {
    const partial = text.slice(lastNewline + 1)
    text = text.slice(0, lastNewline + 1)
    consumed -= Buffer.byteLength(partial, 'utf8')
  }

  const severityFilter = buildSeverityFilter(options.severity)
  const contains = options.contains !== undefined && options.contains.length > 0
    ? options.contains.toLowerCase()
    : undefined
  const regex = options.regex !== undefined && options.regex.length > 0 ? buildRegex(options.regex) : undefined

  /** @type {Map<string, { count: number, text: string, firstLine: number }>} */
  const counts = new Map()
  let scanned = 0
  let lineNo = countLinesBefore(options.path, start)
  for (const rawLine of text.split('\n')) {
    if (rawLine.length === 0) continue
    lineNo += 1
    scanned += 1
    if (severityFilter !== undefined && !severityFilter(rawLine)) continue
    if (contains !== undefined && !rawLine.toLowerCase().includes(contains)) continue
    if (regex !== undefined && !regex.test(rawLine)) continue
    const key = normalizeForCompare(rawLine)
    // A blank or whitespace-only line carries nothing; dropping it keeps the
    // frequency list to messages that mean something.
    if (key.length === 0) continue
    const existing = counts.get(key)
    if (existing === undefined) {
      // Store the timestamp-stripped text: in a frequency view the prefix is noise.
      counts.set(key, { count: 1, text: key.slice(0, MAX_LINE_CHARS), firstLine: lineNo })
    } else {
      existing.count += 1
    }
  }

  const entries = [...counts.values()].sort((a, b) => b.count - a.count).slice(0, top)
  return { entries, scanned, distinct: counts.size, nextByte: consumed, fileSize }
}

/**
 * Strip the volatile parts of a line so repeated messages compare equal.
 * @param {string} line
 * @returns {string}
 */
export function normalizeForCompare(line) {
  return line.replace(TIMESTAMP_PREFIX, '').replace(/\s+/g, ' ').trim()
}

/**
 * @param {'all'|'error'|'warning'|'display'|'log'|undefined} severity
 * @returns {((line: string) => boolean)|undefined}
 */
function buildSeverityFilter(severity) {
  if (severity === undefined || severity === 'all') return undefined
  switch (severity) {
    case 'error':
      return (line) => /(^|:)\s*(Error|Fatal error|Fatal)\s*:/i.test(line) || /\bFatal error\b/i.test(line)
    case 'warning':
      return (line) => /(^|:)\s*Warning\s*:/i.test(line) || /\bWarning\b/i.test(line)
    case 'display':
      return (line) => /(^|:)\s*Display\s*:/i.test(line)
    case 'log':
      return (line) => !/(^|:)\s*(Error|Warning|Fatal)\s*:/i.test(line)
    default:
      return undefined
  }
}

/**
 * @param {string} source
 * @returns {RegExp}
 */
function buildRegex(source) {
  try {
    return new RegExp(source, 'i')
  } catch {
    throw codedError(`invalid regex: ${source}`, 'UE_LOG_BAD_REGEX')
  }
}

/**
 * Count newline bytes before `offset` so reported line numbers are absolute.
 * Reads in chunks to avoid slurping a large file.
 * @param {string} path
 * @param {number} offset
 * @returns {number}
 */
function countLinesBefore(path, offset) {
  if (offset <= 0) return 0
  const fd = openSync(path, 'r')
  try {
    const chunk = 256 * 1024
    let remaining = offset
    let position = 0
    let newlines = 0
    const buffer = Buffer.allocUnsafe(Math.min(chunk, offset))
    while (remaining > 0) {
      const want = Math.min(chunk, remaining)
      const read = readSync(fd, buffer, 0, want, position)
      if (read <= 0) break
      for (let i = 0; i < read; i += 1) if (buffer[i] === 0x0a) newlines += 1
      position += read
      remaining -= read
    }
    return newlines
  } finally {
    closeSync(fd)
  }
}

/**
 * @param {string} p
 * @returns {string[]}
 */
function safeReaddir(p) {
  try {
    return readdirSync(p)
  } catch {
    return []
  }
}

/**
 * @param {string} p
 * @returns {boolean}
 */
function isDirectory(p) {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

/**
 * @param {string} p
 * @returns {number}
 */
function safeSize(p) {
  try {
    return statSync(p).size
  } catch {
    return 0
  }
}

/**
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clamp(value, min, max) {
  return Math.min(max, Math.max(min, Math.floor(value)))
}

/**
 * @param {string} message
 * @param {string} code
 * @returns {Error}
 */
function codedError(message, code) {
  const error = new Error(message)
  // @ts-expect-error a coded error the tool reports as a structured failure
  error.code = code
  return error
}

/**
 * @param {string} p
 * @returns {string}
 */
export function baseName(p) {
  return basename(p)
}
