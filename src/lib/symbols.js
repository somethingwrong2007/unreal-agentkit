/**
 * Unreal C++ symbol extraction.
 *
 * The core problem this addresses: much of what you must know about a UE class is
 * not visible in its header. UnrealHeaderTool consumes `UCLASS`/`UPROPERTY`/
 * `UFUNCTION` before the compiler runs and synthesises members into
 * `*.generated.h`; the rest is assembled at runtime. An agent reading a header sees
 * the macro text but not the reflected surface, so it guesses specifiers and
 * includes — and guesses wrong.
 *
 * This module parses headers as text and reports the reflected surface an agent
 * actually needs: the class and its parent, every `UPROPERTY`/`UFUNCTION` with its
 * specifiers, the includes required to use it, and the module that owns it.
 *
 * It is deliberately a parser, not a compiler: it reads the declaration forms that
 * UE code uses and reports what it cannot resolve rather than inventing it.
 *
 * @module unreal-agentkit/lib/symbols
 */

// @ts-check

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, basename, relative } from 'node:path'

/** A `UCLASS`/`USTRUCT`/`UENUM`/`UINTERFACE` declaration. */
// `enum class EName : uint8` is the modern form; without handling the optional
// `class` after `enum`, the name would be captured as `class`.
const TYPE_DECL = /\b(UCLASS|USTRUCT|UENUM|UINTERFACE)\s*\(([\s\S]*?)\)\s*(?:\n\s*)?(class|struct|enum)\s+(?:class\s+)?(?:[A-Z_][A-Z0-9_]*_API\s+)?(\w+)\s*(?::\s*(?:public|protected|private)?\s*([\w:]+))?/g

/** `UPROPERTY(...)` or `UFUNCTION(...)` immediately followed by a declaration. */
const MEMBER_DECL = /\b(UPROPERTY|UFUNCTION)\s*\(([\s\S]*?)\)\s*([^;{}]*?);/g

/** `#include "..."`. */
const INCLUDE_DECL = /^\s*#include\s+"([^"]+)"/gm

/**
 * @typedef {object} ReflectedMember
 * @property {string} kind 'property' | 'function'
 * @property {string} name
 * @property {string} type Text of the declaration minus the name.
 * @property {string[]} specifiers
 * @property {number} line
 */

/**
 * @typedef {object} ReflectedType
 * @property {string} name
 * @property {'class'|'struct'|'enum'|'interface'} kind
 * @property {string} [parent]
 * @property {string[]} specifiers
 * @property {ReflectedMember[]} members
 * @property {string[]} includes
 * @property {string} file
 * @property {number} line
 */

/**
 * Split a specifier list on top-level commas, respecting nested parentheses and
 * quoted strings so `meta=(DisplayName="A, B")` stays one entry.
 *
 * @param {string} source
 * @returns {string[]}
 */
export function splitSpecifiers(source) {
  /** @type {string[]} */
  const out = []
  let depth = 0
  let inString = false
  let current = ''
  for (let i = 0; i < source.length; i += 1) {
    const c = source[i]
    if (inString) {
      current += c
      if (c === '\\') {
        current += source[i + 1] ?? ''
        i += 1
      } else if (c === '"') {
        inString = false
      }
      continue
    }
    if (c === '"') {
      inString = true
      current += c
      continue
    }
    if (c === '(') {
      depth += 1
      current += c
      continue
    }
    if (c === ')') {
      depth -= 1
      current += c
      continue
    }
    if (c === ',' && depth === 0) {
      const trimmed = current.trim()
      if (trimmed.length > 0) out.push(trimmed)
      current = ''
      continue
    }
    current += c
  }
  const tail = current.trim()
  if (tail.length > 0) out.push(tail)
  return out
}

/**
 * Parse one header file's reflected surface.
 *
 * @param {string} file
 * @param {string} [text] Pre-read content, to avoid re-reading a file already in memory.
 * @returns {ReflectedType[]}
 */
export function parseHeader(file, text) {
  const source = text ?? safeRead(file)
  if (source.length === 0) return []

  const includes = []
  INCLUDE_DECL.lastIndex = 0
  for (let m = INCLUDE_DECL.exec(source); m !== null; m = INCLUDE_DECL.exec(source)) {
    includes.push(m[1])
  }

  /** @type {ReflectedType[]} */
  const types = []
  TYPE_DECL.lastIndex = 0
  for (let m = TYPE_DECL.exec(source); m !== null; m = TYPE_DECL.exec(source)) {
    const macro = m[1]
    const specifiers = splitSpecifiers(m[2] ?? '')
    const keyword = m[3]
    const name = m[4]
    const parent = m[5]

    types.push({
      name,
      kind: macro === 'USTRUCT' ? 'struct'
        : macro === 'UENUM' ? 'enum'
          : macro === 'UINTERFACE' ? 'interface'
            : keyword === 'struct' ? 'struct'
              : 'class',
      ...(parent === undefined ? {} : { parent: parent.replace(/^(public|protected|private):?/, '').trim() }),
      specifiers,
      members: [],
      includes,
      file,
      line: lineOf(source, m.index),
    })
  }

  // Members are attributed to the nearest preceding type in the same file, which is
  // how UE headers are laid out (one type per block).
  MEMBER_DECL.lastIndex = 0
  for (let m = MEMBER_DECL.exec(source); m !== null; m = MEMBER_DECL.exec(source)) {
    const index = m.index
    const owner = lastTypeBefore(types, source, index)
    if (owner === undefined) continue

    const declaration = (m[3] ?? '').replace(/\s+/g, ' ').trim()
    const name = extractDeclaratorName(declaration)
    if (name === undefined) continue

    owner.members.push({
      kind: m[1] === 'UPROPERTY' ? 'property' : 'function',
      name,
      type: typeTextOf(declaration, name),
      specifiers: splitSpecifiers(m[2] ?? ''),
      line: lineOf(source, index),
    })
  }

  return types
}

/**
 * Find the type declaration that owns a member at `index`.
 * @param {ReflectedType[]} types
 * @param {string} source
 * @param {number} index
 * @returns {ReflectedType|undefined}
 */
function lastTypeBefore(types, source, index) {
  /** @type {ReflectedType|undefined} */
  let best
  let bestIndex = -1
  for (const type of types) {
    const typeIndex = indexOfTypeDeclaration(source, type)
    // Only declarations before the member can own it; among those, the closest wins.
    if (typeIndex < 0 || typeIndex > index) continue
    if (typeIndex > bestIndex) {
      best = type
      bestIndex = typeIndex
    }
  }
  return best
}

/**
 * @param {string} source
 * @param {ReflectedType} type
 * @returns {number}
 */
function indexOfTypeDeclaration(source, type) {
  const pattern = new RegExp(`\\b(?:class|struct|enum)\\s+(?:class\\s+)?(?:[A-Z_][A-Z0-9_]*_API\\s+)?${type.name}\\b`)
  const match = pattern.exec(source)
  return match === null ? -1 : match.index
}

/**
 * The declaration text with the declarator name and any initialiser removed, so a
 * caller gets `float` or `void Fire(int32)` rather than `float Damage = 10.0f`.
 *
 * @param {string} declaration
 * @param {string} name
 * @returns {string}
 */
export function typeTextOf(declaration, name) {
  const text = declaration.trim()

  // A function: report the full signature so the parameters are visible, since a
  // caller must know them to call or override it.
  const fnIndex = text.indexOf(`${name}(`)
  if (fnIndex >= 0) return text

  // A variable: everything before the name is the type; an initialiser follows it.
  const varIndex = text.lastIndexOf(name)
  if (varIndex >= 0) return text.slice(0, varIndex).trim()

  return text
}

/**
 * Recover the declared name from a declaration text.
 *
 * Handles the forms UE headers use: `float Health`, `TArray<AActor*> Items`,
 * `void Foo(int32 A)`, `AActor* GetOwner() const`, and function pointers, which are
 * reported by their pointer name.
 *
 * @param {string} declaration
 * @returns {string|undefined}
 */
export function extractDeclaratorName(declaration) {
  const text = declaration.trim()
  if (text.length === 0) return undefined

  // A function: the identifier immediately before the parameter list.
  const fn = /([A-Za-z_]\w*)\s*\([^)]*\)\s*(?:const\s*)?(?:override\s*)?(?:final\s*)?$/.exec(text)
  if (fn !== null) return fn[1]

  // A variable: the last identifier, ignoring array brackets and initialisers.
  const cleaned = text.replace(/\[[^\]]*\]/g, '').replace(/=.*$/, '').trim()
  const idents = [...cleaned.matchAll(/[A-Za-z_]\w*/g)].map((m) => m[0])
  if (idents.length === 0) return undefined
  return idents[idents.length - 1]
}

/**
 * Resolve where a type is declared, searching the project and then the engine.
 *
 * @param {object} options
 * @param {string} options.projectDir
 * @param {string} [options.engineRoot]
 * @param {string} options.name Type name, optionally qualified (`AMyActor`).
 * @param {number} [options.limit]
 * @returns {{ file: string, module: string, source: 'project'|'engine' }[]}
 */
export function findTypeDeclarations(options) {
  const bare = options.name
  // UE prefixes: U (object), A (actor), F (struct). A header is usually named after
  // the type without the prefix, so both spellings must be tried.
  const unprefixed = bare.replace(/^[UAF]/, '')
  const limit = options.limit ?? 8
  /** @type {{ file: string, module: string, source: 'project'|'engine' }[]} */
  const found = []

  const searchRoots = [
    { root: join(options.projectDir, 'Source'), source: /** @type {'project'} */ ('project') },
    { root: join(options.projectDir, 'Plugins'), source: /** @type {'project'} */ ('project') },
  ]
  if (options.engineRoot !== undefined) {
    searchRoots.push({ root: join(options.engineRoot, 'Engine', 'Source'), source: /** @type {'engine'} */ ('engine') })
  }

  for (const { root, source } of searchRoots) {
    if (!existsSync(root)) continue
    for (const file of walkHeaders(root, 0)) {
      if (found.length >= limit) return found
      const base = basename(file).replace(/\.h$/, '')
      // A cheap filename gate before reading: UE convention puts the type name in
      // the header name, with or without its U/A/F prefix.
      if (base !== bare && base !== unprefixed) continue
      const text = safeRead(file)
      if (!new RegExp(`\\b(?:class|struct|enum)\\s+(?:class\\s+)?(?:[A-Z_][A-Z0-9_]*_API\\s+)?${bare}\\b`).test(text)) continue
      found.push({ file, module: moduleNameOf(file), source })
    }
  }

  // Fallback: the declaration may live in a header named after something else, which
  // is common for a struct declared beside the component that owns it.
  if (found.length === 0) {
    const declPattern = new RegExp(`\\b(?:class|struct|enum)\\s+(?:class\\s+)?(?:[A-Z_][A-Z0-9_]*_API\\s+)?${bare}\\b`)
    for (const { root, source } of searchRoots) {
      if (!existsSync(root)) continue
      for (const file of walkHeaders(root, 0)) {
        if (found.length >= limit) return found
        const text = safeRead(file)
        if (!declPattern.test(text)) continue
        found.push({ file, module: moduleNameOf(file), source })
      }
    }
  }
  return found
}

/**
 * List every reflected type the project declares, for discovery.
 *
 * @param {object} options
 * @param {string} options.projectDir
 * @param {number} [options.limit]
 * @returns {{ name: string, kind: string, file: string, module: string, memberCount: number }[]}
 */
export function listProjectTypes(options) {
  const limit = options.limit ?? 500
  /** @type {{ name: string, kind: string, file: string, module: string, memberCount: number }[]} */
  const out = []
  for (const root of [join(options.projectDir, 'Source'), join(options.projectDir, 'Plugins')]) {
    if (!existsSync(root)) continue
    for (const file of walkHeaders(root, 0)) {
      if (out.length >= limit) return out
      const text = safeRead(file)
      // Only parse files that declare reflected types.
      if (!/UCLASS|USTRUCT|UENUM|UINTERFACE/.test(text)) continue
      for (const type of parseHeader(file, text)) {
        out.push({
          name: type.name,
          kind: type.kind,
          file,
          module: moduleNameOf(file),
          memberCount: type.members.length,
        })
      }
    }
  }
  return out
}

/**
 * Find the module that owns a header, from the `Module/Public|Private/...` layout.
 * @param {string} file
 * @returns {string}
 */
export function moduleNameOf(file) {
  const parts = file.replace(/\\/g, '/').split('/')
  const marker = parts.lastIndexOf('Source')
  if (marker >= 0 && marker + 1 < parts.length) return parts[marker + 1]
  const publicIndex = parts.lastIndexOf('Public')
  if (publicIndex > 0) return parts[publicIndex - 1]
  const privateIndex = parts.lastIndexOf('Private')
  if (privateIndex > 0) return parts[privateIndex - 1]
  return ''
}

/**
 * Walk `.h` files under a root, skipping generated output and intermediates.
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
    // Generated headers and build output are never the source of truth.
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
 * @param {string} source
 * @param {number} index
 * @returns {number}
 */
function lineOf(source, index) {
  let line = 1
  for (let i = 0; i < index && i < source.length; i += 1) if (source[i] === '\n') line += 1
  return line
}

/**
 * @param {string} file
 * @returns {string}
 */
function safeRead(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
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
 * @param {string} from
 * @param {string} to
 * @returns {string}
 */
export function relPath(from, to) {
  return relative(from, to).replace(/\\/g, '/')
}
