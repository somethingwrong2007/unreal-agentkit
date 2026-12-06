/**
 * Prior-art search: find how this project already solved a problem.
 *
 * The documented failure mode is not weak generation but guessing: when a mechanic
 * has several valid implementations in Unreal, an agent with no example invents one,
 * compiles it, and discovers it violates the project's own conventions. The fix is to
 * show it what the project already does.
 *
 * This module indexes C++ declarations and class bodies and scores them against a
 * query, so an agent can ask "how is a component that ticks here" and get real
 * files instead of a generic answer.
 *
 * It ranks by evidence the project actually contains — a base class match, a
 * specifier match, a name match — and never claims a file is relevant without a
 * reason.
 *
 * @module unreal-agentkit/lib/similar
 */

// @ts-check

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseHeader, moduleNameOf } from './symbols.js'

/**
 * @typedef {object} SourceUnit
 * @property {string} file
 * @property {string} module
 * @property {string} kind 'class'|'struct'|'enum'|'interface'
 * @property {string} name
 * @property {string} [parent]
 * @property {string[]} specifiers
 * @property {string[]} memberNames
 * @property {string[]} memberTypes
 * @property {string[]} includes
 * @property {number} lineCount
 */

/**
 * Build a searchable index of the project's reflected types.
 *
 * Only reflected types are indexed: an agent looking for prior art wants the
 * classes it can extend or call, not every helper function.
 *
 * @param {object} options
 * @param {string} options.projectDir
 * @param {number} [options.maxFiles]
 * @returns {SourceUnit[]}
 */
export function buildIndex(options) {
  const maxFiles = options.maxFiles ?? 4000
  /** @type {SourceUnit[]} */
  const units = []
  // Plugins under Source/ would otherwise be visited twice, producing duplicate hits.
  /** @type {Set<string>} */
  const visited = new Set()
  let seen = 0

  for (const root of [join(options.projectDir, 'Source'), join(options.projectDir, 'Plugins')]) {
    if (!existsSync(root)) continue
    for (const file of walkHeaders(root, 0)) {
      if (seen >= maxFiles) return units
      if (visited.has(file)) continue
      visited.add(file)
      seen += 1
      let text
      try {
        text = readFileSync(file, 'utf8')
      } catch {
        continue
      }
      // Cheap gate: most headers declare no reflected type.
      if (!/UCLASS|USTRUCT|UENUM|UINTERFACE/.test(text)) continue

      const lineCount = text.split('\n').length
      for (const type of parseHeader(file, text)) {
        // A type can be declared in two different headers at once (a duplicate the
        // UHT rejects — it exists in real projects). Key by name so a search returns
        // one hit per type, not one per file.
        const key = `type:${type.name}`
        if (visited.has(key)) continue
        visited.add(key)
        units.push({
          file,
          module: moduleNameOf(file),
          kind: type.kind,
          name: type.name,
          ...(type.parent === undefined ? {} : { parent: type.parent }),
          specifiers: type.specifiers,
          memberNames: type.members.map((member) => member.name),
          memberTypes: type.members.map((member) => member.type),
          includes: type.includes,
          lineCount,
        })
      }
    }
  }
  return units
}

/**
 * Score and rank index entries against a free-text query.
 *
 * Scoring is deliberately explainable: every point comes from a named signal, and
 * the winning signals are returned so the caller can judge the match. A zero score
 * is never returned as a result.
 *
 * @param {SourceUnit[]} units
 * @param {object} options
 * @param {string} [options.query] Free text, e.g. "component that ticks".
 * @param {string} [options.parent] Match types deriving from this class.
 * @param {string} [options.specifier] Match types carrying this specifier.
 * @param {string} [options.member] Match types declaring this member name.
 * @param {number} [options.limit]
 * @returns {{ unit: SourceUnit, score: number, reasons: string[] }[]}
 */
export function searchSimilar(units, options) {
  const limit = options.limit ?? 10
  const terms = tokenize(options.query ?? '')
  const parentFilter = normalizeClass(options.parent)
  const specifierFilter = options.specifier?.toLowerCase()
  const memberFilter = options.member?.toLowerCase()

  /** @type {{ unit: SourceUnit, score: number, reasons: string[] }[]} */
  const scored = []

  for (const unit of units) {
    /** @type {string[]} */
    const reasons = []
    let score = 0

    if (parentFilter !== undefined) {
      const parent = normalizeClass(unit.parent)
      if (parent === undefined) continue
      // Accept a derived match too: a child of the requested parent is usually what
      // the caller means by "how does this project use X".
      if (parent === parentFilter) {
        score += 100
        reasons.push(`derives from ${unit.parent}`)
      } else if (parent.endsWith(parentFilter)) {
        score += 60
        reasons.push(`derives from a ${unit.parent} subclass`)
      } else {
        continue
      }
    }

    if (specifierFilter !== undefined) {
      const hit = unit.specifiers.find((specifier) => specifier.toLowerCase().startsWith(specifierFilter))
      if (hit === undefined) continue
      score += 40
      reasons.push(`has specifier ${hit}`)
    }

    if (memberFilter !== undefined) {
      // Only declarations are indexed, so an override defined in a .cpp (BeginPlay,
      // Tick) will not match here. That is a real limit of a declaration-only index.
      const hit = unit.memberNames.find((name) => name.toLowerCase() === memberFilter)
      if (hit === undefined) continue
      score += 40
      reasons.push(`declares member ${hit}`)
    }

    // Free-text terms match the type name, its parent, its members and its includes.
    if (terms.length > 0) {
      const haystack = [
        unit.name,
        unit.parent ?? '',
        ...unit.memberNames,
        ...unit.memberTypes,
        ...unit.specifiers,
        ...unit.includes,
      ].join(' ').toLowerCase()

      let matched = 0
      for (const term of terms) {
        if (haystack.includes(term)) {
          matched += 1
          score += 10
        }
      }
      if (matched === terms.length) {
        score += 20
        reasons.push(`matches every term (${terms.join(' ')})`)
      } else if (matched > 0) {
        reasons.push(`matches ${matched}/${terms.length} terms`)
      }
    }

    if (score === 0) continue
    scored.push({ unit, score, reasons })
  }

  scored.sort((a, b) => b.score - a.score || a.unit.name.localeCompare(b.unit.name))
  return scored.slice(0, limit)
}

/**
 * Return a bounded body excerpt so the caller can read the shape of a match without
 * a second call. Truncation is explicit.
 *
 * @param {SourceUnit} unit
 * @param {object} [options]
 * @param {number} [options.maxLines]
 * @returns {string}
 */
export function excerptOf(unit, options = {}) {
  const maxLines = options.maxLines ?? 40
  let text
  try {
    text = readFileSync(unit.file, 'utf8')
  } catch {
    return ''
  }
  const lines = text.split('\n')
  const start = Math.max(0, lines.findIndex((line) => line.includes(unit.name)) - 2)
  const slice = lines.slice(start, start + maxLines)
  const truncated = start + maxLines < lines.length
  return slice.join('\n').replace(/\r/g, '') + (truncated ? '\n… (truncated)' : '')
}

/**
 * Split a query into searchable terms.
 * @param {string} query
 * @returns {string[]}
 */
function tokenize(query) {
  return query
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((term) => term.length > 2)
    .slice(0, 8)
}

/**
 * Compare class names ignoring the U/A/F prefix and any namespace.
 * @param {string|undefined} name
 * @returns {string|undefined}
 */
function normalizeClass(name) {
  if (name === undefined || name.length === 0) return undefined
  const tail = name.includes('::') ? name.slice(name.lastIndexOf('::') + 2) : name
  return tail.replace(/^[UAF]/, '').toLowerCase()
}

/**
 * @param {string} root
 * @param {number} depth
 * @returns {string[]}
 */
function walkHeaders(root, depth) {
  /** @type {string[]} */
  const out = []
  if (depth > 14) return out
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.name === 'Intermediate' || entry.name === 'Binaries' || entry.name === 'Saved') continue
    const full = join(root, entry.name)
    if (entry.isDirectory()) {
      out.push(...walkHeaders(full, depth + 1))
      continue
    }
    if (entry.name.endsWith('.h') && !entry.name.endsWith('.generated.h')) out.push(full)
  }
  return out
}

/**
 * Prior-art units for function definitions, taken from the C++ index.
 *
 * The declaration-only index misses the most valuable precedent: how another class actually
 * implemented something. Function bodies are summarised by the names they call and the
 * types they mention, which is enough to match "a component that ticks and draws debug"
 * without indexing prose.
 *
 * @param {import('./cpp-index.js').ProjectIndex} cppIndex
 * @param {number} [limit]
 * @returns {SourceUnit[]}
 */
export function functionUnits(cppIndex, limit = 6000) {
  /** @type {SourceUnit[]} */
  const out = []
  for (const fn of cppIndex.functions) {
    if (!fn.isDefinition) continue
    if (out.length >= limit) break
    out.push({
      file: fn.file,
      module: '',
      kind: 'function',
      name: fn.owner === undefined ? fn.name : `${fn.owner}::${fn.name}`,
      specifiers: fn.isReflected ? ['UFUNCTION'] : [],
      // Slate constructors and slot setters are the vocabulary a layout is described in, so they
      // belong in the searchable text: "a scroll panel with a vbox" matches these, not the type.
      memberNames: [fn.name, ...fn.calls, ...(fn.slate?.widgets ?? []), ...(fn.slate?.slots ?? [])],
      memberTypes: [fn.signature],
      includes: [],
      lineCount: fn.endLine === undefined ? 1 : fn.endLine - fn.line + 1,
    })
  }
  return out
}

/**
 * Score function definitions against a query, reusing the type scorer's signals.
 *
 * @param {import('./cpp-index.js').ProjectIndex} cppIndex
 * @param {{ query?: string, member?: string, limit?: number }} options
 * @returns {{ unit: SourceUnit, score: number, reasons: string[] }[]}
 */
export function searchFunctions(cppIndex, options) {
  const units = functionUnits(cppIndex)
  if (units.length === 0) return []

  const terms = tokenize(options.query ?? '')
  const member = options.member?.toLowerCase()
  /** @type {{ unit: SourceUnit, score: number, reasons: string[] }[]} */
  const scored = []

  for (const unit of units) {
    /** @type {string[]} */
    const reasons = []
    let score = 0

    if (member !== undefined) {
      const hit = unit.memberNames.some((name) => name.toLowerCase() === member)
      if (!hit) continue
      score += 40
      reasons.push(`defines ${member}`)
    }

    if (terms.length > 0) {
      const haystack = [unit.name, ...unit.memberNames, ...unit.memberTypes].join(' ').toLowerCase()
      let matched = 0
      for (const term of terms) {
        if (haystack.includes(term)) {
          matched += 1
          score += 10
        }
      }
      if (matched === 0) continue
      // A definition matching every term is the kind of precedent worth reading.
      if (matched === terms.length) {
        score += 20
        reasons.push(`matches every term (${terms.join(' ')})`)
      } else {
        reasons.push(`matches ${matched}/${terms.length} terms`)
      }
      // A shorter implementation is a better example to copy.
      if (unit.lineCount > 0 && unit.lineCount < 60) score += 5
    }

    if (score === 0) continue
    scored.push({ unit, score, reasons })
  }

  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, options.limit ?? 10)
}

/**
 * Prior art for a Slate layout: existing widgets in this project that build something similar.
 *
 * The reference project's own widgets are a better style guide than any external convention,
 * because they are the ones a reviewer here already accepted.
 *
 * @param {import('./cpp-index.js').ProjectIndex} cppIndex
 * @param {{ query?: string, limit?: number }} options
 * @returns {{ unit: SourceUnit, score: number, reasons: string[], slate: { widgets: string[], slots: string[] } }[]}
 */
export function searchSlatePriorArt(cppIndex, options) {
  const terms = tokenize(options.query ?? '')
  const limit = options.limit ?? 10

  /** @type {{ unit: SourceUnit, score: number, reasons: string[], slate: { widgets: string[], slots: string[] } }[]} */
  const scored = []

  for (const fn of cppIndex.functions) {
    // Only implementations that actually build Slate.
    if (fn.slate === undefined) continue
    if (!fn.isDefinition) continue
    const owner = fn.owner ?? ''

    /** @type {string[]} */
    const reasons = []
    let score = 0

    // A Construct implementation is where a widget's layout lives.
    if (fn.name === 'Construct') {
      score += 25
      reasons.push('Construct implementation')
    }
    // A widget class, not a helper function.
    if (/^S[A-Z]/.test(owner)) {
      score += 20
      reasons.push(`${owner} is a Slate widget`)
    }

    if (terms.length > 0) {
      // Match against the widget's own name and the Slate vocabulary it uses.
      const haystack = [owner, fn.name, ...fn.slate.widgets, ...fn.slate.slots].join(' ').toLowerCase()
      let matched = 0
      for (const term of terms) {
        if (haystack.includes(term)) {
          matched += 1
          score += 12
        }
      }
      if (matched === 0) continue
      if (matched === terms.length) {
        score += 15
        reasons.push(`matches every term (${terms.join(' ')})`)
      } else {
        reasons.push(`matches ${matched}/${terms.length} terms`)
      }
    } else if (score === 0) {
      continue
    }

    scored.push({
      unit: {
        file: fn.file,
        module: '',
        kind: 'slate',
        name: owner.length > 0 ? `${owner}::${fn.name}` : fn.name,
        specifiers: ['Slate'],
        memberNames: [...fn.slate.widgets, ...fn.slate.slots],
        memberTypes: [],
        includes: [],
        lineCount: fn.endLine === undefined ? 1 : fn.endLine - fn.line + 1,
      },
      score,
      reasons: [...reasons, `uses ${fn.slate.widgets.join(', ') || 'no SNew'}`],
      slate: fn.slate,
    })
  }

  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, limit)
}
