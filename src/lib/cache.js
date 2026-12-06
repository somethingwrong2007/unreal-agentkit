/**
 * File-backed cache for derived indexes.
 *
 * Scanning a project's headers costs about a second and produces the same answer
 * every time until a file changes. Paying that on every `ue_symbols`/`ue_similar`
 * call is pure waste, and worse, it makes an agent re-derive what it already knew.
 *
 * The cache is keyed by a fingerprint of the inputs (path, mtime, size), so a stale
 * entry is never served: any edit to any indexed file changes the fingerprint and
 * forces a rebuild. Entries live under the project's scratch area, which is
 * git-ignored and never quarantined.
 *
 * @module unreal-agentkit/lib/cache
 */

// @ts-check

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, unlinkSync, renameSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Cache format version: bump when the cached shape changes.
 *
 * v2: the C++ index stores its maps as plain objects, because a Map serialised to JSON
 * comes back as `{}`. An older entry would be silently empty rather than wrong, so the
 * version bump is what makes the change take effect.
 */
const CACHE_VERSION = 2

/**
 * Directory for plugin caches inside a project.
 * @param {string} projectDir
 * @returns {string}
 */
export function cacheDir(projectDir) {
  return join(projectDir, 'Saved', 'AgentScratch', '.ue-code-pipeline-cache')
}

/**
 * Fingerprint a set of files by path, mtime and size.
 *
 * Metadata only: reading every file's bytes to hash it would cost more than the
 * scan the cache exists to avoid.
 *
 * @param {string[]} files
 * @returns {string}
 */
export function fingerprintFiles(files) {
  const hash = createHash('sha1')
  hash.update(`v${CACHE_VERSION}\n`)
  // Sorted so the same set in a different order fingerprints identically.
  for (const file of [...files].sort()) {
    try {
      const stat = statSync(file)
      hash.update(`${file}\u0000${stat.mtimeMs}\u0000${stat.size}\n`)
    } catch {
      hash.update(`${file}\u0000missing\n`)
    }
  }
  return hash.digest('hex')
}

/**
 * Read a cached entry when its fingerprint still matches.
 *
 * @param {object} options
 * @param {string} options.projectDir
 * @param {string} options.name Logical cache name, e.g. 'symbols-index'.
 * @param {string} options.fingerprint
 * @returns {{ data: any, hit: true, builtAt: number } | { data: null, hit: false }}
 */
export function readCache(options) {
  const file = join(cacheDir(options.projectDir), `${options.name}.json`)
  if (!existsSync(file)) return { data: null, hit: false }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed?.version !== CACHE_VERSION) return { data: null, hit: false }
    // A fingerprint mismatch means an input changed; the entry is worthless.
    if (parsed.fingerprint !== options.fingerprint) return { data: null, hit: false }
    return { data: parsed.data, hit: true, builtAt: parsed.builtAt ?? 0 }
  } catch {
    // A corrupt cache is a miss, never an error the caller must handle.
    return { data: null, hit: false }
  }
}

/**
 * Write a cache entry.
 * @param {object} options
 * @param {string} options.projectDir
 * @param {string} options.name
 * @param {string} options.fingerprint
 * @param {any} options.data
 * @returns {boolean} Whether the write succeeded.
 */
export function writeCache(options) {
  try {
    const dir = cacheDir(options.projectDir)
    mkdirSync(dir, { recursive: true })

    const target = join(dir, `${options.name}.json`)
    // Write beside the target, then rename. Two processes racing the same cache then
    // produce one complete file, never a half-written one, because rename is atomic
    // within a volume. The temp name includes the pid so the writers cannot collide.
    const temp = `${target}.${process.pid}.tmp`
    writeFileSync(
      temp,
      JSON.stringify({
        version: CACHE_VERSION,
        fingerprint: options.fingerprint,
        builtAt: Date.now(),
        data: options.data,
      }),
      'utf8',
    )
    renameSync(temp, target)
    return true
  } catch {
    // A cache that cannot be written must not fail the tool call.
    return false
  }
}

/**
 * Drop every cache entry for a project.
 * @param {string} projectDir
 * @returns {number} Number of files removed.
 */
export function clearCache(projectDir) {
  const dir = cacheDir(projectDir)
  if (!existsSync(dir)) return 0
  let removed = 0
  for (const entry of safeEntries(dir)) {
    try {
      unlinkSync(join(dir, entry.name))
      removed += 1
    } catch {
      // Ignore a file that vanished.
    }
  }
  return removed
}

/**
 * Describe the cache without reading the data, for diagnostics.
 * @param {string} projectDir
 * @returns {{ name: string, bytes: number, builtAt: number }[]}
 */
export function cacheStats(projectDir) {
  const dir = cacheDir(projectDir)
  if (!existsSync(dir)) return []
  /** @type {{ name: string, bytes: number, builtAt: number }[]} */
  const out = []
  for (const entry of safeEntries(dir)) {
    const file = join(dir, entry.name)
    try {
      const stat = statSync(file)
      let builtAt = 0
      try {
        builtAt = JSON.parse(readFileSync(file, 'utf8')).builtAt ?? 0
      } catch {
        // Keep zero when unreadable.
      }
      out.push({ name: entry.name.replace(/\.json$/, ''), bytes: stat.size, builtAt })
    } catch {
      // Ignore.
    }
  }
  return out
}

/**
 * @param {string} dir
 * @returns {import('node:fs').Dirent[]}
 */
function safeEntries(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}
