/**
 * Layered project memory: a short always-injected hot file plus per-module cold files.
 *
 * The single-file design had one failure mode that grows without bound: every fact is injected
 * into every session, so a long-lived project either bloats the prompt or the memory stops
 * being read. Splitting by *when it is needed* fixes that:
 *
 * - `Memory/AGENT_HOT.md` — the constitution. Short, always injected, and it carries the
 *   routing rule that tells an agent which cold file to read.
 * - `Memory/modules/<Module>.md` — details, read on demand.
 *
 * Entries carry a `source` (file + metadata at the time the fact was learned). When the
 * source has changed, the entry is reported as *possibly stale* instead of being trusted
 * silently — knowledge that outlived the code it describes is the expensive kind of wrong.
 *
 * @module unreal-agentkit/lib/memory-layers
 */

// @ts-check

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Kinds of knowledge worth keeping. */
export const MEMORY_KINDS = [
  'convention', // how this project does things
  'pitfall', // something that breaks, and why
  'decision', // a choice already made, so it is not re-litigated
  'build', // how this project builds, and what it needs
  'asset', // asset or data layout an agent must respect
  'dead-end', // an approach already tried and abandoned
]

/** Default cap on hot-file entries; cold files are capped per module. */
export const DEFAULT_HOT_LIMIT = 120
export const DEFAULT_COLD_LIMIT = 200

/**
 * @typedef {object} MemoryEntry
 * @property {string} id
 * @property {string} kind
 * @property {string} text
 * @property {string} [why]
 * @property {string} [sourceFile] Project-relative file this fact came from.
 * @property {number} [sourceMtime]
 * @property {number} [sourceSize]
 * @property {string} added ISO date.
 * @property {boolean} [stale] Present on read results when the source changed.
 */

/**
 * Memory root.
 * @param {string} projectDir
 * @returns {string}
 */
export function memoryRoot(projectDir) {
  return join(projectDir, 'Memory')
}

/**
 * The always-injected file.
 * @param {string} projectDir
 * @returns {string}
 */
export function hotPath(projectDir) {
  return join(memoryRoot(projectDir), 'AGENT_HOT.md')
}

/**
 * A module's cold file.
 * @param {string} projectDir
 * @param {string} module
 * @returns {string}
 */
export function modulePath(projectDir, module) {
  return join(memoryRoot(projectDir), 'modules', `${module}.md`)
}

/**
 * Legacy single-file location, migrated on first write.
 * @param {string} projectDir
 * @returns {string}
 */
export function legacyPath(projectDir) {
  return join(projectDir, 'Tools', 'AGENT_MEMORY.md')
}

/**
 * Read a memory file.
 *
 * Format is a list of bullets carrying an optional `[M3]` id and optional trailing
 * `@source(path@mtime:size)` metadata. The metadata travels in the text so a human editing the
 * file by hand cannot break parsing.
 *
 * @param {string} file
 * @returns {{ entries: MemoryEntry[], exists: boolean, path: string }}
 */
export function readMemoryFile(file) {
  if (!existsSync(file)) return { entries: [], exists: false, path: file }
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return { entries: [], exists: false, path: file }
  }

  /** @type {MemoryEntry[]} */
  const entries = []
  /** @type {string|undefined} */
  let currentKind

  for (const rawLine of text.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim()
    const heading = /^##\s+(.+)$/.exec(line)
    if (heading !== null) {
      const label = heading[1].trim().toLowerCase()
      currentKind = MEMORY_KINDS.find((kind) => label.startsWith(kind)) ?? 'convention'
      continue
    }
    const bullet = /^[-*]\s+(?:\[([A-Za-z0-9_-]+)\]\s*)?(.+)$/.exec(line)
    if (bullet === null) continue

    let body = bullet[2].trim()
    if (body.length === 0) continue

    // `@source(Source/Game/A.cpp@1700000000000:1234)` is machine metadata, stripped for display.
    /** @type {{ file: string, mtime: number, size: number }|undefined} */
    let source
    const sourceMatch = /@source\((.+?)@(\d+):(\d+)\)\s*$/.exec(body)
    if (sourceMatch !== null) {
      source = { file: sourceMatch[1], mtime: Number(sourceMatch[2]), size: Number(sourceMatch[3]) }
      body = body.slice(0, sourceMatch.index).trim()
    }

    const added = /\((\d{4}-\d{2}-\d{2})\)\s*$/.exec(body)
    const split = /^(.*?)\s+(?:—|--)\s+(.*)$/.exec(body)

    entries.push({
      id: bullet[1] ?? `M${entries.length + 1}`,
      kind: currentKind ?? 'convention',
      text: stripDates(split?.[1] ?? body),
      ...(split?.[2] === undefined ? {} : { why: stripDates(split[2]) }),
      ...(source === undefined ? {} : { sourceFile: source.file, sourceMtime: source.mtime, sourceSize: source.size }),
      added: added?.[1] ?? '',
    })
  }

  return { entries, exists: true, path: file }
}

/**
 * Append entries to a memory file, rewriting it grouped by kind.
 *
 * @param {object} options
 * @param {string} file
 * @param {{ kind?: string, text: string, why?: string, sourceFile?: string }[]} options.additions
 * @param {string} [options.title]
 * @param {number} [options.limit]
 * @param {string} [options.projectDir] Needed to resolve a source file's metadata.
 * @returns {{ written: number, total: number, dropped: number }}
 */
export function appendMemoryFile(options) {
  const existing = readMemoryFile(options.file)
  const today = new Date().toISOString().slice(0, 10)

  /** @type {MemoryEntry[]} */
  const merged = [...existing.entries]
  // Ids stay unique across rewrites: continue from the highest number already present.
  let highest = 0
  for (const entry of merged) {
    const numeric = Number(/(\d+)/.exec(entry.id)?.[1] ?? 0)
    if (Number.isFinite(numeric) && numeric > highest) highest = numeric
  }
  let nextSeq = highest + 1
  let written = 0

  for (const addition of options.additions) {
    const text = addition.text.trim()
    if (text.length === 0) continue
    if (merged.some((entry) => entry.text.toLowerCase() === text.toLowerCase())) continue

    /** @type {MemoryEntry} */
    const entry = {
      id: `M${nextSeq}`,
      kind: MEMORY_KINDS.includes(addition.kind ?? '') ? (addition.kind ?? 'convention') : 'convention',
      text,
      ...(addition.why === undefined || addition.why.trim().length === 0 ? {} : { why: addition.why.trim() }),
      added: today,
    }

    // Record what the fact was learned from, so a later read can tell whether it still holds.
    if (addition.sourceFile !== undefined && addition.sourceFile.length > 0 && options.projectDir !== undefined) {
      const absolute = join(options.projectDir, addition.sourceFile)
      if (existsSync(absolute)) {
        try {
          const stat = statSync(absolute)
          entry.sourceFile = addition.sourceFile.replace(/\\/g, '/')
          entry.sourceMtime = Math.round(stat.mtimeMs)
          entry.sourceSize = stat.size
        } catch {
          // A source that cannot be stat'd simply does not get stamped.
        }
      } else {
        entry.sourceFile = addition.sourceFile.replace(/\\/g, '/')
      }
    }

    merged.push(entry)
    nextSeq += 1
    written += 1
  }

  const limit = Math.max(10, options.limit ?? DEFAULT_HOT_LIMIT)
  const dropped = Math.max(0, merged.length - limit)
  const kept = dropped > 0 ? merged.slice(dropped) : merged

  mkdirSync(join(options.file, '..'), { recursive: true })
  const document = renderMemoryFile(kept, options.title ?? 'Agent memory')
  const temp = `${options.file}.tmp`
  writeFileSync(temp, document, 'utf8')
  renameSync(temp, options.file)

  return { written, total: kept.length, dropped }
}

/**
 * Render entries as Markdown with the source metadata inline.
 * @param {MemoryEntry[]} entries
 * @param {string} title
 * @returns {string}
 */
export function renderMemoryFile(entries, title) {
  const lines = [
    `# ${title}`,
    '',
    'Durable facts tracked by git. Edit or delete an entry freely — a wrong note costs more',
    'than a missing one. `@source(...)` marks the file a fact came from; when that file',
    'changes the entry is reported as possibly stale.',
    '',
  ]
  for (const kind of MEMORY_KINDS) {
    const group = entries.filter((entry) => entry.kind === kind)
    if (group.length === 0) continue
    lines.push(`## ${kind}`)
    lines.push('')
    for (const entry of group) {
      const why = entry.why === undefined ? '' : ` — ${entry.why}`
      const when = entry.added.length > 0 ? ` (${entry.added})` : ''
      const source = entry.sourceFile === undefined
        ? ''
        : ` @source(${entry.sourceFile}@${entry.sourceMtime ?? 0}:${entry.sourceSize ?? 0})`
      lines.push(`- [${entry.id}] ${entry.text}${why}${when}${source}`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

/**
 * Whether an entry's recorded source has changed since it was written.
 * @param {string} projectDir
 * @param {MemoryEntry} entry
 * @returns {boolean}
 */
export function isStale(projectDir, entry) {
  if (entry.sourceFile === undefined) return false
  const absolute = join(projectDir, entry.sourceFile)
  if (!existsSync(absolute)) return true
  try {
    const stat = statSync(absolute)
    if (entry.sourceMtime === undefined || entry.sourceSize === undefined) return false
    return Math.round(stat.mtimeMs) !== entry.sourceMtime || stat.size !== entry.sourceSize
  } catch {
    return false
  }
}

/**
 * Mark entries whose source has changed.
 * @param {string} projectDir
 * @param {MemoryEntry[]} entries
 * @returns {MemoryEntry[]}
 */
export function withStaleness(projectDir, entries) {
  return entries.map((entry) => (isStale(projectDir, entry) ? { ...entry, stale: true } : entry))
}

/**
 * List the module cold files that exist.
 * @param {string} projectDir
 * @returns {string[]}
 */
export function listMemoryModules(projectDir) {
  const dir = join(memoryRoot(projectDir), 'modules')
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .map((entry) => entry.name.replace(/\.md$/, ''))
      .sort()
  } catch {
    return []
  }
}

/**
 * Read the hot file, migrating the legacy single file on first use.
 *
 * @param {string} projectDir
 * @returns {{ entries: MemoryEntry[], exists: boolean, path: string, migratedFrom?: string }}
 */
export function readHot(projectDir) {
  const hot = readMemoryFile(hotPath(projectDir))
  if (hot.exists) return hot

  const legacy = legacyPath(projectDir)
  if (!existsSync(legacy)) return hot

  // Migrate once: the old file becomes the hot file, so nobody loses what was recorded.
  const legacyEntries = readMemoryFile(legacy)
  mkdirSync(memoryRoot(projectDir), { recursive: true })
  writeFileSync(hotPath(projectDir), renderMemoryFile(legacyEntries.entries, 'Agent hot memory'), 'utf8')
  return {
    entries: legacyEntries.entries,
    exists: true,
    path: hotPath(projectDir),
    migratedFrom: legacy,
  }
}

/**
 * Format entries for a prompt or a tool result.
 * @param {MemoryEntry[]} entries
 * @param {number} [limit]
 * @returns {string}
 */
export function formatEntries(entries, limit = 60) {
  if (entries.length === 0) return ''
  const recent = entries.slice(-limit)
  /** @type {string[]} */
  const lines = []
  for (const kind of MEMORY_KINDS) {
    const group = recent.filter((entry) => entry.kind === kind)
    if (group.length === 0) continue
    lines.push(`${kind}:`)
    for (const entry of group) {
      const why = entry.why === undefined ? '' : ` — ${entry.why}`
      const stale = entry.stale === true ? ' [possibly stale: its source changed]' : ''
      lines.push(`  [${entry.id}] ${entry.text}${why}${stale}`)
    }
  }
  return lines.join('\n')
}

/**
 * The routing rule injected with the hot file, so an agent knows the cold files exist.
 * @param {string} projectDir
 * @returns {string}
 */
export function routingHint(projectDir) {
  const modules = listMemoryModules(projectDir)
  if (modules.length === 0) return ''
  return [
    'Detailed notes live per module in Memory/modules/. Read the one you are about to change:',
    `  ${modules.join(', ')}`,
    'Use ue_memory action:read with module:<name>.',
  ].join('\n')
}

/**
 * @param {string} value
 * @returns {string}
 */
function stripDates(value) {
  let current = value.trim()
  for (;;) {
    const next = current.replace(/\s*\(\d{4}-\d{2}-\d{2}\)/g, '').trim()
    if (next === current) return current
    current = next
  }
}