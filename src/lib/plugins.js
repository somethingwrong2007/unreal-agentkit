/**
 * Discover a project's effective plugin set: what is declared in the .uproject, what ships in the
 * project's own Plugins/ folder, and what the engine enables by default.
 *
 * Why this exists: `ue_project` reported only the count of `Enabled: true` entries in the .uproject,
 * which is not the set of plugins the project actually runs. A plugin with no `EnabledByDefault` key
 * is on by default, an engine plugin with `EnabledByDefault: false` must be opted in, and
 * `"Enabled": false` in the .uproject overrides both. An agent that only reads the declared list
 * misses most of the picture — including the plugins that are actually running.
 *
 * This is all offline file reading: .uproject and .uplugin are JSON, and the directory layout tells
 * us where a plugin came from. No editor and no UBT are involved.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/**
 * Read a JSON file that may have the UTF-8 BOM the engine writes.
 *
 * @param {string} file
 * @returns {any|null}
 */
function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

/**
 * Find .uplugin files below a directory, bounded so an engine tree cannot turn this into a long scan.
 *
 * @param {string} root
 * @param {number} maxDepth
 * @returns {string[]}
 */
export function findUpluginFiles(root, maxDepth = 3) {
  /** @type {string[]} */
  const out = []
  if (!existsSync(root)) return out

  const walk = (dir, depth) => {
    if (depth > maxDepth || out.length >= 2000) return
    /** @type {string[]} */
    let entries
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.startsWith('.')) continue
      const full = join(dir, entry)
      /** @type {any} */
      let stat
      try {
        stat = statSync(full)
      } catch {
        continue
      }
      if (stat.isFile() && entry.toLowerCase().endsWith('.uplugin')) {
        out.push(full)
        continue
      }
      if (stat.isDirectory()) walk(full, depth + 1)
    }
  }
  walk(root, 0)
  return out.sort()
}

/**
 * Locate the engine root from a project's association.
 *
 * @param {any} project from inspectUproject()
 * @returns {string|null}
 */
export function enginePluginsRoot(project) {
  const candidates = []
  if (typeof project?.engineRoot === 'string' && project.engineRoot.length > 0) {
    candidates.push(join(project.engineRoot, 'Engine', 'Plugins'))
  }
  if (typeof project?.uprojectPath === 'string') {
    // E:/Epic Games/FPVSkyline/FPVSkyline.uproject -> E:/Epic Games/UE_5.8/Engine/Plugins
    const parent = dirname(dirname(project.uprojectPath))
    for (const name of readdirSafe(parent)) {
      if (/^UE_/.test(name)) candidates.push(join(parent, name, 'Engine', 'Plugins'))
    }
  }
  return candidates.find((dir) => existsSync(dir)) ?? null
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function readdirSafe(dir) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/**
 * Compute the effective state of every plugin relevant to a project.
 *
 * @param {{ uprojectPath: string, projectDir: string, enginePluginsRoot?: string|null, includeEngine?: boolean }} options
 * @returns {{ project: string, plugins: any[], counts: any, warnings: string[] }}
 */
export function discoverPlugins(options) {
  /** @type {string[]} */
  const warnings = []
  const uproject = readJson(options.uprojectPath)
  if (uproject === null) {
    return {
      project: options.uprojectPath,
      plugins: [],
      counts: {},
      warnings: [`${basename(options.uprojectPath)} is not valid JSON`],
    }
  }

  const declared = new Map()
  for (const entry of Array.isArray(uproject.Plugins) ? uproject.Plugins : []) {
    if (typeof entry?.Name !== 'string') continue
    declared.set(entry.Name, entry)
  }

  /** @type {Map<string, any>} */
  const descriptors = new Map()
  const addDescriptor = (file, origin) => {
    const descriptor = readJson(file)
    const name = descriptor?.Name ?? basename(file, '.uplugin')
    if (!descriptors.has(name)) {
      descriptors.set(name, {
        name,
        file,
        origin,
        category: descriptor?.Category ?? null,
        description: typeof descriptor?.Description === 'string' ? descriptor.Description.slice(0, 300) : null,
        modules: (Array.isArray(descriptor?.Modules) ? descriptor.Modules : [])
          .map((module) => ({ name: module?.Name ?? null, type: module?.Type ?? null })),
        enabledByDefault: descriptor?.EnabledByDefault === true
          || descriptor?.EnabledByDefault === undefined,
      })
    }
  }

  for (const file of findUpluginFiles(join(options.projectDir, 'Plugins'))) addDescriptor(file, 'project')
  if (options.includeEngine !== false) {
    const root = options.enginePluginsRoot ?? enginePluginsRoot({
      projectDir: options.projectDir,
      uprojectPath: options.uprojectPath,
    })
    if (root !== null) {
      for (const file of findUpluginFiles(root)) addDescriptor(file, 'engine')
    } else {
      warnings.push('the engine plugin directory could not be located; engine plugins are not listed')
    }
  }

  // A declared name with no descriptor is still worth reporting: it may be a plugin from an
  // unrecognised location, or a typo. Marking it unresolved is more useful than dropping it.
  const names = new Set([...declared.keys(), ...descriptors.keys()])
  /** @type {any[]} */
  const plugins = []
  for (const name of [...names].sort()) {
    const entry = declared.get(name)
    const descriptor = descriptors.get(name)
    const explicitlyDisabled = entry?.Enabled === false
    const explicitlyEnabled = entry?.Enabled === true
    const enabled = explicitlyDisabled ? false
      : explicitlyEnabled ? true
        : descriptor !== undefined ? descriptor.enabledByDefault
          : false
    // A declaration with no descriptor is the root cause worth naming first: without it we cannot
    // know whether Enabled:false was deliberate or the plugin simply is not installed here.
    const reason = descriptor === undefined ? 'declared but no .uplugin descriptor found'
      : explicitlyDisabled ? 'declared with Enabled:false'
        : explicitlyEnabled ? 'declared with Enabled:true'
          : descriptor.enabledByDefault ? 'on by default (no explicit disable)'
            : 'off by default and not declared'
    plugins.push({
      name,
      enabled,
      origin: descriptor?.origin ?? 'unknown',
      reason,
      ...(descriptor?.file !== undefined ? { file: descriptor.file } : {}),
      ...(descriptor?.category !== undefined ? { category: descriptor.category } : {}),
      ...(descriptor?.description !== undefined ? { description: descriptor.description } : {}),
      ...(descriptor?.modules !== undefined ? { modules: descriptor.modules } : {}),
      ...(entry !== undefined ? { declared: true } : { declared: false }),
      ...(descriptor === undefined && entry !== undefined ? { unresolved: true } : {}),
    })
  }

  const counts = {
    total: plugins.length,
    enabled: plugins.filter((p) => p.enabled).length,
    disabled: plugins.filter((p) => !p.enabled).length,
    projectOwned: plugins.filter((p) => p.origin === 'project').length,
    engineOwned: plugins.filter((p) => p.origin === 'engine').length,
    declared: [...declared.keys()].length,
    unresolved: plugins.filter((p) => p.unresolved === true).length,
  }
  return { project: options.uprojectPath, plugins, counts, warnings }
}
