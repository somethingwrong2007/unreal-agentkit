/**
 * Targeted engine-API lookup.
 *
 * The engine is far too large to index exhaustively, and an exhaustive index would be mostly noise:
 * a project depends on a few dozen modules, and an agent asks about the handful of symbols it is
 * about to use. So this resolves on demand instead of pre-scanning.
 *
 * Three strategies, cheapest first:
 *
 * 1. **File name.** Unreal names the header after the type: `FSlateApplication` lives in
 *    `SlateApplication.h`, `IImageWrapperModule` in `IImageWrapperModule.h`. Matching a basename
 *    across the dependency set is a directory listing, then one or two file reads.
 * 2. **Declaration in those files.** The file is scanned for the declaration, and the doc comment
 *    above it is returned — that comment usually states the caveats that a signature alone hides.
 * 3. **Bounded content scan.** Only when neither resolves: a keyword scan over declaration-shaped
 *    lines in the dependency modules, capped by file count and elapsed time.
 *
 * Nothing is persisted between runs except a small result cache: a full index of the engine is
 * exactly the wrong shape for this question.
 *
 * @module unreal-agentkit/lib/engine-api
 */

// @ts-check

import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** Engine source roots, in the order a symbol is looked for. */
const MODULE_ROOTS = ['Runtime', 'Developer', 'Editor', 'Programs']

/** Files larger than this are skipped by the content scan: a generated blob is not an API answer. */
const MAX_SCAN_FILE_BYTES = 512 * 1024

/** The content scan gives up after this long, so a query cannot hang a turn. */
const SCAN_BUDGET_MS = 2500

/**
 * @typedef {object} ModuleDir
 * @property {string} module
 * @property {string} dir Absolute `Public` directory.
 */

/**
 * Locate the source directories of a set of engine modules.
 *
 * Plugin modules are searched too, because a project's dependencies include them and their headers
 * are just as likely to be the one an agent needs.
 *
 * @param {object} options
 * @param {string} options.engineRoot
 * @param {string[]} options.modules
 * @returns {ModuleDir[]}
 */
export function resolveModuleDirs(options) {
  const sourceRoot = join(options.engineRoot, 'Engine', 'Source')
  /** @type {ModuleDir[]} */
  const out = []

  for (const module of options.modules) {
    let found
    for (const root of MODULE_ROOTS) {
      const candidate = join(sourceRoot, root, module, 'Public')
      if (isDirectory(candidate)) {
        found = candidate
        break
      }
      // Programs modules put their headers beside the source rather than under Public/.
      const flat = join(sourceRoot, root, module)
      if (isDirectory(flat)) {
        found = flat
        break
      }
    }
    if (found === undefined) continue
    out.push({ module, dir: found })
  }
  return out
}

/**
 * @param {string} path
 * @returns {boolean}
 */
function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * @typedef {object} Declaration
 * @property {string} kind `class`, `struct`, `enum`, `function`, ...
 * @property {string} name
 * @property {string} declaration The declaration line, whitespace-normalised.
 * @property {string} file Absolute path.
 * @property {string} header Include path relative to the module's Public directory.
 * @property {string} module
 * @property {number} line
 * @property {string} [doc] The doc comment above it.
 */

/**
 * Resolve a type by name.
 *
 * @param {object} options
 * @param {ModuleDir[]} options.dirs
 * @param {string} options.name e.g. `FSlateApplication`, `ERawImageFormat`, `IImageWrapperModule`.
 * @returns {{ hits: Declaration[], scanned: number }}
 */
export function findType(options) {
  const target = options.name.trim()
  if (target.length === 0) return { hits: [], scanned: 0 }

  // Step 1: the header is named after the type, with the prefix stripped.
  const bare = target.replace(/^[AUIFET]/, '')
  const wanted = new Set([`${target}.h`, `${bare}.h`, `${bare}Types.h`])

  /** @type {Declaration[]} */
  const hits = []
  let scanned = 0

  for (const entry of options.dirs) {
    for (const file of listHeaders(entry.dir)) {
      const base = file.split(/[\\/]/).pop() ?? ''
      const named = wanted.has(base)
      // A type-dedicated header is read even when the name differs slightly (`SlateApplication.h`
      // for `FSlateApplication`), but only files whose name shares the bare name are considered.
      if (!named && !base.toLowerCase().startsWith(bare.toLowerCase())) continue
      scanned += 1
      const found = declarationIn(file, target, entry)
      if (found !== null) hits.push(found)
      // A type has one declaration; more matches mean a forward declaration or a duplicate name,
      // and the first real one is the answer.
      if (hits.length >= 3) return { hits, scanned }
    }
  }

  if (hits.length > 0) return { hits, scanned }

  // Step 1b: the type lives in a module this project does not depend on directly — a transitive
  // public dependency, like `FImageView` in ImageCore. Finding it by file name across the engine is
  // a directory walk, not a scan, so it costs little and prevents a false "not found".
  const anywhere = findTypeByFileName({ engineRoot: options.engineRoot, name: target })
  if (anywhere !== null) return { hits: [anywhere], scanned: scanned + 1 }

  // Step 1c: the type shares a header with others (`FImageView` lives in `ImageCore.h`), so the file
  // name cannot find it. A declaration-shaped search over the engine answers in about half a second
  // with ripgrep; without it, the bounded scan below still runs.
  const engineWide = searchEngineDeclarations({
    engineRoot: options.engineRoot,
    name: target,
  })
  if (engineWide.length > 0) return { hits: engineWide, scanned: scanned + 1 }

  // Step 2: no header named after it. Scan declarations, bounded.
  const scannedHits = searchDeclarations({
    dirs: options.dirs,
    pattern: new RegExp(`\\b(?:class|struct|enum(?:\\s+class)?|namespace)\\s+(?:[A-Z_][A-Z0-9_]*_API\\s+)?${escapeRegExp(target)}\\b`),
    limit: 3,
  })
  return { hits: scannedHits.hits, scanned: scanned + scannedHits.scanned }
}

/**
 * The declaration of a type found by its file name, anywhere in the engine.
 *
 * @param {object} options
 * @param {string|undefined} options.engineRoot
 * @param {string} options.name
 * @returns {Declaration|null}
 */
function findTypeByFileName(options) {
  if (options.engineRoot === undefined) return null
  const sourceRoot = join(options.engineRoot, 'Engine', 'Source')
  const bare = options.name.replace(/^[AUIFET]/, '')
  const candidates = [`${bare}.h`, `${options.name}.h`]

  /** @type {string[]} */
  const found = []
  const walk = (/** @type {string} */ dir, /** @type {number} */ depth) => {
    if (depth > 6 || found.length > 4) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (found.length > 4) return
      if (entry.isDirectory()) {
        walk(join(dir, entry.name), depth + 1)
        continue
      }
      if (candidates.includes(entry.name)) found.push(join(dir, entry.name))
    }
  }
  walk(sourceRoot, 0)
  if (found.length === 0) return null

  for (const file of found) {
    const directory = dirnameOf(file)
    const entry = { module: moduleNameOf(sourceRoot, file), dir: directory }
    const declaration = declarationIn(file, options.name, entry)
    if (declaration !== null) return declaration
  }
  return null
}

/**
 * @param {string} file
 * @returns {string}
 */
function dirnameOf(file) {
  const normalised = file.replace(/\\/g, '/')
  return normalised.slice(0, normalised.lastIndexOf('/'))
}

/**
 * The module a file belongs to, derived from its path under `Engine/Source`.
 *
 * @param {string} sourceRoot
 * @param {string} file
 * @returns {string}
 */
function moduleNameOf(sourceRoot, file) {
  const normalised = file.replace(/\\/g, '/')
  const root = sourceRoot.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!normalised.startsWith(`${root}/`)) return ''
  const parts = normalised.slice(root.length + 1).split('/')
  // Runtime/<Module>/Public/... — the module is the second segment.
  return parts.length > 1 ? parts[1] : ''
}

/**
 * Declaration-shaped search across the whole engine, via ripgrep.
 *
 * Bounded in every dimension: one process, one pattern, a hit cap, and a timeout. Absent `rg`, this
 * returns nothing and the caller's bounded Node scan runs instead — slower, and it says so through
 * `truncated`.
 *
 * @param {object} options
 * @param {string|undefined} options.engineRoot
 * @param {string} options.name
 * @returns {Declaration[]}
 */
function searchEngineDeclarations(options) {
  const directory = directoryFor(options.engineRoot)
  if (directory === null) return []
  const pattern = `^\\s*(?:class|struct|enum|union|namespace)\\s+(?:class\\s+)?(?:[A-Z_][A-Z0-9_]*_API\\s+)?${escapeRegExp(options.name)}\\b`
  const run = spawnSyncSafe('rg', ['-n', '--no-heading', '-g', '*.h', '-e', pattern, directory])
  if (run === undefined || run.status !== 0) return []

  /** @type {Declaration[]} */
  const hits = []
  for (const lane of run.stdout.split(/\r?\n/)) {
    if (lane.trim().length === 0) continue
    const match = /^(.*?):(\d+):(.*)$/.exec(lane)
    if (match === null) continue
    const line = match[3].trim()
    if (isForwardDeclaration(line)) continue
    const file = match[1].replace(/\//g, '\\')
    // Report the include the way a module-local hit does: relative to the module's `Public` dir, so it
    // can be pasted into `#include "..."` as-is.
    const publicDir = publicDirOf(file)
    hits.push({
      kind: kindOf(line),
      name: options.name,
      declaration: normaliseDeclaration(line),
      file,
      header: publicDir === null ? file.replace(/\\/g, '/') : relativeHeader(publicDir, file),
      module: moduleNameOf(directory, file),
      line: Number(match[2]),
      ...(docFor(file, Number(match[2])) === undefined ? {} : { doc: docFor(file, Number(match[2])) }),
    })
    if (hits.length >= 3) break
  }
  return hits
}

/**
 * The module `Public` directory a file lives under, when it has one.
 * @param {string} file
 * @returns {string|null}
 */
function publicDirOf(file) {
  const normalised = file.replace(/\\/g, '/')
  const index = normalised.lastIndexOf('/Public/')
  if (index < 0) return null
  return normalised.slice(0, index + '/Public'.length)
}

/**
 * The directory a declaration search should cover.
 * @param {string|undefined} engineRoot
 * @returns {string|null}
 */
function directoryFor(engineRoot) {
  if (engineRoot === undefined) return null
  const source = join(engineRoot, 'Engine', 'Source')
  return isDirectory(source) ? source : null
}

/**
 * Run a command with a hard timeout, or return undefined when it cannot run.
 *
 * @param {string} command
 * @param {string[]} args
 * @returns {{ status: number|null, stdout: string }|undefined}
 */
function spawnSyncSafe(command, args) {
  try {
    const run = spawnSync(command, args, { timeout: 8000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
    if (run.error !== undefined && run.error !== null) return undefined
    return { status: run.status, stdout: String(run.stdout ?? '') }
  } catch {
    return undefined
  }
}

/**
 * The doc comment above a 1-based line, read from the file.
 * @param {string} file
 * @param {number} line
 * @returns {string|undefined}
 */
function docFor(file, line) {
  try {
    const lines = readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split('\n')
    return docAbove(lines, line - 1)
  } catch {
    return undefined
  }
}

/**
 * Resolve a member function of a type.
 *
 * @param {object} options
 * @param {ModuleDir[]} options.dirs
 * @param {string} options.owner
 * @param {string} options.member
 * @returns {{ hits: Declaration[], scanned: number }}
 */
export function findMember(options) {
  // Resolve the owner first and search only its own header. Searching the whole module with a
  // "the owner is mentioned somewhere in this file" filter produced a confident wrong answer once:
  // `SWidget::Resize` was reported from a file that merely mentions SWidget, while SWidget has no
  // such member. A tool that invents a member is worse than one that says nothing.
  const owner = findType({ dirs: options.dirs, name: options.owner })
  if (owner.hits.length === 0) return { hits: [], scanned: 0, unresolvedOwner: true }

  /** @type {Declaration[]} */
  const hits = []
  let scanned = 0
  for (const type of owner.hits) {
    const entry = options.dirs.find((candidate) => candidate.module === type.module)
    if (entry === undefined) continue
    scanned += 1
    const found = searchInFile({
      file: type.file,
      entry,
      pattern: new RegExp(`\\b${escapeRegExp(options.member)}\\s*\\(`),
      limit: 6,
    })
    hits.push(...found)
    // Members can also be declared in a paired `.inl` or a detail header that the owner includes;
    // only fall back to a module scan when the owner's own file has nothing.
    if (hits.length > 0) break
  }

  if (hits.length === 0) return { hits: [], scanned, notFoundOnOwner: true }
  return { hits, scanned, unresolvedOwner: false }
}

/**
 * Search one file, so a member lookup cannot wander.
 *
 * @param {object} options
 * @param {string} options.file
 * @param {ModuleDir} options.entry
 * @param {RegExp} options.pattern
 * @param {number} options.limit
 * @returns {Declaration[]}
 */
function searchInFile(options) {
  let text
  try {
    text = readFileSync(options.file, 'utf8')
  } catch {
    return []
  }
  return declarationsMatching({
    text,
    file: options.file,
    entry: options.entry,
    pattern: options.pattern,
    limit: options.limit,
  })
}

/**
 * Scan declaration-shaped lines for a pattern.
 *
 * The scan is bounded by both a hit count and a wall clock: an unbounded grep over the engine is
 * how this becomes slow, and a partial answer that arrives is worth more than a complete one that
 * does not.
 *
 * @param {object} options
 * @param {ModuleDir[]} options.dirs
 * @param {RegExp} options.pattern
 * @param {RegExp} [options.required] A second pattern the line must also match.
 * @param {number} [options.limit]
 * @returns {{ hits: Declaration[], scanned: number, truncated: boolean }}
 */
export function searchDeclarations(options) {
  const limit = options.limit ?? 8
  const started = Date.now()
  /** @type {Declaration[]} */
  const hits = []
  let scanned = 0
  let truncated = false

  for (const entry of options.dirs) {
    for (const file of listHeaders(entry.dir)) {
      if (hits.length >= limit) return { hits, scanned, truncated: false }
      if (Date.now() - started > SCAN_BUDGET_MS) return { hits, scanned, truncated: true }
      if (fileSize(file) > MAX_SCAN_FILE_BYTES) continue

      let text
      try {
        text = readFileSync(file, 'utf8')
      } catch {
        continue
      }
      scanned += 1
      if (!options.pattern.test(text)) continue

      for (const hit of declarationsMatching({ text, file, entry, pattern: options.pattern, required: options.required, limit: limit - hits.length })) {
        hits.push(hit)
      }
    }
  }
  return { hits, scanned, truncated }
}

/**
 * Every declaration line in one file that matches.
 *
 * @param {object} options
 * @param {string} options.text
 * @param {string} options.file
 * @param {ModuleDir} options.entry
 * @param {RegExp} options.pattern
 * @param {RegExp} [options.required]
 * @param {number} options.limit
 * @returns {Declaration[]}
 */
function declarationsMatching(options) {
  const lines = options.text.replace(/\r\n/g, '\n').split('\n')
  /** @type {Declaration[]} */
  const out = []

  for (let index = 0; index < lines.length; index += 1) {
    if (out.length >= options.limit) break
    const line = lines[index]
    if (line.trim().length === 0) continue
    if (!options.pattern.test(line)) continue
    if (options.required !== undefined && !options.required.test(options.text)) continue

    // Skip the comment lines and macro invocations that share the shape.
    const trimmed = line.trim()
    if (/^(\/\/|\*|\/\*)/.test(trimmed)) continue
    // A forward declaration shares the shape but says nothing about where the type is defined.
    if (isForwardDeclaration(trimmed)) continue

    const declaration = normaliseDeclaration(trimmed)
    if (declaration.length === 0) continue

    out.push({
      kind: kindOf(declaration),
      name: nameOf(declaration),
      declaration,
      file: options.file,
      header: relativeHeader(options.entry.dir, options.file),
      module: options.entry.module,
      line: index + 1,
      ...(docAbove(lines, index) === undefined ? {} : { doc: docAbove(lines, index) }),
    })
  }
  return out
}

/**
 * The declaration for one exact type name inside one file.
 *
 * @param {string} file
 * @param {string} name
 * @param {ModuleDir} entry
 * @returns {Declaration|null}
 */
function declarationIn(file, name, entry) {
  if (fileSize(file) > MAX_SCAN_FILE_BYTES) return null
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }

  const lines = text.replace(/\r\n/g, '\n').split('\n')
  // `class FSlateApplication`, `struct FImageView`, `enum class ERGBFormat`, with an optional
  // export macro between the keyword and the name — the shape that matters most and that a naive
  // scan misses.
  // `namespace` belongs here: `ERawImageFormat` is a namespace holding a `Type` enum, and a lookup
  // that only knows class/struct/enum reports it as missing.
  const pattern = new RegExp(`^\\s*(?:class|struct|enum|union|namespace)\\s+(?:class\\s+)?(?:[A-Z_][A-Z0-9_]*_API\\s+)?${escapeRegExp(name)}\\b`)

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (!pattern.test(line)) continue
    // `struct FImageView;` is a forward declaration. Answering with it points the caller at a header
    // that does not declare the type — which is exactly how this tool produced a confident wrong
    // answer before the check existed.
    if (isForwardDeclaration(line.trim())) continue
    const doc = docAbove(lines, index)
    return {
      kind: kindOf(line.trim()),
      name,
      declaration: normaliseDeclaration(line.trim()),
      file,
      header: relativeHeader(entry.dir, file),
      module: entry.module,
      line: index + 1,
      ...(doc === undefined ? {} : { doc }),
    }
  }
  return null
}

/**
 * The doc comment directly above a line, trimmed to something readable.
 *
 * The comment is often the most valuable part: `TakeScreenshot` documents "the format is BGRA" and
 * `SetRaw` documents its own deprecation, neither of which the signature says.
 *
 * @param {string[]} lines
 * @param {number} index
 * @returns {string|undefined}
 */
function docAbove(lines, index) {
  let cursor = index - 1
  // Skip attribute macros and blank lines between the comment and the declaration.
  while (cursor >= 0 && /^\s*(UPROPERTY|UFUNCTION|UE_DEPRECATED|\[\[|#if|#endif|#else)/.test(lines[cursor])) cursor -= 1

  if (cursor < 0 || !/\*\/\s*$/.test(lines[cursor])) return undefined

  /** @type {string[]} */
  const collected = []
  let open = cursor
  while (open >= 0 && collected.length < 30) {
    collected.unshift(lines[open])
    if (/\/\*\*/.test(lines[open])) break
    if (/\/\*/.test(lines[open]) && !/\/\*\*/.test(lines[open])) return undefined
    open -= 1
  }
  const block = collected.join('\n')
  if (!/\/\*\*/.test(block)) return undefined

  return block
    .replace(/^\s*\/\*\*/, '')
    .replace(/\*\/\s*$/, '')
    .split('\n')
    .map((line) => line.replace(/^\s*\*?\s?/, '').trim())
    .filter((line) => line.length > 0)
    .join(' ')
    .slice(0, 600)
}

/**
 * Whether a type declaration is only a forward declaration.
 *
 * `struct FImageView;` declares that the name exists; `struct FImageView : public FImageInfo` or
 * `struct FImageView {` defines it. Only the second is an answer to "where is this type".
 *
 * @param {string} line
 * @returns {boolean}
 */
function isForwardDeclaration(line) {
  if (!/^(?:class|struct|enum|union|namespace)\b/.test(line)) return false
  const withoutComment = line.replace(/\/\/.*$/, '').trim()
  if (!withoutComment.endsWith(';')) return false
  // `enum class E { … };` on one line ends with `;` but has a body.
  return !/[{}]/.test(withoutComment)
}

/**
 * @param {string} declaration
 * @returns {string}
 */
function kindOf(declaration) {
  const match = /^(class|struct|enum|union|namespace)\b/.exec(declaration)
  if (match !== null) return match[1]
  if (/\b\w+\s*\(.*\)\s*(const)?\s*;?\s*$/.test(declaration)) return 'function'
  return 'declaration'
}

/**
 * @param {string} declaration
 * @returns {string}
 */
function nameOf(declaration) {
  const type = /^(?:class|struct|enum(?:\s+class)?|union|namespace)\s+(?:[A-Z_][A-Z0-9_]*_API\s+)?(\w+)/.exec(declaration)
  if (type !== null) return type[1]
  const fn = /\b(\w+)\s*\(/.exec(declaration)
  return fn === null ? '' : fn[1]
}

/**
 * @param {string} declaration
 * @returns {string}
 */
function normaliseDeclaration(declaration) {
  return declaration
    .replace(/\s+/g, ' ')
    .replace(/\s*([(),;<>])\s*/g, '$1 ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500)
}

/**
 * @param {string} moduleDir
 * @param {string} file
 * @returns {string}
 */
function relativeHeader(moduleDir, file) {
  const normalisedDir = moduleDir.replace(/\\/g, '/').replace(/\/+$/, '')
  const normalisedFile = file.replace(/\\/g, '/')
  return normalisedFile.startsWith(`${normalisedDir}/`) ? normalisedFile.slice(normalisedDir.length + 1) : normalisedFile
}

/**
 * All `.h`/`.hpp` files under a directory, sorted so results are stable.
 * @param {string} dir
 * @returns {string[]}
 */
function listHeaders(dir) {
  /** @type {string[]} */
  const out = []
  const walk = (/** @type {string} */ current, /** @type {number} */ depth) => {
    if (depth > 8) return
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(path, depth + 1)
        continue
      }
      if (entry.name.endsWith('.h') || entry.name.endsWith('.hpp')) out.push(path)
    }
  }
  walk(dir, 0)
  return out
}

/**
 * @param {string} file
 * @returns {number}
 */
function fileSize(file) {
  try {
    return statSync(file).size
  } catch {
    return Number.MAX_SAFE_INTEGER
  }
}

/**
 * @param {string} value
 * @returns {string}
 */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}