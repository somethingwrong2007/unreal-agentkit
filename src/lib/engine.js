/**
 * Unreal installation discovery.
 *
 * Resolution order is explicit-config first, environment second, `.uproject`
 * association third, and a bounded scan of conventional roots last. Nothing here
 * is hard-coded to one machine or one project: an unknown layout is reported as a
 * coded failure with the paths that were tried, never guessed.
 *
 * @module unreal-agentkit/lib/engine
 */

// @ts-check

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'

/** @typedef {'win32'|'linux'|'darwin'} HostPlatform */

/**
 * @typedef {object} EngineLayout
 * @property {string} engineRoot Absolute engine root (the directory holding `Engine/`).
 * @property {string} editorCmd Absolute `UnrealEditor-Cmd` path.
 * @property {string} ubt Absolute UnrealBuildTool launcher or assembly path.
 * @property {string} uat Absolute RunUAT launcher.
 * @property {string} source How the root was found.
 */

/**
 * A coded, model-readable failure: what was attempted and what to do next.
 */
export class EngineNotFoundError extends Error {
  /**
   * @param {string} message
   * @param {object} detail
   * @param {string[]} detail.tried
   * @param {string|undefined} [detail.engineAssociation]
   */
  constructor(message, detail) {
    super(message)
    this.name = 'EngineNotFoundError'
    this.code = 'UE_ENGINE_NOT_FOUND'
    this.tried = detail.tried
    this.engineAssociation = detail.engineAssociation
  }
}

/**
 * @returns {HostPlatform}
 */
export function hostPlatform() {
  /** @type {NodeJS.Platform} */
  const p = process.platform
  if (p === 'win32') return 'win32'
  if (p === 'darwin') return 'darwin'
  return 'linux'
}

/**
 * Read the `EngineAssociation` field from a `.uproject`.
 * @param {string} uprojectPath
 * @returns {string|undefined}
 */
export function readEngineAssociation(uprojectPath) {
  try {
    const raw = readFileSync(uprojectPath, 'utf8')
    // A .uproject is JSON with comments tolerated by the editor; strip them so a
    // commented project still parses.
    const parsed = JSON.parse(stripJsonComments(raw))
    const value = parsed?.EngineAssociation
    return typeof value === 'string' && value.length > 0 ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Remove `//` and block comments plus trailing commas so Unreal's relaxed
 * JSON still parses here.
 * @param {string} text
 * @returns {string}
 */
function stripJsonComments(text) {
  let out = ''
  let inString = false
  let inLine = false
  let inBlock = false
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]
    const next = text[i + 1]
    if (inLine) {
      if (c === '\n') {
        inLine = false
        out += c
      }
      continue
    }
    if (inBlock) {
      if (c === '*' && next === '/') {
        inBlock = false
        i += 1
      }
      continue
    }
    if (inString) {
      out += c
      if (c === '\\') {
        out += next ?? ''
        i += 1
      } else if (c === '"') {
        inString = false
      }
      continue
    }
    if (c === '"') {
      inString = true
      out += c
      continue
    }
    if (c === '/' && next === '/') {
      inLine = true
      i += 1
      continue
    }
    if (c === '/' && next === '*') {
      inBlock = true
      i += 1
      continue
    }
    out += c
  }
  return out.replace(/,(\s*[}\]])/g, '$1')
}

/**
 * Resolve the engine for one request.
 *
 * `configuredRoot` wins, then `UE_ENGINE_ROOT`, then the `.uproject` association
 * matched against conventional install roots. A bare association like `5.8`
 * matches `UE_5.8`; an absolute path association is used directly.
 *
 * @param {object} options
 * @param {string|undefined} [options.configuredRoot]
 * @param {string|undefined} [options.engineAssociation]
 * @param {string[]} [options.searchRoots]
 * @returns {EngineLayout}
 */
export function resolveEngineLayout(options) {
  /** @type {string[]} */
  const tried = []

  /**
   * @param {string} root
   * @param {string} source
   * @returns {EngineLayout|null}
   */
  const tryRoot = (root, source) => {
    const abs = resolve(root)
    tried.push(abs)
    const layout = layoutFromRoot(abs, source)
    return layout
  }

  const configured = options.configuredRoot ?? process.env.UE_ENGINE_ROOT
  if (typeof configured === 'string' && configured.trim().length > 0) {
    const layout = tryRoot(configured.trim(), options.configuredRoot !== undefined ? 'config' : 'env')
    if (layout !== null) return layout
  }

  const association = options.engineAssociation
  if (association !== undefined) {
    // An absolute association already names the engine directory.
    if (isAbsolutePath(association)) {
      const layout = tryRoot(association, 'uproject-association-path')
      if (layout !== null) return layout
    }
    for (const root of options.searchRoots ?? defaultSearchRoots()) {
      for (const candidate of candidatesForAssociation(root, association)) {
        const layout = tryRoot(candidate, 'uproject-association')
        if (layout !== null) return layout
      }
    }
  }

  // As a last resort, take a single unambiguous install under a conventional root.
  for (const root of options.searchRoots ?? defaultSearchRoots()) {
    const installs = listEngineInstalls(root)
    if (installs.length === 1) {
      const layout = tryRoot(installs[0], 'single-install')
      if (layout !== null) return layout
    }
  }

  throw new EngineNotFoundError(
    'cannot locate an Unreal Engine installation: '
      + 'no configured root, UE_ENGINE_ROOT, matching EngineAssociation, or single install was found. '
      + 'Set the engineRoot plugin config or the UE_ENGINE_ROOT environment variable to the directory containing Engine/.',
    { tried: dedupe(tried), engineAssociation: association },
  )
}

/**
 * @param {string} root
 * @param {string} source
 * @returns {EngineLayout|null}
 */
function layoutFromRoot(root, source) {
  const platform = hostPlatform()
  const editorCmd = platform === 'win32'
    ? join(root, 'Engine', 'Binaries', 'Win64', 'UnrealEditor-Cmd.exe')
    : join(root, 'Engine', 'Binaries', platform === 'darwin' ? 'Mac' : 'Linux', 'UnrealEditor-Cmd')
  if (!existsSync(editorCmd)) return null

  const uat = platform === 'win32'
    ? join(root, 'Engine', 'Build', 'BatchFiles', 'RunUAT.bat')
    : join(root, 'Engine', 'Build', 'BatchFiles', 'RunUAT.sh')
  const ubt = platform === 'win32'
    ? join(root, 'Engine', 'Build', 'BatchFiles', 'Build.bat')
    : join(root, 'Engine', 'Build', 'BatchFiles', 'Build.sh')

  return { engineRoot: root, editorCmd, ubt, uat, source }
}

/**
 * Conventional parent directories that may hold engine installs.
 * @returns {string[]}
 */
export function defaultSearchRoots() {
  /** @type {string[]} */
  const roots = []
  const platform = hostPlatform()
  if (platform === 'win32') {
    for (const drive of ['C:', 'D:', 'E:', 'F:']) {
      roots.push(`${drive}${sep}Epic Games`, `${drive}${sep}Program Files${sep}Epic Games`)
    }
    if (process.env.ProgramFiles) roots.push(join(process.env.ProgramFiles, 'Epic Games'))
  } else if (platform === 'darwin') {
    roots.push('/Users/Shared/Epic Games', '/Applications/Epic Games')
  } else {
    roots.push('/opt/UnrealEngine', '/usr/local/UnrealEngine')
  }
  return dedupe(roots).filter((r) => existsSync(r))
}

/**
 * Candidate engine directories for one association string under one root.
 * @param {string} root
 * @param {string} association
 * @returns {string[]}
 */
function candidatesForAssociation(root, association) {
  const version = association.endsWith('.0') && association.split('.').length > 2 ? association : association
  /** @type {string[]} */
  const out = []
  // `5.8` -> UE_5.8 ; `5.8.0` -> UE_5.8 as well
  const short = version.split('.').slice(0, 2).join('.')
  out.push(join(root, `UE_${short}`))
  out.push(join(root, `UE_${version}`))
  out.push(join(root, version))
  return dedupe(out)
}

/**
 * Directories under a conventional root that look like engine installs.
 * @param {string} root
 * @returns {string[]}
 */
function listEngineInstalls(root) {
  /** @type {string[]} */
  const out = []
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const full = join(root, entry.name)
    if (existsSync(join(full, 'Engine', 'Build', 'BatchFiles'))) out.push(full)
  }
  return out
}

/**
 * @param {string} p
 */
function isAbsolutePath(p) {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('/')
}

/**
 * @template T
 * @param {T[]} values
 * @returns {T[]}
 */
function dedupe(values) {
  return [...new Set(values)]
}

/**
 * Validate that a `.uproject` exists and return its directory.
 * @param {string} uprojectPath
 * @returns {{ absolute: string, projectDir: string, projectName: string }}
 */
export function inspectUproject(uprojectPath) {
  const absolute = resolve(uprojectPath)
  if (!existsSync(absolute)) {
    const error = new Error(`uprojectPath does not exist: ${absolute}`)
    // @ts-expect-error narrow coded error for the model-facing result
    error.code = 'UE_UPROJECT_MISSING'
    throw error
  }
  if (!absolute.toLowerCase().endsWith('.uproject')) {
    const error = new Error(`uprojectPath must point to a .uproject file, got: ${absolute}`)
    // @ts-expect-error narrow coded error for the model-facing result
    error.code = 'UE_UPROJECT_INVALID'
    throw error
  }
  const projectDir = dirname(absolute)
  const projectName = absolute.slice(projectDir.length + 1).replace(/\.uproject$/i, '')
  return { absolute, projectDir, projectName }
}

/**
 * Whether a directory has a compiled editor binary already, used only to choose
 * a cheaper build invocation; never used to skip a requested build.
 * @param {string} projectDir
 * @returns {boolean}
 */
export function hasEditorBinaries(projectDir) {
  const platform = hostPlatform()
  const binDir = join(projectDir, 'Binaries', platform === 'win32' ? 'Win64' : platform === 'darwin' ? 'Mac' : 'Linux')
  if (!existsSync(binDir)) return false
  try {
    return readdirSync(binDir).some((f) => /Editor\.(exe|dll|so|dylib)$/i.test(f) || /-Win64-Shipping\.exe$/i.test(f))
  } catch {
    return false
  }
}

/**
 * Human-readable size/time of a path, for diagnostics without throwing.
 * @param {string} p
 */
export function statSafe(p) {
  try {
    return statSync(p)
  } catch {
    return undefined
  }
}
