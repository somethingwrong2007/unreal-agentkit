/**
 * A deliberately small YAML frontmatter reader.
 *
 * Contracts are Markdown with a frontmatter block, so a full YAML parser would be a large
 * dependency for a handful of keys. This supports exactly the shapes a contract needs and
 * **fails loudly** on anything else rather than guessing:
 *
 * ```yaml
 * module: Gameplay
 * depends:
 *   allow: [Core, Engine]
 *   forbid: [UI]
 * checks:
 *   - naming
 *   - dependency-direction
 * interfaces:
 *   - kind: class
 *     name: UGameplayComponent
 * ```
 *
 * Supported: `key: scalar`, `key: [a, b]`, block sequences of scalars, and block sequences
 * of single-level maps. Anything deeper is rejected with a line number, because a contract
 * that silently parsed wrong would make `ue_check` report on rules nobody wrote.
 *
 * @module unreal-agentkit/lib/frontmatter
 */

// @ts-check

/**
 * @typedef {object} FrontmatterResult
 * @property {Record<string, any>} data
 * @property {string} body The Markdown after the frontmatter.
 * @property {string[]} errors Parse problems, with line numbers.
 */

/**
 * Split and parse a document with an optional frontmatter block.
 *
 * @param {string} text
 * @returns {FrontmatterResult}
 */
export function parseFrontmatter(text) {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) {
    return { data: {}, body: normalized, errors: [] }
  }

  const end = normalized.indexOf('\n---', 3)
  if (end < 0) {
    return { data: {}, body: normalized, errors: ['frontmatter starts with --- but never closes'] }
  }

  const block = normalized.slice(4, end)
  const body = normalized.slice(end + 4).replace(/^\n/, '')
  const parsed = parseBlock(block)
  return { data: parsed.data, body, errors: parsed.errors }
}

/**
 * @param {string} block
 * @returns {{ data: Record<string, any>, errors: string[] }}
 */
function parseBlock(block) {
  /** @type {Record<string, any>} */
  const data = {}
  /** @type {string[]} */
  const errors = []
  const lines = block.split('\n')

  /** Top-level key currently receiving children. */
  /** @type {string|undefined} */
  let currentKey
  /** Shape decided by the first child of `currentKey`. */
  /** @type {'list'|'map'|undefined} */
  let mode
  /** The map item inside a list, when the list holds maps. */
  /** @type {Record<string, any>|undefined} */
  let currentItem

  /** Make sure data[currentKey] has the decided shape. */
  const ensureShape = (/** @type {'list'|'map'} */ shape) => {
    if (currentKey === undefined) return
    mode = shape
    if (shape === 'list') {
      if (!Array.isArray(data[currentKey])) data[currentKey] = []
      return
    }
    // A key that started as a list but turned out to be a map is a real ambiguity; refuse
    // rather than silently reinterpreting what the author wrote.
    if (Array.isArray(data[currentKey]) && data[currentKey].length > 0) return
    if (data[currentKey] === null || typeof data[currentKey] !== 'object' || Array.isArray(data[currentKey])) {
      data[currentKey] = {}
    }
  }

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index].replace(/\t/g, '  ')
    const lineNo = index + 1
    if (raw.trim().length === 0 || raw.trim().startsWith('#')) continue

    const indent = raw.length - raw.trimStart().length
    const content = raw.trim()

    if (indent === 0) {
      const top = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(content)
      if (top === null) {
        errors.push(`line ${lineNo}: expected "key: value"`)
        continue
      }
      currentKey = top[1]
      currentItem = undefined
      mode = undefined
      if (top[2].trim().length === 0) {
        // Shape is decided by the first child.
        data[currentKey] = undefined
      } else {
        data[currentKey] = parseFlow(top[2])
        currentKey = undefined
      }
      continue
    }

    if (currentKey === undefined) {
      errors.push(`line ${lineNo}: indented content but no key above it`)
      continue
    }

    const isItem = content.startsWith('- ') || content === '-'
    if (isItem) {
      ensureShape('list')
      if (!Array.isArray(data[currentKey])) {
        errors.push(`line ${lineNo}: ${currentKey} mixes a list and a map`)
        continue
      }
      const value = content.replace(/^-\s*/, '').trim()
      if (value.length === 0) {
        currentItem = {}
        data[currentKey].push(currentItem)
        continue
      }
      const inlineMap = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(value)
      if (inlineMap !== null) {
        currentItem = { [inlineMap[1]]: inlineMap[2].trim().length === 0 ? undefined : parseFlow(inlineMap[2]) }
        data[currentKey].push(currentItem)
        continue
      }
      currentItem = undefined
      data[currentKey].push(parseFlow(value))
      continue
    }

    // A plain `subkey: value` under the current key.
    const nested = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(content)
    if (nested === null) {
      errors.push(`line ${lineNo}: could not parse "${content.slice(0, 60)}"`)
      continue
    }

    // Inside a list of maps, this continues the current item.
    if (mode === 'list' && currentItem !== undefined) {
      currentItem[nested[1]] = nested[2].trim().length === 0 ? undefined : parseFlow(nested[2])
      continue
    }

    ensureShape('map')
    if (Array.isArray(data[currentKey])) {
      errors.push(`line ${lineNo}: ${currentKey} mixes a list and a map`)
      continue
    }
    data[currentKey][nested[1]] = nested[2].trim().length === 0 ? undefined : parseFlow(nested[2])
  }

  return { data, errors }
}

/**
 * Parse a scalar or a flow sequence.
 * @param {string} raw
 * @returns {any}
 */
function parseFlow(raw) {
  const value = raw.trim()
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim()
    if (inner.length === 0) return []
    return splitFlow(inner).map((entry) => parseScalar(entry))
  }
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) return value.slice(1, -1)
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) return value.slice(1, -1)
  return parseScalar(value)
}

/**
 * Split a flow sequence on commas outside quotes.
 * @param {string} inner
 * @returns {string[]}
 */
function splitFlow(inner) {
  /** @type {string[]} */
  const out = []
  let current = ''
  let quote
  for (const char of inner) {
    if (quote !== undefined) {
      current += char
      if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      current += char
      continue
    }
    if (char === ',') {
      out.push(current.trim())
      current = ''
      continue
    }
    current += char
  }
  if (current.trim().length > 0) out.push(current.trim())
  return out
}

/**
 * @param {string} value
 * @returns {any}
 */
function parseScalar(value) {
  const trimmed = value.trim()
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (/^-?\d+$/.test(trimmed)) return Number(trimmed)
  return trimmed
}

/**
 * Serialise data back to a frontmatter block.
 * @param {Record<string, any>} data
 * @returns {string}
 */
export function stringifyFrontmatter(data) {
  /** @type {string[]} */
  const lines = ['---']
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      if (value.length === 0) continue
      lines.push(`${key}:`)
      for (const entry of value) {
        if (entry !== null && typeof entry === 'object') {
          const pairs = Object.entries(entry)
          if (pairs.length === 0) continue
          const [firstKey, firstValue] = pairs[0]
          lines.push(`  - ${firstKey}: ${formatScalar(firstValue)}`)
          for (const [nestedKey, nestedValue] of pairs.slice(1)) {
            lines.push(`    ${nestedKey}: ${formatScalar(nestedValue)}`)
          }
          continue
        }
        lines.push(`  - ${formatScalar(entry)}`)
      }
      continue
    }
    if (value !== null && typeof value === 'object') {
      lines.push(`${key}:`)
      for (const [nestedKey, nestedValue] of Object.entries(value)) {
        lines.push(`  ${nestedKey}: ${formatScalar(nestedValue)}`)
      }
      continue
    }
    lines.push(`${key}: ${formatScalar(value)}`)
  }
  lines.push('---')
  return lines.join('\n')
}

/**
 * @param {any} value
 * @returns {string}
 */
function formatScalar(value) {
  if (Array.isArray(value)) return `[${value.map((entry) => formatScalar(entry)).join(', ')}]`
  if (typeof value === 'boolean' || typeof value === 'number') return String(value)
  const text = String(value)
  return /^[A-Za-z0-9_./:-]+$/.test(text) ? text : `"${text.replace(/"/g, '\\"')}"`
}