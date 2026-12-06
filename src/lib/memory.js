/**
 * Project memory: durable, human-readable knowledge an agent accumulates about a
 * project, and that survives across sessions.
 *
 * The problem: an agent rediscovers the same facts every session — which target
 * builds, which header duplicates break UHT, why Live Coding was disabled, what was
 * already tried and abandoned. That rediscovery is the dominant cost of "writing UE
 * code slowly", and it is entirely avoidable.
 *
 * Design constraints that shaped this:
 * - **Stored in the project, tracked by git.** Knowledge is project state, not tool
 *   state: it belongs beside the code and should be reviewable in a diff. `Tools/`
 *   is tracked, `Saved/` is not, so memory lives in `Tools/`.
 * - **Plain Markdown.** A human must be able to read and correct it; a binary or
 *   opaque format would make the memory un-reviewable and therefore untrusted.
 * - **Append-only entries with stable ids.** An agent can add a fact without
 *   rewriting the file, so two sessions cannot silently clobber each other's notes.
 *
 * @module unreal-agentkit/lib/memory
 */

// @ts-check

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'

/** Memory file location inside the project (tracked by git, beside Tools/). */
export const MEMORY_FILE = 'AGENT_MEMORY.md'

/** Kinds of knowledge worth keeping, and what each is for. */
export const MEMORY_KINDS = [
  'convention', // how this project does things
  'pitfall',    // something that breaks, and why
  'decision',   // a choice already made, so it is not re-litigated
  'build',      // how this project builds, and what it needs
  'asset',      // asset or data layout an agent must respect
  'dead-end',   // an approach already tried and abandoned
]

/** Default upper bound on retained entries; callers may raise it. */
export const DEFAULT_MAX_ENTRIES = 400

/**
 * @typedef {object} MemoryEntry
 * @property {string} id Stable identifier, e.g. `M3`.
 * @property {string} kind One of MEMORY_KINDS.
 * @property {string} text The fact.
 * @property {string} [why] Why it matters or how it was learned.
 * @property {string} added ISO date.
 * @property {number} [seq] Numeric order.
 */

/**
 * Path of the memory file.
 * @param {string} projectDir
 * @returns {string}
 */
export function memoryPath(projectDir) {
  return join(projectDir, 'Tools', MEMORY_FILE)
}

/**
 * Read the memory file.
 *
 * The format is a list of entries under a heading per kind, each entry a bullet with
 * a bracketed id. Parsing is tolerant: an entry without an id still loads, because a
 * human editing the file by hand should not break the agent's ability to read it.
 *
 * @param {string} projectDir
 * @returns {{ entries: MemoryEntry[], exists: boolean, path: string }}
 */
export function readMemory(projectDir) {
  const path = memoryPath(projectDir)
  if (!existsSync(path)) return { entries: [], exists: false, path }

  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return { entries: [], exists: false, path }
  }

  /** @type {MemoryEntry[]} */
  const entries = []
  /** @type {string|undefined} */
  let currentKind

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()

    // `## Convention` style headings select the kind for the entries below.
    const heading = /^##\s+(.+)$/.exec(line)
    if (heading !== null) {
      const label = heading[1].trim().toLowerCase()
      currentKind = MEMORY_KINDS.find((kind) => label.startsWith(kind)) ?? 'convention'
      continue
    }

    // `- [M3] fact — why` or `- fact`
    const bullet = /^[-*]\s+(?:\[([A-Za-z0-9_-]+)\]\s*)?(.+)$/.exec(line)
    if (bullet === null) continue

    const id = bullet[1] ?? `M${entries.length + 1}`
    const body = bullet[2].trim()
    if (body.length === 0) continue

    // A trailing em-dash or `--` separates the fact from its rationale.
    const split = /^(.*?)\s+(?:—|--)\s+(.*)$/.exec(body)
    const added = /\((\d{4}-\d{2}-\d{2})\)\s*$/.exec(body)

    // A rendered line may carry several trailing `(YYYY-MM-DD)` markers (a file
    // written by an earlier build). Strip them all, from both halves, so re-reading
    // and re-rendering is idempotent.
    const stripDates = (value) => {
      let current = value.trim()
      for (;;) {
        const next = current.replace(/\s*\(\d{4}-\d{2}-\d{2}\)/g, '').trim()
        if (next === current) return current
        current = next
      }
    }

    entries.push({
      id,
      kind: currentKind ?? 'convention',
      text: stripDates(split?.[1] ?? body),
      ...(split?.[2] === undefined ? {} : { why: stripDates(split[2]) }),
      added: added?.[1] ?? '',
      seq: numericOf(id),
    })
  }

  return { entries, exists: true, path }
}

/**
 * Append entries and rewrite the file grouped by kind.
 *
 * The rewrite is atomic (write beside, then rename) so a crash mid-write cannot
 * leave the memory unreadable.
 *
 * @param {object} options
 * @param {string} projectDir
 * @param {{ kind?: string, text: string, why?: string }[]} additions
 * @returns {{ written: number, path: string, total: number, dropped: number }}
 */
export function appendMemory(options) {
  const path = memoryPath(options.projectDir)
  const existing = readMemory(options.projectDir)
  const today = new Date().toISOString().slice(0, 10)

  /** @type {MemoryEntry[]} */
  const merged = [...existing.entries]
  let nextSeq = merged.reduce((max, entry) => Math.max(max, entry.seq ?? 0), 0) + 1
  let written = 0

  for (const addition of options.additions) {
    const text = addition.text.trim()
    if (text.length === 0) continue
    // Adding the same fact twice is noise, not new knowledge.
    if (merged.some((entry) => entry.text.toLowerCase() === text.toLowerCase())) continue

    merged.push({
      id: `M${nextSeq}`,
      kind: MEMORY_KINDS.includes(addition.kind ?? '') ? (addition.kind ?? 'convention') : 'convention',
      text,
      ...(addition.why === undefined || addition.why.trim().length === 0 ? {} : { why: addition.why.trim() }),
      added: today,
      seq: nextSeq,
    })
    nextSeq += 1
    written += 1
  }

  // Oldest entries go first when the cap is reached: recent knowledge is the more
  // likely to be relevant, and the cap keeps the file readable.
  const maxEntries = Math.max(20, options.maxEntries ?? DEFAULT_MAX_ENTRIES)
  const dropped = Math.max(0, merged.length - maxEntries)
  const kept = dropped > 0 ? merged.slice(dropped) : merged

  const document = renderMemory(kept)
  mkdirSync(join(options.projectDir, 'Tools'), { recursive: true })
  const temp = `${path}.tmp`
  writeFileSync(temp, document, 'utf8')
  renameSync(temp, path)

  return { written, path, total: kept.length, dropped }
}

/**
 * Render entries as a stable, reviewable Markdown document.
 * @param {MemoryEntry[]} entries
 * @returns {string}
 */
export function renderMemory(entries) {
  const lines = [
    '# Agent memory',
    '',
    'Durable facts about this project, kept here so a later session does not have to',
    'rediscover them. Tracked by git: edit or delete an entry freely — a wrong note',
    'costs more than a missing one.',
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
      lines.push(`- [${entry.id}] ${entry.text}${why}${when}`)
    }
    lines.push('')
  }

  return lines.join('\n')
}

/**
 * Format entries for a model to read: compact, grouped, no boilerplate.
 * @param {MemoryEntry[]} entries
 * @param {number} [limit]
 * @returns {string}
 */
export function formatMemoryForModel(entries, limit = 60) {
  if (entries.length === 0) return ''
  const recent = entries.slice(-limit)
  const lines = []
  for (const kind of MEMORY_KINDS) {
    const group = recent.filter((entry) => entry.kind === kind)
    if (group.length === 0) continue
    lines.push(`${kind}:`)
    for (const entry of group) {
      lines.push(`  [${entry.id}] ${entry.text}${entry.why === undefined ? '' : ` — ${entry.why}`}`)
    }
  }
  return lines.join('\n')
}

/**
 * @param {string} id
 * @returns {number}
 */
function numericOf(id) {
  const match = /(\d+)/.exec(id)
  return match === null ? 0 : Number(match[1])
}
