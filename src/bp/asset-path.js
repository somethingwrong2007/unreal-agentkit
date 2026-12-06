/**
 * Unreal asset reference parsing and `.uasset` resolution.
 *
 * The model hands us whatever the editor's "Copy Reference" button produced, so
 * every form has to land on the same canonical pair:
 *
 * | input                                     | packagePath                      | objectName |
 * | ----------------------------------------- | -------------------------------- | ---------- |
 * | `/Game/A/B/BP_X`                           | `/Game/A/B/BP_X`                 | `BP_X`     |
 * | `/Game/A/B/BP_X.BP_X`                      | `/Game/A/B/BP_X`                 | `BP_X`     |
 * | `/Game/A/B/BP_X.BP_X_C`                    | `/Game/A/B/BP_X`                 | `BP_X_C`   |
 * | `Blueprint'/Game/A/B/BP_X.BP_X'`           | `/Game/A/B/BP_X`                 | `BP_X`     |
 * | `BlueprintGeneratedClass'/Game/...BP.BP_C'`| `/Game/A/B/BP_X`                 | `BP_X_C`   |
 * | `BP_X`                                     | (searched under Content/)        | `BP_X`     |
 *
 * Nothing here trusts the input: a reference that cannot be mapped to a real
 * file is reported with the paths that were tried, never guessed.
 *
 * @module unreal-agentkit/src/bp/asset-path
 */

// @ts-check

import { existsSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/**
 * @typedef {object} AssetReference
 * @property {string} packagePath Canonical `/Game/...` package path, no object suffix.
 * @property {string} objectName The object name inside the package (`BP_X`, `BP_X_C`).
 * @property {string} original The caller's string, trimmed.
 */

/**
 * Strip the `Class'...'` wrapper an editor "Copy Reference" produces.
 * @param {string} raw
 * @returns {string}
 */
function unwrapClassPrefix(raw) {
  // `Blueprint'/Game/A/B.B'` / `BlueprintGeneratedClass"/Game/A.B_C"` / `Struct'/Script/...'`
  const wrapped = /^\s*[A-Za-z_][A-Za-z0-9_]*\s*'([^']*)'\s*$/.exec(raw)
  if (wrapped !== null) return wrapped[1]
  const quoted = /^\s*[A-Za-z_][A-Za-z0-9_]*\s*"([^"]*)"\s*$/.exec(raw)
  if (quoted !== null) return quoted[1]
  // A bare quoted string, as produced by some pipelines.
  const bare = /^\s*'([^']*)'\s*$/.exec(raw) ?? /^\s*"([^"]*)"\s*$/.exec(raw)
  if (bare !== null) return bare[1]
  return raw
}

/**
 * Parse one asset reference into its canonical package path and object name.
 *
 * @param {string} input
 * @returns {AssetReference}
 * @throws {Error} with `code = 'UE_ASSET_REF_INVALID'` when the input names nothing.
 */
export function parseAssetReference(input) {
  if (typeof input !== 'string' || input.trim().length === 0) {
    throw codedError('assetPath is required and must be a non-empty string', 'UE_ASSET_REF_INVALID')
  }
  const original = input.trim()
  let text = unwrapClassPrefix(original).trim().replace(/\\/g, '/')

  // A URL-ish or fully qualified export path is not an asset reference.
  if (/^[a-z]+:\/\//i.test(text)) {
    throw codedError(
      `assetPath must be an Unreal package path such as /Game/Folder/BP_Name, got a URL: ${original}`,
      'UE_ASSET_REF_INVALID',
    )
  }

  // Trailing separators and a trailing `.uasset` both mean the same package.
  text = text.replace(/\/+$/, '').replace(/\.uasset$/i, '')

  /** @type {string} */
  let packagePath
  /** @type {string} */
  let objectName
  if (text.startsWith('/')) {
    const lastSlash = text.lastIndexOf('/')
    const tail = text.slice(lastSlash + 1)
    const dot = tail.indexOf('.')
    if (dot >= 0) {
      packagePath = text.slice(0, lastSlash + 1) + tail.slice(0, dot)
      objectName = tail.slice(dot + 1)
    } else {
      packagePath = text
      objectName = tail
    }
  } else if (text.includes('/')) {
    // A relative path like `Game/A/B/BP_X` — treat it as rooted.
    return parseAssetReference(`/${text}`)
  } else {
    // A bare object name: the package path has to be discovered from the project.
    packagePath = text
    objectName = text
  }

  if (packagePath.length === 0 || objectName.length === 0) {
    throw codedError(
      `assetPath could not be resolved to a package and object name: ${original}`,
      'UE_ASSET_REF_INVALID',
    )
  }
  return { packagePath, objectName, original }
}

/**
 * @param {string} message
 * @param {string} code
 * @returns {Error & { code: string }}
 */
function codedError(message, code) {
  const error = /** @type {Error & { code: string }} */ (new Error(message))
  error.code = code
  return error
}

/**
 * Whether a package path is rooted under `/Game/` (project content).
 * @param {string} packagePath
 * @returns {boolean}
 */
export function isGamePackage(packagePath) {
  return /^\/Game\//i.test(packagePath)
}

/**
 * Convert a `/Game/...` package path into the relative path under `Content/`.
 * @param {string} packagePath
 * @returns {string|null}
 */
export function gamePackageToRelative(packagePath) {
  if (!isGamePackage(packagePath)) return null
  const rest = packagePath.slice('/Game/'.length)
  return rest.length === 0 ? '' : rest
}

/**
 * Resolve an asset reference to a `.uasset` on disk.
 *
 * Only `/Game/` packages are searched: an `/Engine/` or `/Script/` reference names
 * engine content or a native class, neither of which this tool parses.
 *
 * @param {object} options
 * @param {string} options.uprojectPath Absolute `.uproject`.
 * @param {AssetReference} options.reference Parsed reference.
 * @returns {{ uassetPath: string|null, tried: string[], reason?: string }}
 */
export function resolveAssetFile(options) {
  const projectDir = dirname(resolve(options.uprojectPath))
  const contentDir = join(projectDir, 'Content')
  const ref = options.reference
  /** @type {string[]} */
  const tried = []

  const relative = gamePackageToRelative(ref.packagePath)
  if (relative === null) {
    // A bare name (no `/`) arrives here with packagePath === objectName.
    const guessed = join(contentDir, `${ref.objectName}.uasset`)
    tried.push(guessed)
    if (existsSync(guessed)) return { uassetPath: guessed, tried }
    const discovered = searchContentByName(contentDir, ref.objectName)
    if (discovered !== null) return { uassetPath: discovered, tried }
    return {
      uassetPath: null,
      tried,
      reason:
        `assetPath "${ref.original}" is not a /Game/ package path and no `
        + `Content/**/${ref.objectName}.uasset exists in this project`,
    }
  }

  const candidate = join(contentDir, `${relative}.uasset`)
  tried.push(candidate)
  if (existsSync(candidate)) return { uassetPath: candidate, tried }

  // Content folders are case-insensitive on Windows but not on Linux; a
  // reference copied from a Linux-built client should still resolve on Windows
  // and vice versa. Try the lower-cased tail once before giving up.
  const alt = join(contentDir, `${relative.toLowerCase()}.uasset`)
  if (alt !== candidate) {
    tried.push(alt)
    if (existsSync(alt)) return { uassetPath: alt, tried }
  }

  return {
    uassetPath: null,
    tried,
    reason: `no .uasset exists for package ${ref.packagePath} under ${contentDir}`,
  }
}

/**
 * Depth-bounded directory walk for a bare asset name.
 * @param {string} contentDir
 * @param {string} name
 * @returns {string|null}
 */
function searchContentByName(contentDir, name) {
  const wanted = `${name}.uasset`.toLowerCase()
  /** @type {string[]} */
  const queue = [contentDir]
  let budget = 20_000
  while (queue.length > 0 && budget > 0) {
    const dir = /** @type {string} */ (queue.shift())
    /** @type {import('node:fs').Dirent[]} */
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (budget <= 0) break
      budget -= 1
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        queue.push(full)
      } else if (entry.name.toLowerCase() === wanted) {
        return full
      }
    }
  }
  return null
}

/**
 * Derive the `/Game/...` package path of a `.uasset` on disk.
 *
 * Used when following a parent class: the projection reports
 * `/Game/A/B/BP_Parent.BP_Parent`, which is already canonical, but a caller that
 * only has a file path needs this direction too.
 *
 * @param {string} uprojectPath
 * @param {string} uassetPath
 * @returns {string|null}
 */
export function packagePathFromFile(uprojectPath, uassetPath) {
  const projectDir = dirname(resolve(uprojectPath))
  const contentDir = join(projectDir, 'Content')
  const abs = resolve(uassetPath)
  if (!abs.toLowerCase().startsWith(contentDir.toLowerCase())) return null
  const rest = abs.slice(contentDir.length + 1).replace(/\.uasset$/i, '').replace(/\\/g, '/')
  return `/Game/${rest}`
}

/**
 * Normalize a class/object path reported by the parser into a readable name.
 *
 * `/Script/Engine.StaticMesh` → `StaticMesh`
 * `/Game/GameMap/Venice/BP_Building.BP_Building_C` → `BP_Building`
 * `/Script/CoreUObject.Vector` → `Vector`
 *
 * @param {string|undefined|null} objectPath
 * @returns {string}
 */
export function objectPathToName(objectPath) {
  if (typeof objectPath !== 'string' || objectPath.length === 0) return ''
  // Keep only the part after the last `.` (object name) or `/` (script package).
  const dot = objectPath.lastIndexOf('.')
  let name = dot >= 0 ? objectPath.slice(dot + 1) : objectPath.slice(objectPath.lastIndexOf('/') + 1)
  // Blueprint generated classes carry a `_C` suffix that is an implementation
  // detail, not part of the class the translator writes.
  name = name.replace(/_C$/, '')
  return name
}

/**
 * Whether a parent class path names native code (no asset to parse).
 * @param {string|undefined|null} parentClass
 * @returns {boolean}
 */
export function isNativeClass(parentClass) {
  return typeof parentClass === 'string' && /^\/(Script|Engine)\//i.test(parentClass)
}
