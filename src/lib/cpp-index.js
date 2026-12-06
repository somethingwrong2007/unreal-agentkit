/**
 * Syntax-level C++ index for an Unreal project.
 *
 * grep alone is a poor fit for Unreal headers: `GENERATED_BODY()`, `UFUNCTION`, and the
 * `MyModule_API` macro make textual hits mostly noise, so an agent that searches by text
 * has to read several files to confirm one call site. This module builds a structural
 * index once and answers definition / reference / caller / hierarchy questions from it.
 *
 * ## What this is, and what it is not
 *
 * It is a **lexical** index: a mask pass blanks comments and string bodies while keeping
 * every byte offset intact, then declaration and call shapes are matched over the masked
 * text. Braces are tracked, so a match inside a body is a real call rather than a mention.
 *
 * It is **not** a compiler front end. Concretely, and deliberately:
 * - Macro-generated members are invisible. `GENERATED_BODY()` produces no members here,
 *   and a `DECLARE_DELEGATE` line produces no callable type.
 * - Templates are matched textually; a call through an alias or `auto` is attributed to
 *   the spelling at the call site.
 * - Overloads with the same name are one entry per spelling, not resolved by argument.
 *
 * Those limits are reported with every answer (`limitations`) rather than left for the
 * caller to discover. For "where is it / who calls it / what breaks if I change it",
 * the approximation is right far more often than grep, and it costs no build.
 *
 * @module unreal-agentkit/lib/cpp-index
 */

// @ts-check

import { existsSync, readdirSync, statSync } from 'node:fs'
import { readTextFile } from './encoding.js'
import { join, relative } from 'node:path'

/** Directories never indexed. */
const SKIP_DIRS = new Set(['Intermediate', 'Binaries', 'Saved', 'DerivedDataCache', '.git', '.vs'])

/**
 * @typedef {object} IndexedFile
 * @property {string} path Project-relative, forward slashes.
 * @property {string} absolute
 * @property {'header'|'source'|'build'} kind
 * @property {number} lines
 * @property {number} sizeBytes
 * @property {string} module
 */

/**
 * @typedef {object} IndexedType
 * @property {string} name
 * @property {'class'|'struct'} kind
 * @property {string[]} bases
 * @property {string} file
 * @property {number} line
 * @property {string} module
 * @property {string[]} specifiers
 */

/**
 * @typedef {object} IndexedFunction
 * @property {string} name
 * @property {string} [owner] Class this belongs to, when qualified.
 * @property {string} signature Return type plus parameters, whitespace-normalised.
 * @property {string} file
 * @property {number} line
 * @property {boolean} isDefinition Whether a body was found.
 * @property {string[]} calls Names called directly in the body.
 * @property {{ widgets: string[], slots: string[] }} [slate] Slate constructors and slot setters
 *   used in the body, when there are any. This is what makes prior art searchable: "which widget
 *   in this project builds a scrollable settings panel" is answered by these names.
 * @property {boolean} isReflected Whether a UFUNCTION macro precedes it.
 * @property {number} [endLine]
 */

/**
 * @typedef {object} ProjectIndex
 * @property {IndexedFile[]} files
 * @property {IndexedType[]} types
 * @property {IndexedFunction[]} functions
 * @property {Record<string, string[]>} includes Map of file -> included header names.
 * @property {Record<string, { public: string[], private: string[] }>} moduleDeps
 * @property {Record<string, string[]>} logCategories
 * @property {{ files: number, types: number, functions: number, callEdges: number }} counts
 */

/**
 * Blank comments and string bodies while preserving byte offsets and newlines.
 *
 * A same-length mask is what makes the rest of the module simple: an offset found in the
 * masked text is the same offset in the original, so signatures can be sliced from the
 * real source without a second parse.
 *
 * @param {string} text
 * @returns {string}
 */
export function maskSource(text) {
  const out = text.split('')
  /** @type {'code'|'line'|'block'|'string'|'char'} */
  let state = 'code'
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]
    const next = text[i + 1]

    if (state === 'code') {
      if (c === '/' && next === '/') {
        state = 'line'
        out[i] = ' '
        out[i + 1] = ' '
        i += 1
        continue
      }
      if (c === '/' && next === '*') {
        state = 'block'
        out[i] = ' '
        out[i + 1] = ' '
        i += 1
        continue
      }
      if (c === '"') {
        state = 'string'
        continue
      }
      if (c === "'") {
        state = 'char'
        continue
      }
      continue
    }

    if (state === 'line') {
      if (c === '\n') {
        state = 'code'
        continue
      }
      out[i] = ' '
      continue
    }

    if (state === 'block') {
      if (c === '*' && next === '/') {
        out[i] = ' '
        out[i + 1] = ' '
        i += 1
        state = 'code'
        continue
      }
      // Keep newlines so line numbers survive the mask.
      if (c !== '\n') out[i] = ' '
      continue
    }

    // string / char: blank the content but keep the delimiters and newlines.
    if (c === '\\') {
      out[i] = ' '
      if (next !== undefined) {
        if (next !== '\n') out[i + 1] = ' '
        i += 1
      }
      continue
    }
    if ((state === 'string' && c === '"') || (state === 'char' && c === "'")) {
      state = 'code'
      continue
    }
    if (c !== '\n') out[i] = ' '
  }
  return out.join('')
}

/**
 * Build the index for a project.
 *
 * @param {object} options
 * @param {string} options.projectDir
 * @param {number} [options.maxFiles]
 * @returns {ProjectIndex}
 */
export function buildCppIndex(options) {
  const projectDir = options.projectDir
  const maxFiles = options.maxFiles ?? 6000

  const files = discoverFiles(projectDir).slice(0, maxFiles)
  /** @type {IndexedFile[]} */
  const indexed = []
  /** @type {IndexedType[]} */
  const types = []
  /** @type {IndexedFunction[]} */
  const functions = []
  // Plain objects, not Maps: the index is serialised into the cache as JSON, and a Map
  // round-trips to `{}` — which would make every cached query throw.
  /** @type {Record<string, string[]>} */
  const includes = {}
  /** @type {Record<string, { public: string[], private: string[] }>} */
  const moduleDeps = {}
  /** @type {Record<string, string[]>} */
  const logCategories = {}

  for (const file of files) {
    // Decode through the encoding layer: a GBK header read as UTF-8 yields replacement
    // characters, and every symbol in it would be indexed under the wrong name.
    let text
    try {
      text = readTextFile(file.absolute).text
    } catch {
      continue
    }
    const masked = maskSource(text)
    const lineStarts = computeLineStarts(text)

    indexed.push({
      path: file.relative,
      absolute: file.absolute,
      kind: file.kind,
      lines: lineStarts.length,
      sizeBytes: text.length,
      module: file.module,
    })

    if (file.kind === 'build') {
      const deps = parseBuildCs(text)
      if (deps !== null) moduleDeps[file.module] = deps
      continue
    }

    // Includes come from the original text: masking would erase the path string.
    includes[file.relative] = parseIncludes(text, masked)

    collectLogCategories(masked, file.relative, logCategories)

    for (const type of parseTypes(masked, text, file, lineStarts)) types.push(type)
    for (const fn of parseFunctions(masked, text, file, lineStarts)) functions.push(fn)
  }

  const callEdges = functions.reduce((sum, fn) => sum + fn.calls.length, 0)

  return {
    files: indexed,
    types,
    functions,
    includes,
    moduleDeps,
    logCategories,
    counts: { files: indexed.length, types: types.length, functions: functions.length, callEdges },
  }
}

/**
 * @param {string} projectDir
 * @returns {{ absolute: string, relative: string, kind: IndexedFile['kind'], module: string }[]}
 */
export function discoverFiles(projectDir) {
  /** @type {{ absolute: string, relative: string, kind: IndexedFile['kind'], module: string }[]} */
  const out = []
  for (const root of ['Source', 'Plugins']) {
    const absolute = join(projectDir, root)
    if (!existsSync(absolute)) continue
    walk(absolute, projectDir, out, 0)
  }
  return out
}

/**
 * @param {string} dir
 * @param {string} projectDir
 * @param {{ absolute: string, relative: string, kind: IndexedFile['kind'], module: string }[]} out
 * @param {number} depth
 */
function walk(dir, projectDir, out, depth) {
  if (depth > 16) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue
    const child = join(dir, entry.name)
    if (entry.isDirectory()) {
      walk(child, projectDir, out, depth + 1)
      continue
    }
    const relativePath = relative(projectDir, child).replace(/\\/g, '/')
    if (entry.name.endsWith('.generated.h')) continue
    if (entry.name.endsWith('.Build.cs')) {
      out.push({ absolute: child, relative: relativePath, kind: 'build', module: moduleOf(relativePath, entry.name) })
      continue
    }
    if (entry.name.endsWith('.h') || entry.name.endsWith('.hpp')) {
      out.push({ absolute: child, relative: relativePath, kind: 'header', module: moduleOf(relativePath, entry.name) })
      continue
    }
    if (entry.name.endsWith('.cpp') || entry.name.endsWith('.cc')) {
      out.push({ absolute: child, relative: relativePath, kind: 'source', module: moduleOf(relativePath, entry.name) })
    }
  }
}

/**
 * @param {string} relativePath
 * @param {string} name
 * @returns {string}
 */
function moduleOf(relativePath, name) {
  const parts = relativePath.split('/')
  const sourceIndex = parts.lastIndexOf('Source')
  if (sourceIndex >= 0 && sourceIndex + 1 < parts.length) return parts[sourceIndex + 1]
  if (name.endsWith('.Build.cs')) return name.replace(/\.Build\.cs$/, '')
  return parts.length > 1 ? parts[parts.length - 2] : ''
}

/**
 * @param {string} text
 * @param {string} masked
 * @returns {string[]}
 */
function parseIncludes(text, masked) {
  /** @type {string[]} */
  const out = []
  // Scan the original text line by line: an include's path is a string literal, which
  // the mask deliberately blanks.
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*#\s*include\s+"([^"]+)"/.exec(line)
    if (match !== null) out.push(match[1])
  }
  void masked
  return out
}

/**
 * @param {string} text
 * @returns {{ public: string[], private: string[] } | null}
 */
function parseBuildCs(text) {
  const publicMatch = /PublicDependencyModuleNames\s*\.\s*AddRange\s*\(\s*new\s+string\s*\[\s*\]\s*\{([^}]*)\}/.exec(text)
  const privateMatch = /PrivateDependencyModuleNames\s*\.\s*AddRange\s*\(\s*new\s+string\s*\[\s*\]\s*\{([^}]*)\}/.exec(text)
  if (publicMatch === null && privateMatch === null) return null
  return {
    public: namesIn(publicMatch?.[1] ?? ''),
    private: namesIn(privateMatch?.[1] ?? ''),
  }
}

/**
 * @param {string} block
 * @returns {string[]}
 */
function namesIn(block) {
  /** @type {string[]} */
  const out = []
  for (const match of block.matchAll(/"([^"]+)"/g)) out.push(match[1])
  return out
}

/**
 * @param {string} masked
 * @param {string} file
 * @param {Record<string, string[]>} target
 */
function collectLogCategories(masked, file, target) {
  /** @type {string[]} */
  const found = []
  for (const match of masked.matchAll(/DECLARE_LOG_CATEGORY_EXTERN\s*\(\s*(\w+)/g)) found.push(match[1])
  for (const match of masked.matchAll(/DEFINE_LOG_CATEGORY(?:_STATIC|_EXTERN)?\s*\(\s*(\w+)/g)) found.push(match[1])
  if (found.length > 0) target[file] = [...new Set(found)]
}

/**
 * @param {string} masked
 * @param {string} text
 * @param {{ absolute: string, relative: string, kind: IndexedFile['kind'], module: string }} file
 * @param {number[]} lineStarts
 * @returns {IndexedType[]}
 */
function parseTypes(masked, text, file, lineStarts) {
  if (file.kind !== 'header') return []
  /** @type {IndexedType[]} */
  const out = []

  const pattern = /\b(class|struct)\s+(?:[A-Z_][A-Z0-9_]*_API\s+)?(\w+)\s*(?::\s*([^{;]+?))?\s*\{/g
  for (let match = pattern.exec(masked); match !== null; match = pattern.exec(masked)) {
    const kind = /** @type {'class'|'struct'} */ (match[1])
    const name = match[2]
    // Skip forward declarations and anonymous types.
    const bases = (match[3] ?? '')
      .split(',')
      .map((entry) => entry.replace(/\b(public|protected|private|virtual)\b/g, '').trim())
      .map((entry) => entry.replace(/<.*$/, '').trim())
      .filter((entry) => entry.length > 0)

    out.push({
      name,
      kind,
      bases,
      file: file.relative,
      line: lineOf(lineStarts, match.index),
      module: file.module,
      specifiers: specifiersBefore(masked, match.index),
    })
  }
  void text
  return out
}

/**
 * The reflection macro that precedes a declaration, if any.
 * @param {string} masked
 * @param {number} index
 * @returns {string[]}
 */
function specifiersBefore(masked, index) {
  const window = masked.slice(Math.max(0, index - 600), index)
  const match = /\b(UCLASS|USTRUCT|UENUM|UINTERFACE)\s*\(([^)]*)\)\s*$/.exec(window.trimEnd())
  if (match === null) return []
  return [match[1], ...match[2].split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0)]
}

/**
 * Find function definitions and declarations, plus the calls inside each body.
 *
 * @param {string} masked
 * @param {string} text
 * @param {{ absolute: string, relative: string, kind: IndexedFile['kind'], module: string }} file
 * @param {number[]} lineStarts
 * @returns {IndexedFunction[]}
 */
function parseFunctions(masked, text, file, lineStarts) {
  /** @type {IndexedFunction[]} */
  const out = []
  const bracePairs = matchBraces(masked)

  // A definition: `Ret Class::Name(params) [const] { ... }` in a .cpp, or an inline
  // definition in a .h.
  const definition = /(?:^|[\s;{}])([A-Za-z_][\w:<>,*&\s]*?)?\b(?:(\w+)::)?(\w+)\s*\(([^;{}()]*)\)\s*(?:const\s*)?(?:override\s*)?(?:noexcept\s*)?\{/g
  for (let match = definition.exec(masked); match !== null; match = definition.exec(masked)) {
    const owner = match[2]
    const name = match[3]
    if (isControlKeyword(name)) continue
    const openBrace = match.index + match[0].length - 1
    const closeBrace = bracePairs.get(openBrace)
    if (closeBrace === undefined) continue

    const signature = signatureAt(text, match.index, match[0].length - 1)
    const body = masked.slice(openBrace, closeBrace + 1)

    const slate = extractSlate(body)
    out.push({
      name,
      ...(owner === undefined ? {} : { owner }),
      signature,
      file: file.relative,
      line: lineOf(lineStarts, match.index),
      isDefinition: true,
      calls: extractCalls(body, name),
      ...(slate.widgets.length === 0 && slate.slots.length === 0 ? {} : { slate }),
      isReflected: /UFUNCTION\s*\(/.test(lastLinesBefore(masked, match.index, 6)),
      endLine: lineOf(lineStarts, closeBrace),
    })
  }

  // A declaration in a header: `Ret Name(params);`
  if (file.kind === 'header') {
    const declaration = /(?:^|[\s;{}])([A-Za-z_][\w:<>,*&\s]*?)\b(?:(\w+)::)?(\w+)\s*\(([^;{}()]*)\)\s*(?:const\s*)?(?:override\s*)?;/g
    for (let match = declaration.exec(masked); match !== null; match = declaration.exec(masked)) {
      const name = match[3]
      if (isControlKeyword(name)) continue
      if (name === 'GENERATED_BODY' || name === 'UPROPERTY' || name === 'UFUNCTION') continue
      const owner = match[2] === undefined ? enclosingTypeAt(masked, match.index, bracePairs) : match[2]
      out.push({
        name,
        ...(owner === undefined ? {} : { owner }),
        signature: signatureAt(text, match.index, match[0].length),
        file: file.relative,
        line: lineOf(lineStarts, match.index),
        isDefinition: false,
        calls: [],
        isReflected: /UFUNCTION\s*\(/.test(lastLinesBefore(masked, match.index, 6)),
      })
    }
  }

  return out
}

/**
 * Extract the names called inside a body.
 *
 * Control-flow keywords and macro invocations are excluded: `if (` is not a call, and a
 * macro expansion is invisible here, so counting `check(` as a call would be noise.
 *
 * @param {string} body
 * @param {string} selfName
 * @returns {string[]}
 */
function extractCalls(body, selfName) {
  /** @type {Set<string>} */
  const found = new Set()
  for (const match of body.matchAll(/\b([A-Za-z_]\w*)\s*\(/g)) {
    const name = match[1]
    if (isControlKeyword(name) || name === selfName) continue
    if (isMacroLike(name)) continue
    found.add(name)
  }
  return [...found]
}

/**
 * Slate constructors and slot setters used inside a function body.
 *
 * Recorded so prior art can be searched by layout ("a scroll box with a vertical stack") instead
 * of by type, which is how a Slate widget is actually recognised.
 *
 * @param {string} body
 * @returns {{ widgets: string[], slots: string[] }}
 */
function extractSlate(body) {
  /** @type {Set<string>} */
  const widgets = new Set()
  /** @type {Set<string>} */
  const slots = new Set()
  // `SNew(T)` constructs T; `SAssignNew(Widget, T)` assigns T's instance to Widget, so the type is
  // the second argument — reading the first would record the member name as a widget.
  for (const match of body.matchAll(/\bSNew\s*\(\s*([A-Za-z_]\w*)/g)) widgets.add(match[1])
  for (const match of body.matchAll(/\bSAssignNew\s*\(\s*[A-Za-z_]\w*\s*,\s*([A-Za-z_]\w*)/g)) widgets.add(match[1])

  // Slot setters are only evidence of Slate when the body also constructs a widget: `.Value(` and
  // `.Padding(` appear in plenty of non-Slate code, and treating them as layout names would make
  // every settings struct look like a widget.
  if (widgets.size > 0) {
    for (const match of body.matchAll(/\.(?:FillWidth|FillHeight|AutoWidth|AutoHeight|HAlign|VAlign|Padding|MinSize|MaxSize)\s*\(/g)) {
      slots.add(match[0].slice(1, -1).trim())
    }
  }
  return { widgets: [...widgets].sort(), slots: [...slots].sort() }
}

/**
 * @param {string} name
 * @returns {boolean}
 */
function isControlKeyword(name) {
  return new Set([
    'if', 'for', 'while', 'switch', 'return', 'sizeof', 'catch', 'throw', 'new', 'delete',
    'else', 'do', 'case', 'default', 'const_cast', 'static_cast', 'dynamic_cast', 'reinterpret_cast',
    'decltype', 'alignof', 'noexcept', 'static_assert', 'defined', 'operator',
  ]).has(name)
}

/**
 * Macro-ish names are upper-snake-case. Unreal's own macros (`check`, `ensure`,
 * `TEXT`, `UE_LOG`) are also excluded by explicit list.
 * @param {string} name
 * @returns {boolean}
 */
function isMacroLike(name) {
  if (/^(?:UE_|DECLARE_|DEFINE_|IMPLEMENT_|GENERATED_|TEXT$|LOCTEXT$|NSLOCTEXT$)/.test(name)) return true
  if (/^(?:check|checkf|ensure|ensureMsgf|verify|verifyf|UE_LOG|UE_CLOG|TArray|TMap|TSet|TSharedPtr|TUniquePtr|Cast|CastChecked|MakeShared|NewObject|ClassDefaultObject)$/.test(name)) {
    return false
  }
  return /^[A-Z][A-Z0-9_]*$/.test(name) && name.length > 2
}

/**
 * @param {string} masked
 * @returns {Map<number, number>}
 */
function matchBraces(masked) {
  /** @type {Map<number, number>} */
  const pairs = new Map()
  /** @type {number[]} */
  const stack = []
  for (let i = 0; i < masked.length; i += 1) {
    const c = masked[i]
    if (c === '{') stack.push(i)
    else if (c === '}') {
      const open = stack.pop()
      if (open !== undefined) pairs.set(open, i)
    }
  }
  return pairs
}

/**
 * The class whose body contains an offset, for a declaration inside a class.
 * @param {string} masked
 * @param {number} index
 * @param {Map<number, number>} bracePairs
 * @returns {string|undefined}
 */
function enclosingTypeAt(masked, index, bracePairs) {
  /** @type {string|undefined} */
  let best
  let bestStart = -1
  const pattern = /\b(?:class|struct)\s+(?:[A-Z_][A-Z0-9_]*_API\s+)?(\w+)\s*(?::[^{;]+)?\s*\{/g
  for (let match = pattern.exec(masked); match !== null; match = pattern.exec(masked)) {
    const open = match.index + match[0].length - 1
    const close = bracePairs.get(open)
    if (close === undefined) continue
    if (index <= open || index >= close) continue
    if (open > bestStart) {
      bestStart = open
      best = match[1]
    }
  }
  return best
}

/**
 * Normalise a declaration into `ReturnType Name(params)`.
 * @param {string} text
 * @param {number} start
 * @param {number} length
 * @returns {string}
 */
function signatureAt(text, start, length) {
  return text.slice(start, start + length).replace(/\s+/g, ' ').trim().replace(/^[;{]/, '').trim()
}

/**
 * @param {string} masked
 * @param {number} index
 * @param {number} lineCount
 * @returns {string}
 */
function lastLinesBefore(masked, index, lineCount) {
  const before = masked.slice(Math.max(0, index - 400), index)
  return before.split('\n').slice(-lineCount).join('\n')
}

/**
 * @param {number[]} lineStarts
 * @param {number} index
 * @returns {number}
 */
function lineOf(lineStarts, index) {
  let low = 0
  let high = lineStarts.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (lineStarts[mid] <= index) low = mid
    else high = mid - 1
  }
  return low + 1
}

/**
 * @param {string} text
 * @returns {number[]}
 */
function computeLineStarts(text) {
  /** @type {number[]} */
  const starts = [0]
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') starts.push(i + 1)
  return starts
}

/**
 * Read a byte range of a file as lines, for a body excerpt.
 *
 * @param {string} absolute
 * @param {number} startLine 1-based, inclusive
 * @param {number} endLine 1-based, inclusive
 * @param {number} [maxLines]
 * @returns {{ text: string, truncated: boolean }}
 */
export function readLines(absolute, startLine, endLine, maxLines = 80) {
  let text
  try {
    text = readFileSync(absolute, 'utf8')
  } catch {
    return { text: '', truncated: false }
  }
  const lines = text.split(/\r?\n/)
  const end = Math.min(endLine, startLine + maxLines - 1)
  const slice = lines.slice(startLine - 1, end)
  return {
    text: slice.join('\n'),
    truncated: endLine > end,
  }
}

/**
 * @param {string} file
 * @returns {number}
 */
export function sizeOf(file) {
  try {
    return statSync(file).size
  } catch {
    return 0
  }
}

/**
 * What this index cannot see, stated once so every answer can include it.
 * @returns {string[]}
 */
export function limitations() {
  return [
    'Macro-generated members are invisible: GENERATED_BODY() produces no members here, and DECLARE_DELEGATE produces no callable type.',
    'Templates are matched textually; a call through an alias or auto is attributed to the spelling at the call site.',
    'Overloads sharing a name are one entry per spelling, not resolved by argument types.',
  ]
}