/**
 * Doxygen comment handling.
 *
 * Two problems, both well documented in practice:
 *
 * 1. **Agents drop existing comments.** A model rewriting a function tends to regenerate it from
 *    the signature, and the Doxygen block above it silently disappears. The knowledge was already
 *    written; losing it means the next reader starts over.
 * 2. **Agents write comments in inconsistent formats.** Without a template, the same project ends
 *    up with `//`, `/* *\/` and half-Doxygen blocks, and the blueprint tooltip for each function
 *    looks different.
 *
 * So this module does not police prose. It makes *losing* documentation a visible event, and makes
 * *generating* it start from the project's own format.
 *
 * @module unreal-agentkit/lib/doxygen
 */

// @ts-check

/**
 * @typedef {object} DocBlock
 * @property {number} startLine 1-based.
 * @property {number} endLine 1-based.
 * @property {string} text The whole block, including delimiters.
 * @property {string[]} tags Tags found, e.g. `@param`, `@return`.
 */

/**
 * Extract every Doxygen block (`/** ... *\/`) from a source text.
 *
 * A plain `/* ... *\/` comment is not documentation and is ignored — otherwise every file would
 * look like it had docs to lose.
 *
 * @param {string} text
 * @returns {DocBlock[]}
 */
export function extractDocBlocks(text) {
  /** @type {DocBlock[]} */
  const out = []
  const normalized = text.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')

  let startIndex = -1
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (startIndex < 0) {
      // `/**` opens a doc block; `/**/` on one line closes immediately.
      const open = line.indexOf('/**')
      if (open < 0) continue
      // `/**<` is a trailing doc for the previous member; still a doc block.
      if (line.indexOf('*/', open + 3) >= 0) {
        const block = line.slice(open, line.indexOf('*/', open + 3) + 2)
        out.push(makeBlock(index, index, block))
        continue
      }
      startIndex = index
      continue
    }
    if (line.includes('*/')) {
      const block = lines.slice(startIndex, index + 1).join('\n')
      out.push(makeBlock(startIndex, index, block))
      startIndex = -1
    }
  }

  return out
}

/**
 * @param {number} startIndex
 * @param {number} endIndex
 * @param {string} block
 * @returns {DocBlock}
 */
function makeBlock(startIndex, endIndex, block) {
  return {
    startLine: startIndex + 1,
    endLine: endIndex + 1,
    text: block,
    tags: [...new Set([...block.matchAll(/@(\w+)/g)].map((match) => `@${match[1]}`))],
  }
}

/**
 * Documentation that existed before a change and no longer exists after it.
 *
 * Comparison is on the comment's *content* rather than its position, so moving a function with its
 * comment is not reported as a loss — only deleting or rewriting the text is.
 *
 * @param {string} before
 * @param {string} after
 * @returns {{ lost: { summary: string, startLine: number }[], added: number, kept: number }}
 */
export function compareDocBlocks(before, after) {
  const beforeBlocks = extractDocBlocks(before)
  const afterBlocks = extractDocBlocks(after)
  const afterContent = new Set(afterBlocks.map((block) => normalizeBlock(block.text)))

  /** @type {{ summary: string, startLine: number }[]} */
  const lost = []
  let kept = 0
  for (const block of beforeBlocks) {
    if (afterContent.has(normalizeBlock(block.text))) {
      kept += 1
      continue
    }
    lost.push({ summary: summarize(block), startLine: block.startLine })
  }

  return { lost, added: Math.max(0, afterBlocks.length - kept), kept }
}

/**
 * @param {string} text
 * @returns {string}
 */
function normalizeBlock(text) {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^\s*\*?\s?/, '').trim())
    .filter((line) => line.length > 0)
    .join(' ')
}

/**
 * @param {DocBlock} block
 * @returns {string}
 */
function summarize(block) {
  const brief = /@brief\s+(.+)/.exec(block.text)?.[1]
  if (brief !== undefined) return brief.trim().slice(0, 80)
  const body = block.text
    .replace(/\/\*\*|\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/^\s*\*\s?/, '').trim())
    .filter((line) => line.length > 0 && !line.startsWith('@'))
    .join(' ')
  return body.slice(0, 80) || '(no summary)'
}

/**
 * Whether a declaration at a 1-based line already has a doc block directly above it.
 *
 * @param {string} text
 * @param {number} line 1-based line of the declaration.
 * @returns {boolean}
 */
export function hasDocAbove(text, line) {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  // Walk backwards over attribute lines (macros, specifiers) to find the block or a blank line.
  for (let index = line - 2; index >= 0 && index >= line - 12; index -= 1) {
    const current = lines[index]
    if (current === undefined) break
    const trimmed = current.trim()
    if (trimmed.length === 0) return false
    if (trimmed.startsWith('*/')) {
      // Confirm it is a doc block and not a plain one.
      for (let back = index; back >= 0 && back >= index - 40; back -= 1) {
        if (lines[back].includes('/**')) return true
        if (lines[back].includes('/*') && !lines[back].includes('/**')) return false
      }
      return false
    }
    if (trimmed.endsWith(';') || trimmed.startsWith('//')) return false
  }
  return false
}

/**
 * Build a Doxygen block in the project's style.
 *
 * @param {object} options
 * @param {string} options.brief One-line summary. Placeholder text is fine; the agent fills it.
 * @param {string[]} [options.params] Parameter names, in order.
 * @param {string} [options.returns] Return description; omitted for `void`.
 * @param {string} [options.indent] Leading whitespace for the block.
 * @returns {string}
 */
export function docSkeleton(options) {
  const indent = options.indent ?? '\t'
  /** @type {string[]} */
  const lines = [`${indent}/**`, `${indent} * @brief ${options.brief}`]
  for (const param of options.params ?? []) {
    lines.push(`${indent} * @param ${param} ${'TODO: describe'}`)
  }
  if (options.returns !== undefined) lines.push(`${indent} * @return ${options.returns}`)
  lines.push(`${indent} */`)
  return lines.join('\n')
}

/**
 * Parse a parameter list into names, so a skeleton names the real parameters.
 *
 * @param {string} params e.g. `float Amount, const FString& Name = TEXT("")`
 * @returns {string[]}
 */
export function paramNames(params) {
  const source = (params ?? '').trim()
  if (source.length === 0) return []
  /** @type {string[]} */
  const out = []
  let depth = 0
  let current = ''
  for (const char of source) {
    if (char === '(' || char === '<' || char === '[') depth += 1
    if (char === ')' || char === '>' || char === ']') depth -= 1
    if (char === ',' && depth === 0) {
      out.push(current)
      current = ''
      continue
    }
    current += char
  }
  if (current.trim().length > 0) out.push(current)

  /** @type {string[]} */
  const names = []
  for (const entry of out) {
    const withoutDefault = entry.split('=')[0].trim()
    const name = /([A-Za-z_]\w*)\s*$/.exec(withoutDefault)?.[1]
    if (name !== undefined) names.push(name)
  }
  return names
}