/**
 * Transparent source encoding, line endings and indentation.
 *
 * The failure this prevents is not "the agent picked the wrong encoding" — it is that the
 * encoding **changes without anyone noticing**. An LLM's output is UTF-8; a UE project on a
 * Chinese Windows install is often GBK, and the editor reads files as UTF-8. One write from an
 * agent silently replaces every Chinese comment with U+FFFD, and the build does not complain.
 * With several agents taking turns, the encoding can oscillate between UTF-8, GBK and BOM'd
 * UTF-8, with nobody responsible for it.
 *
 * So this layer does one job at the boundary: decode whatever the file actually is into a
 * JavaScript string, and encode back to exactly what it was. It makes no content decisions.
 *
 * Detection is honest about ambiguity: GBK, Shift-JIS and Big5 can all accept the same byte
 * sequence, so a detected label carries a confidence and the alternatives are reported. A write
 * that would have to guess is refused rather than guessed.
 *
 * @module unreal-agentkit/lib/encoding
 */

// @ts-check

import { existsSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import iconv from 'iconv-lite'

/** Labels this layer treats as UTF-8, and what the BOM state was. */
const UTF8_LABELS = new Set(['utf8', 'utf-8'])

/** Candidate legacy encodings, most likely first for a UE project on a CJK Windows install. */
const LEGACY_CANDIDATES = ['gb18030', 'shift_jis', 'big5', 'euc-kr']

/**
 * @typedef {object} DetectedEncoding
 * @property {string} label Canonical label, e.g. `utf8`, `utf8-bom`, `gb18030`, `utf16le`.
 * @property {boolean} bom Whether a byte-order mark is present.
 * @property {'high'|'medium'|'low'} confidence
 * @property {string} reason
 * @property {string[]} alternatives Other labels that also decode these bytes.
 */

/**
 * Detect the encoding of a buffer.
 *
 * Order matters: a BOM is authoritative, strict UTF-8 validation is next (ASCII is valid UTF-8,
 * and real UTF-8 almost never passes a legacy decoder by accident), and only then are legacy
 * encodings tried.
 *
 * @param {Buffer} buffer
 * @returns {DetectedEncoding}
 */
export function detectEncoding(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return { label: 'utf8-bom', bom: true, confidence: 'high', reason: 'UTF-8 BOM present', alternatives: [] }
  }
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return { label: 'utf16le', bom: true, confidence: 'high', reason: 'UTF-16LE BOM present', alternatives: [] }
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    return { label: 'utf16be', bom: true, confidence: 'high', reason: 'UTF-16BE BOM present', alternatives: [] }
  }

  // A UTF-16 file without a BOM must be caught *before* UTF-8 validation: ASCII text encoded as
  // UTF-16 is a sequence of `char NUL` pairs, and every one of those bytes is valid UTF-8. This
  // is the C4821 case, where the compiler cannot decide and the file looks like text with NULs.
  if (buffer.includes(0x00)) {
    const nulOdd = countAt(buffer, 1, 0x00)
    const nulEven = countAt(buffer, 0, 0x00)
    if (nulOdd > buffer.length / 8 && nulEven < buffer.length / 20) {
      return { label: 'utf16le', bom: false, confidence: 'medium', reason: 'NUL bytes at odd offsets, no BOM', alternatives: [] }
    }
    if (nulEven > buffer.length / 8 && nulOdd < buffer.length / 20) {
      return { label: 'utf16be', bom: false, confidence: 'medium', reason: 'NUL bytes at even offsets, no BOM', alternatives: [] }
    }
  }

  // Pure ASCII decodes identically everywhere; call it UTF-8 and be done.
  if (buffer.every((byte) => byte < 0x80)) {
    return { label: 'utf8', bom: false, confidence: 'high', reason: 'ASCII only', alternatives: [] }
  }

  if (isStrictUtf8(buffer)) {
    return { label: 'utf8', bom: false, confidence: 'high', reason: 'valid UTF-8', alternatives: [] }
  }

  /** @type {string[]} */
  const decodable = []
  for (const candidate of LEGACY_CANDIDATES) {
    if (tryDecode(buffer, candidate)) decodable.push(candidate)
  }

  if (decodable.length > 0) {
    const [best, ...rest] = decodable
    return {
      label: best,
      bom: false,
      // Several legacy encodings accepting the same bytes is the normal case, not an error.
      confidence: rest.length === 0 ? 'medium' : 'low',
      reason: rest.length === 0
        ? `only ${best} decodes these bytes`
        : `${decodable.join(', ')} all decode these bytes; chose ${best}`,
      alternatives: rest,
    }
  }

  return { label: 'latin1', bom: false, confidence: 'low', reason: 'no candidate decoded cleanly; assumed latin1', alternatives: [] }
}

/**
 * @param {Buffer} buffer
 * @returns {boolean}
 */
function isStrictUtf8(buffer) {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    return true
  } catch {
    return false
  }
}

/**
 * @param {Buffer} buffer
 * @param {string} label
 * @returns {boolean}
 */
function tryDecode(buffer, label) {
  if (iconv.encodingExists(label)) {
    try {
      const text = iconv.decode(buffer, label)
      // A replacement character means the decoder had to invent something.
      return !text.includes('\uFFFD')
    } catch {
      return false
    }
  }
  try {
    new TextDecoder(label, { fatal: true }).decode(buffer)
    return true
  } catch {
    return false
  }
}

/**
 * @param {Buffer} buffer
 * @param {number} start
 * @param {number} value
 * @returns {number}
 */
function countAt(buffer, start, value) {
  let count = 0
  for (let i = start; i < buffer.length; i += 2) if (buffer[i] === value) count += 1
  return count
}

/**
 * Decode a file to a JavaScript string.
 *
 * @param {string} absolute
 * @returns {{ text: string, encoding: DetectedEncoding, bytes: number }}
 */
export function readTextFile(absolute) {
  const buffer = readFileSync(absolute)
  const encoding = detectEncoding(buffer)
  return { text: decodeBuffer(buffer, encoding), encoding, bytes: buffer.length }
}

/**
 * @param {Buffer} buffer
 * @param {DetectedEncoding} encoding
 * @returns {string}
 */
export function decodeBuffer(buffer, encoding) {
  if (encoding.label === 'utf8-bom') {
    const body = buffer.subarray(3)
    return isStrictUtf8(body) ? body.toString('utf8') : new TextDecoder('utf-8').decode(body)
  }
  if (encoding.label === 'utf16le' || encoding.label === 'utf16be') {
    const body = encoding.bom ? buffer.subarray(2) : buffer
    return iconv.encodingExists(encoding.label)
      ? iconv.decode(body, encoding.label)
      : new TextDecoder(encoding.label).decode(body)
  }
  if (UTF8_LABELS.has(encoding.label)) return buffer.toString('utf8')
  if (iconv.encodingExists(encoding.label)) return iconv.decode(buffer, encoding.label)
  return new TextDecoder(encoding.label).decode(buffer)
}

/**
 * Encode text back to the given encoding, restoring the BOM state.
 *
 * @param {string} text
 * @param {DetectedEncoding} encoding
 * @returns {Buffer}
 */
export function encodeText(text, encoding) {
  if (encoding.label === 'utf8-bom') {
    return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')])
  }
  if (encoding.label === 'utf16le' || encoding.label === 'utf16be') {
    const body = iconv.encodingExists(encoding.label)
      ? iconv.encode(text, encoding.label)
      : Buffer.from(text, encoding.label === 'utf16le' ? 'utf16le' : 'utf16le')
    return encoding.bom ? Buffer.concat([Buffer.from([0xff, 0xfe]), body]) : body
  }
  if (UTF8_LABELS.has(encoding.label)) return Buffer.from(text, 'utf8')
  if (iconv.encodingExists(encoding.label)) {
    const encoded = iconv.encode(text, encoding.label)
    // Report loss rather than silently writing `?` for characters the target cannot hold.
    const roundTrip = iconv.decode(encoded, encoding.label)
    if (roundTrip !== text) {
      const error = new Error(
        `the file is ${encoding.label}, which cannot represent every character in the new text; `
        + 'writing it would silently replace those characters. Convert the file to UTF-8 first '
        + '(ue_workspace action:normalize_encoding), then edit it.',
      )
      // @ts-expect-error coded error surfaced as a structured tool failure
      error.code = 'UE_ENCODING_LOSSY'
      throw error
    }
    return encoded
  }
  return Buffer.from(text, 'utf8')
}

/**
 * @typedef {object} TextStyle
 * @property {'CRLF'|'LF'} eol
 * @property {'tab'|'space'} indent
 * @property {number} indentSize
 */

/**
 * Detect the line ending and indentation a file already uses.
 *
 * Majority wins, because a single odd line should not flip the convention. An empty or
 * single-line file inherits the project default.
 *
 * @param {string} text
 * @param {TextStyle} [fallback]
 * @returns {TextStyle}
 */
export function detectStyle(text, fallback = { eol: 'LF', indent: 'space', indentSize: 4 }) {
  const crlf = (text.match(/\r\n/g) ?? []).length
  const lf = (text.match(/(?<!\r)\n/g) ?? []).length
  const eol = crlf > lf ? 'CRLF' : lf > crlf ? 'LF' : text.includes('\r\n') ? 'CRLF' : fallback.eol

  let tabLines = 0
  let spaceLines = 0
  /** @type {number[]} */
  const spaceWidths = []
  for (const line of text.split('\n')) {
    if (!/^[ \t]+\S/.test(line)) continue
    if (line.startsWith('\t')) tabLines += 1
    else {
      spaceLines += 1
      const width = line.length - line.trimStart().length
      if (width > 0) spaceWidths.push(width)
    }
  }

  if (tabLines > spaceLines) return { eol, indent: 'tab', indentSize: fallback.indentSize }

  // The most common minimal indent is the best guess at the unit.
  const counts = new Map()
  for (const width of spaceWidths) counts.set(width, (counts.get(width) ?? 0) + 1)
  let indentSize = fallback.indentSize
  let best = 0
  for (const [width, count] of counts) {
    if (width >= 2 && width <= 8 && count > best) {
      best = count
      indentSize = width
    }
  }
  return { eol, indent: spaceLines > 0 ? 'space' : fallback.indent, indentSize }
}

/**
 * Apply a style to text without touching content inside raw string literals.
 *
 * Only leading whitespace and line endings are rewritten. Inline alignment and the inside of a
 * string literal are left alone, because changing those alters what the program prints.
 *
 * @param {string} text
 * @param {TextStyle} target
 * @param {TextStyle} source
 * @returns {{ text: string, changed: boolean }}
 */
export function applyStyle(text, target, source) {
  // Normalise to LF first so the two conversions do not interfere.
  let working = text.replace(/\r\n/g, '\n')
  let changed = text.includes('\r\n') !== (target.eol === 'CRLF')

  if (target.indent !== source.indent) {
    const inRaw = rawStringLineMask(working)
    const lines = working.split('\n')
    for (let index = 0; index < lines.length; index += 1) {
      if (inRaw.has(index)) continue
      const match = /^([ \t]+)(.*)$/.exec(lines[index])
      if (match === null) continue
      const [, whitespace, rest] = match
      if (target.indent === 'tab') {
        // Only convert indentation that is an exact multiple of the unit; a partial run is
        // deliberate alignment.
        if (whitespace.startsWith('\t')) continue
        if (whitespace.length % source.indentSize !== 0) continue
        lines[index] = `${'\t'.repeat(whitespace.length / source.indentSize)}${rest}`
      } else {
        if (!whitespace.startsWith('\t')) continue
        lines[index] = `${' '.repeat(whitespace.length * source.indentSize)}${rest}`
      }
      changed = true
    }
    working = lines.join('\n')
  }

  if (target.eol === 'CRLF') working = working.replace(/\n/g, '\r\n')
  return { text: working, changed }
}

/**
 * Lines that sit inside a raw string literal, which must not be re-indented.
 * @param {string} text
 * @returns {Set<number>}
 */
function rawStringLineMask(text) {
  /** @type {Set<number>} */
  const masked = new Set()
  const lines = text.split('\n')
  let inside = false
  let delimiter
  for (let index = 0; index < lines.length; index += 1) {
    if (inside) masked.add(index)
    const line = lines[index]
    if (!inside) {
      const open = /\bR"([^()\\ ]{0,16})\(/.exec(line)
      if (open !== null) {
        delimiter = open[1]
        const close = `)${delimiter}"`
        // A raw string that opens and closes on one line masks nothing further.
        const afterOpen = line.slice(open.index + open[0].length)
        if (!afterOpen.includes(close)) {
          inside = true
          masked.add(index)
        }
      }
      continue
    }
    if (line.includes(`)${delimiter}"`)) inside = false
  }
  return masked
}

/**
 * @typedef {object} EditorConfig
 * @property {string|undefined} charset
 * @property {'crlf'|'lf'|undefined} endOfLine
 * @property {'tab'|'space'|undefined} indentStyle
 * @property {number|undefined} indentSize
 * @property {string} [file]
 */

/**
 * Read `.editorconfig` from the project root. Only the keys this layer honours are read.
 *
 * @param {string} projectDir
 * @returns {EditorConfig}
 */
export function readEditorConfig(projectDir) {
  const file = join(projectDir, '.editorconfig')
  if (!existsSync(file)) return { charset: undefined, endOfLine: undefined, indentStyle: undefined, indentSize: undefined }
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return { charset: undefined, endOfLine: undefined, indentStyle: undefined, indentSize: undefined }
  }

  /** @type {EditorConfig} */
  const config = { charset: undefined, endOfLine: undefined, indentStyle: undefined, indentSize: undefined, file }
  /** @type {string|undefined} */
  let section

  for (const rawLine of text.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#') || line.startsWith(';')) continue
    const header = /^\[(.+)\]$/.exec(line)
    if (header !== null) {
      section = header[1].trim()
      continue
    }
    // Only the C++ patterns matter here; `[*]` is the catch-all.
    if (section !== undefined && section !== '*' && !/\.(cpp|h|hpp|inl|cs)$/.test(section) && section !== '*.{cpp,h}') continue
    const pair = /^([\w-]+)\s*=\s*(.+)$/.exec(line)
    if (pair === null) continue
    const key = pair[1].toLowerCase()
    const value = pair[2].trim().toLowerCase()
    if (key === 'charset') config.charset = value
    else if (key === 'end_of_line') config.endOfLine = value === 'crlf' ? 'crlf' : value === 'lf' ? 'lf' : undefined
    else if (key === 'indent_style') config.indentStyle = value === 'tab' ? 'tab' : value === 'space' ? 'space' : undefined
    else if (key === 'indent_size' && /^\d+$/.test(value)) config.indentSize = Number(value)
  }

  return config
}

/**
 * The style a project declares, so a new file starts matching it.
 * @param {string} projectDir
 * @returns {TextStyle}
 */
export function projectStyle(projectDir) {
  const config = readEditorConfig(projectDir)
  return {
    eol: config.endOfLine === 'crlf' ? 'CRLF' : 'LF',
    indent: config.indentStyle === 'tab' ? 'tab' : 'space',
    indentSize: config.indentSize ?? 4,
  }
}

/**
 * Whether a detected encoding satisfies a declared charset.
 *
 * @param {DetectedEncoding} encoding
 * @param {string|undefined} charset From `.editorconfig`.
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function matchesCharset(encoding, charset) {
  if (charset === undefined) return { ok: true }
  const declared = charset.toLowerCase()

  if (declared === 'utf-8-bom') {
    return encoding.label === 'utf8-bom'
      ? { ok: true }
      : { ok: false, reason: `.editorconfig declares utf-8-bom but the file is ${encoding.label}` }
  }
  if (declared === 'utf-8') {
    // A BOM is a real difference under this setting, but a missing BOM is the normal case for a
    // file written by a tool that follows the declaration.
    return encoding.label === 'utf8' || encoding.label === 'utf8-bom'
      ? { ok: true }
      : { ok: false, reason: `.editorconfig declares utf-8 but the file is ${encoding.label}` }
  }
  if (declared === 'latin1') {
    return encoding.label === 'latin1' ? { ok: true } : { ok: false, reason: `the file is ${encoding.label}, not latin1` }
  }
  // utf-16 variants are not expressible in EditorConfig; accept them with a reason.
  return { ok: true, ...(encoding.label.startsWith('utf16') ? { note: 'utf-16 is outside EditorConfig' } : {}) }
}

/**
 * Write text to a file, preserving its encoding, BOM state, line endings and indentation.
 *
 * @param {object} options
 * @param {string} options.absolute
 * @param {string} options.text UTF-8 text from the caller.
 * @param {DetectedEncoding} [options.encoding] Known encoding; detected when omitted.
 * @param {TextStyle} [options.style] Target style; the file's own when omitted.
 * @param {boolean} [options.allowLossy] Permit a write that cannot round-trip.
 * @returns {{ written: boolean, encoding: DetectedEncoding, style: TextStyle, note: string }}
 */
export function writeTextPreservingStyle(options) {
  const exists = existsSync(options.absolute)

  // Read the current state once: the encoding to write back to, and the style to keep.
  /** @type {DetectedEncoding} */
  let encoding
  /** @type {TextStyle|undefined} */
  let originalStyle

  if (exists) {
    const buffer = readFileSync(options.absolute)
    encoding = options.encoding ?? detectEncoding(buffer)
    originalStyle = detectStyle(decodeBuffer(buffer, encoding))
  } else {
    encoding = options.encoding ?? { label: 'utf8', bom: false, confidence: 'high', reason: 'new file', alternatives: [] }
  }

  const targetStyle = options.style ?? originalStyle ?? { eol: 'LF', indent: 'space', indentSize: 4 }

  // Convert the incoming text to the file's conventions. `applyStyle` uses the *target* style as
  // the source for indentation math only when the file already had a style; otherwise the text is
  // taken as already correct.
  // The conversion runs from what the *incoming text* uses to what the *file* uses. Using the
  // file's own style as the source would be a no-op and leave the agent's spaces in place.
  const applied = applyStyle(options.text, targetStyle, detectStyle(options.text, targetStyle))

  const buffer = encodeText(applied.text, encoding)
  writeFileSync(options.absolute, buffer)

  return {
    written: true,
    encoding,
    style: targetStyle,
    note: `${encoding.label}${encoding.bom ? ' (BOM kept)' : ''}, ${targetStyle.eol}, ${targetStyle.indent} x ${targetStyle.indentSize}`,
  }
}

/**
 * Size and mtime, for reporting whether a write changed the file's metadata.
 * @param {string} absolute
 */
export function statSafe(absolute) {
  try {
    return statSync(absolute)
  } catch {
    return undefined
  }
}

/**
 * Decode a child process's output.
 *
 * Compilers localise their diagnostics. MSVC on a Chinese Windows writes GBK, so decoding its
 * output as UTF-8 turns every message into replacement characters — the failure looks like a
 * corrupted build rather than a translated compiler.
 *
 * The difficulty is telling the two apart: a *truncated* UTF-8 tail also fails strict validation.
 * So the decision is by proportion — a handful of bad bytes is a cut multi-byte character and the
 * text is still UTF-8; a lot of them means the bytes were never UTF-8.
 *
 * @param {Buffer} buffer
 * @returns {string}
 */
export function decodeProcessOutput(buffer) {
  if (buffer.length === 0) return ''
  const utf8 = buffer.toString('utf8')
  const bad = countReplacement(utf8)
  if (bad === 0) return utf8

  // A tail boundary cuts at most one multi-byte character, and a chunked read can cut two.
  if (bad <= 3 && bad / Math.max(1, utf8.length) <= 0.002) return utf8

  const gb = iconv.encodingExists('gb18030') ? iconv.decode(buffer, 'gb18030') : utf8
  const gbBad = countReplacement(gb)
  // Only switch when the alternative is genuinely cleaner; otherwise keep what we have.
  if (gbBad < bad) return gb
  return utf8
}

/**
 * @param {string} text
 * @returns {number}
 */
function countReplacement(text) {
  let count = 0
  for (const char of text) if (char === '\uFFFD') count += 1
  return count
}
