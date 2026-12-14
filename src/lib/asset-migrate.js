/**
 * Offline asset migration between Unreal projects.
 *
 * An Unreal asset stores its dependencies in the package's import table as package paths such as
 * `/Game/Foo/Bar`. Copying the `.uasset` together with those referenced packages, preserving their
 * relative place under Content, keeps every `/Game/` reference valid in the destination — no editor,
 * no export step, no redirector rewriting.
 *
 * This is the same approach commercial offline tools use, built on the vendored package reader this
 * bundle already ships. Only `/Game/` dependencies are followed: `/Script/` entries are engine classes
 * (available in every project) and `/Engine/` assets belong to the engine, not the source project.
 */
import { existsSync, copyFileSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { parsePackageOffline } from './uasset-offline.js'

/** File extensions that make up an Unreal package. */
const PACKAGE_EXTENSIONS = new Set(['.uasset', '.umap'])

/**
 * Normalise a package path for comparison.
 *
 * @param {string} value
 * @returns {string}
 */
function normalizePackage(value) {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * Resolve a `/Game/...` package path to a file under a project's Content directory.
 *
 * @param {string} contentDir
 * @param {string} packagePath
 * @returns {string|null}
 */
export function packageToFile(contentDir, packagePath) {
  if (!packagePath.startsWith('/Game/')) return null
  const rest = packagePath.slice('/Game/'.length)
  if (rest.length === 0 || rest.includes('..')) return null
  const base = join(contentDir, ...rest.split('/'))
  for (const ext of PACKAGE_EXTENSIONS) {
    if (existsSync(base + ext)) return base + ext
  }
  return null
}

/**
 * Map a source file back to its `/Game/...` package path.
 *
 * @param {string} contentDir
 * @param {string} file
 * @returns {string}
 */
export function fileToPackage(contentDir, file) {
  const rel = relative(contentDir, file).replace(/\\/g, '/')
  return `/Game/${rel.replace(/\.(uasset|umap)$/i, '')}`
}

/**
 * Read a package's `/Game/` dependencies from its import table.
 *
 * @param {string} file
 * @param {string} [selfPackage] the package path of `file`, used to drop a self-reference
 * @returns {Promise<{ dependencies: string[], error?: string }>}
 */
export async function dependenciesOf(file, selfPackage) {
  const parsed = await parsePackageOffline({ file })
  if (parsed?.kind !== 'ok' || parsed.document === undefined) {
    return { dependencies: [], error: parsed?.message ?? 'the package could not be parsed' }
  }
  /** @type {Set<string>} */
  const deps = new Set()
  for (const entry of parsed.document.dependencies ?? []) {
    const path = typeof entry?.package_name === 'string' ? entry.package_name : ''
    if (!path.startsWith('/Game/')) continue
    if (selfPackage !== undefined && normalizePackage(path) === normalizePackage(selfPackage)) continue
    deps.add(path)
  }
  return { dependencies: [...deps].sort() }
}

/**
 * Build the migration plan: every package to copy, reached recursively from the roots.
 *
 * @param {object} options
 * @param {string} options.sourceContentDir
 * @param {string[]} options.packages `/Game/...` package paths to migrate
 * @param {boolean} [options.includeDependencies] follow `/Game/` dependencies recursively
 * @param {number} [options.maxPackages] safety bound on the dependency walk
 * @returns {Promise<{ files: { package: string, file: string, bytes: number, root: boolean }[], missing: string[], errors: string[], truncated: boolean }>}
 */
export async function buildMigrationPlan(options) {
  const includeDependencies = options.includeDependencies !== false
  const maxPackages = Math.max(1, Math.min(options.maxPackages ?? 500, 5000))
  /** @type {Map<string, { package: string, file: string, bytes: number, root: boolean }>} */
  const found = new Map()
  /** @type {string[]} */
  const missing = []
  /** @type {string[]} */
  const errors = []
  /** @type {string[]} */
  const queue = []
  /** @type {Set<string>} */
  const visited = new Set()

  for (const pkg of options.packages) {
    const file = packageToFile(options.sourceContentDir, pkg)
    if (file === null) {
      missing.push(pkg)
      continue
    }
    queue.push(pkg)
  }

  let truncated = false
  while (queue.length > 0) {
    const pkg = queue.shift()
    if (pkg === undefined) break
    const key = normalizePackage(pkg)
    if (visited.has(key)) continue
    visited.add(key)
    if (found.size + queue.length >= maxPackages) {
      truncated = true
      break
    }

    const file = packageToFile(options.sourceContentDir, pkg)
    if (file === null) {
      if (!missing.includes(pkg)) missing.push(pkg)
      continue
    }
    if (!found.has(key)) {
      found.set(key, {
        package: pkg,
        file,
        bytes: statSafe(file) ?? 0,
        root: options.packages.some((root) => normalizePackage(root) === key),
      })
    }
    if (!includeDependencies) continue

    const deps = await dependenciesOf(file, pkg)
    if (deps.error !== undefined) errors.push(`${pkg}: ${deps.error}`)
    for (const dep of deps.dependencies) {
      const depKey = normalizePackage(dep)
      if (visited.has(depKey)) continue
      queue.push(dep)
    }
  }

  return {
    files: [...found.values()].sort((a, b) => a.package.localeCompare(b.package)),
    missing,
    errors,
    truncated,
  }
}

/**
 * Execute a plan by copying files into the destination Content tree.
 *
 * @param {object} options
 * @param {{ package: string, file: string, bytes: number, root: boolean }[]} options.files
 * @param {string} options.sourceContentDir
 * @param {string} options.destinationContentDir
 * @param {'skip'|'overwrite'} [options.onConflict]
 * @returns {{ copied: string[], skipped: string[], errors: string[] }}
 */
export function executeMigration(options) {
  /** @type {string[]} */
  const copied = []
  /** @type {string[]} */
  const skipped = []
  /** @type {string[]} */
  const errors = []
  const onConflict = options.onConflict === 'overwrite' ? 'overwrite' : 'skip'

  for (const entry of options.files) {
    const rel = relative(options.sourceContentDir, entry.file)
    const target = join(options.destinationContentDir, rel)
    if (existsSync(target) && onConflict === 'skip') {
      skipped.push(entry.package)
      continue
    }
    try {
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(entry.file, target)
      copied.push(entry.package)
    } catch (error) {
      errors.push(`${entry.package}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { copied, skipped, errors }
}

/**
 * Verify that every dependency of each migrated package is present in the destination.
 *
 * @param {object} options
 * @param {{ package: string, file: string }[]} options.files
 * @param {string} options.destinationContentDir
 * @returns {Promise<{ verified: number, missing: { package: string, dependency: string }[] }>}
 */
export async function verifyMigration(options) {
  /** @type {{ package: string, dependency: string }[]} */
  const missing = []
  for (const entry of options.files) {
    const target = packageToFile(options.destinationContentDir, entry.package)
    if (target === null) {
      missing.push({ package: entry.package, dependency: '(the package itself)' })
      continue
    }
    const deps = await dependenciesOf(target, entry.package)
    for (const dep of deps.dependencies) {
      if (packageToFile(options.destinationContentDir, dep) === null) {
        missing.push({ package: entry.package, dependency: dep })
      }
    }
  }
  return { verified: options.files.length - new Set(missing.map((m) => m.package)).size, missing }
}

/** @param {string} file */
function statSafe(file) {
  try {
    return statSync(file).size
  } catch {
    return null
  }
}
