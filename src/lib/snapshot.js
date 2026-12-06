/**
 * Change-set snapshots: record what an agent is about to touch, and undo exactly that.
 *
 * The engine lease stops two agents compiling at once. It does not stop them editing the
 * same file, and a build that fails after a bad translation leaves the workspace dirty
 * for the next agent. A rollback that restores only *this round's* changes is what keeps
 * one failed attempt from poisoning the next one.
 *
 * Scope and honesty:
 * - Only files under the requested roots are tracked. Nothing outside them is read,
 *   written, or deleted.
 * - Files above a size cap are recorded by path only, not copied, and the manifest says
 *   so — a snapshot that silently skipped a file would make rollback a lie.
 * - Rollback restores tracked files and moves files *added* after the snapshot into
 *   quarantine. It never deletes.
 *
 * @module unreal-agentkit/lib/snapshot
 */

// @ts-check

import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, copyFileSync, unlinkSync, renameSync,
} from 'node:fs'
import { join, relative, dirname } from 'node:path'

/** Files larger than this are recorded but not copied; they are usually binary assets. */
const MAX_COPY_BYTES = 8 * 1024 * 1024

/** Bounds, so one snapshot cannot copy an entire project by accident. */
const MAX_FILES = 20_000

/**
 * @typedef {object} SnapshotEntry
 * @property {string} path Project-relative, forward slashes.
 * @property {number} size
 * @property {number} mtimeMs
 * @property {string} sha1
 * @property {boolean} backedUp Whether the content was copied.
 */

/**
 * Where snapshots live: inside the git-ignored scratch area.
 * @param {string} projectDir
 * @returns {string}
 */
export function snapshotRoot(projectDir) {
  return join(projectDir, 'Saved', 'AgentScratch', 'snapshots')
}

/**
 * Take a snapshot of the given roots.
 *
 * @param {object} options
 * @param {string} options.projectDir
 * @param {string[]} options.roots Project-relative directories or files, e.g. ['Source','Config'].
 * @param {string} [options.label]
 * @returns {{ id: string, dir: string, files: number, bytes: number, skippedTooLarge: string[], truncated: boolean }}
 */
export function takeSnapshot(options) {
  const id = `${new Date().toISOString().replace(/[:.]/g, '-')}${options.label === undefined ? '' : `-${sanitize(options.label)}`}`
  const dir = join(snapshotRoot(options.projectDir), id)
  const filesDir = join(dir, 'files')
  mkdirSync(filesDir, { recursive: true })

  /** @type {SnapshotEntry[]} */
  const entries = []
  /** @type {string[]} */
  const skippedTooLarge = []
  let bytes = 0
  let truncated = false

  for (const root of options.roots) {
    const absolute = join(options.projectDir, root)
    if (!existsSync(absolute)) continue
    for (const file of walkFiles(absolute)) {
      if (entries.length >= MAX_FILES) {
        truncated = true
        break
      }
      let stat
      try {
        stat = statSync(file)
      } catch {
        continue
      }
      const rel = relative(options.projectDir, file).replace(/\\/g, '/')
      const sha1 = sha1Of(file)
      const backedUp = stat.size <= MAX_COPY_BYTES
      if (backedUp) {
        const destination = join(filesDir, rel.replace(/\//g, '__'))
        mkdirSync(dirname(destination), { recursive: true })
        try {
          copyFileSync(file, destination)
          bytes += stat.size
        } catch {
          continue
        }
      } else {
        skippedTooLarge.push(rel)
      }
      entries.push({ path: rel, size: stat.size, mtimeMs: stat.mtimeMs, sha1, backedUp })
    }
    if (truncated) break
  }

  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({
    version: 1,
    id,
    createdAt: new Date().toISOString(),
    roots: options.roots,
    label: options.label,
    truncated,
    entries,
  }, null, 2), 'utf8')

  return { id, dir, files: entries.length, bytes, skippedTooLarge, truncated }
}

/**
 * Compare the current tree against a snapshot without changing anything.
 *
 * @param {object} options
 * @param {string} options.projectDir
 * @param {string} options.id
 * @returns {{ modified: string[], added: string[], removed: string[], restorable: number, notRestorable: string[] } | null}
 */
export function diffSnapshot(options) {
  const manifest = readManifest(options.projectDir, options.id)
  if (manifest === null) return null

  const known = new Set(manifest.entries.map((entry) => entry.path))
  /** @type {string[]} */
  const modified = []
  /** @type {string[]} */
  const removed = []
  /** @type {string[]} */
  const notRestorable = []

  for (const entry of manifest.entries) {
    const absolute = join(options.projectDir, entry.path)
    if (!existsSync(absolute)) {
      removed.push(entry.path)
      continue
    }
    if (sha1Of(absolute) === entry.sha1) continue
    modified.push(entry.path)
    if (!entry.backedUp) notRestorable.push(entry.path)
  }

  /** @type {string[]} */
  const added = []
  for (const root of manifest.roots ?? []) {
    const absolute = join(options.projectDir, root)
    if (!existsSync(absolute)) continue
    for (const file of walkFiles(absolute)) {
      const rel = relative(options.projectDir, file).replace(/\\/g, '/')
      if (!known.has(rel)) added.push(rel)
    }
  }

  return {
    modified,
    added,
    removed,
    restorable: modified.length - notRestorable.length,
    notRestorable,
  }
}

/**
 * Restore tracked files and quarantine files added after the snapshot.
 *
 * @param {object} options
 * @param {string} options.projectDir
 * @param {string} options.id
 * @param {string} [options.quarantineDir]
 * @param {boolean} [options.apply]
 * @returns {{ applied: boolean, restored: string[], quarantined: string[], skipped: string[], quarantineDir: string } | null}
 */
export function rollbackSnapshot(options) {
  const manifest = readManifest(options.projectDir, options.id)
  if (manifest === null) return null

  const diff = diffSnapshot(options)
  if (diff === null) return null

  const quarantineDir = options.quarantineDir ?? join(
    options.projectDir, '..', `${basenameOf(options.projectDir)}_AgentQuarantine`, `snapshot-${options.id}`,
  )

  /** @type {string[]} */
  const restored = []
  /** @type {string[]} */
  const quarantined = []
  /** @type {string[]} */
  const skipped = []

  if (options.apply === true) {
    const filesDir = join(snapshotRoot(options.projectDir), options.id, 'files')
    const byPath = new Map(manifest.entries.map((entry) => [entry.path, entry]))

    for (const path of [...diff.modified, ...diff.removed]) {
      const entry = byPath.get(path)
      if (entry === undefined || !entry.backedUp) {
        skipped.push(path)
        continue
      }
      const source = join(filesDir, path.replace(/\//g, '__'))
      if (!existsSync(source)) {
        skipped.push(path)
        continue
      }
      const target = join(options.projectDir, path)
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(source, target)
      restored.push(path)
    }

    // A file created during the round is not restored but moved aside, so a mistaken
    // rollback is reversible.
    if (diff.added.length > 0) mkdirSync(quarantineDir, { recursive: true })
    for (const path of diff.added) {
      const source = join(options.projectDir, path)
      const target = join(quarantineDir, path.replace(/\//g, '__'))
      try {
        renameSync(source, target)
        quarantined.push(path)
      } catch {
        skipped.push(path)
      }
    }
  } else {
    restored.push(...diff.modified.filter((path) => {
      const entry = manifest.entries.find((candidate) => candidate.path === path)
      return entry !== undefined && entry.backedUp
    }))
    restored.push(...diff.removed.filter((path) => {
      const entry = manifest.entries.find((candidate) => candidate.path === path)
      return entry !== undefined && entry.backedUp
    }))
    skipped.push(...diff.notRestorable)
    quarantined.push(...diff.added)
  }

  return { applied: options.apply === true, restored, quarantined, skipped, quarantineDir }
}

/**
 * List snapshots, newest first.
 * @param {string} projectDir
 * @returns {{ id: string, createdAt: string, files: number, label?: string }[]}
 */
export function listSnapshots(projectDir) {
  const root = snapshotRoot(projectDir)
  if (!existsSync(root)) return []
  /** @type {{ id: string, createdAt: string, files: number, label?: string }[]} */
  const out = []
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const manifest = readManifest(projectDir, entry.name)
    if (manifest === null) continue
    out.push({
      id: manifest.id,
      createdAt: manifest.createdAt,
      files: manifest.entries.length,
      ...(typeof manifest.label === 'string' ? { label: manifest.label } : {}),
    })
  }
  out.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return out
}

/**
 * @param {string} projectDir
 * @param {string} id
 * @returns {any|null}
 */
function readManifest(projectDir, id) {
  const path = join(snapshotRoot(projectDir), id, 'manifest.json')
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/**
 * @param {string} file
 * @returns {string}
 */
function sha1Of(file) {
  try {
    return createHash('sha1').update(readFileSync(file)).digest('hex')
  } catch {
    return ''
  }
}

/**
 * @param {string} path
 * @returns {string[]}
 */
function walkFiles(path) {
  /** @type {string[]} */
  const out = []
  let stat
  try {
    stat = statSync(path)
  } catch {
    return out
  }
  if (!stat.isDirectory()) {
    out.push(path)
    return out
  }
  let entries
  try {
    entries = readdirSync(path, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    // Snapshot directories must never be inside their own scope.
    if (entry.name === 'Intermediate' || entry.name === 'Binaries' || entry.name === 'Saved') continue
    const child = join(path, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(child))
    else out.push(child)
  }
  return out
}

/**
 * @param {string} value
 * @returns {string}
 */
function sanitize(value) {
  return value.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 40)
}

/**
 * @param {string} p
 * @returns {string}
 */
function basenameOf(p) {
  const normalized = p.replace(/[\\/]+$/, '')
  const index = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'))
  return index < 0 ? normalized : normalized.slice(index + 1)
}