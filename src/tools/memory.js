/**
 * `ue_memory` — durable project knowledge, layered so it stays readable.
 *
 * Two files, because they answer different questions:
 *
 * - **Hot** (`Memory/AGENT_HOT.md`) — a short constitution, always injected. It also carries
 *   the routing rule that tells an agent which cold file exists.
 * - **Cold** (`Memory/modules/<Module>.md`) — the details, read when that module is the one
 *   being changed.
 *
 * A single file had one failure mode that grows without bound: every fact in every session's
 * prompt, until the memory stops fitting and stops being read.
 *
 * Entries may record the file they were learned from. When that file changes, the entry is
 * reported as **possibly stale** rather than trusted — knowledge that outlived the code it
 * describes is the expensive kind of wrong.
 *
 * @module unreal-agentkit/src/tools/memory
 */

// @ts-check

import { defineTool } from '../lib/tool-kit.js'
import { inspectUproject } from '../lib/engine.js'
import {
  MEMORY_KINDS, DEFAULT_HOT_LIMIT, DEFAULT_COLD_LIMIT,
  hotPath, modulePath, readMemoryFile, appendMemoryFile, readHot,
  withStaleness, formatEntries, routingHint, listMemoryModules,
} from '../lib/memory-layers.js'
import { relative } from 'node:path'

const DESCRIPTION = 'Record and recall durable facts about this Unreal project. Hot memory (Memory/AGENT_HOT.md) is '
  + 'always injected and holds the rules an agent must not miss; per-module cold memory (Memory/modules/<Module>.md) '
  + 'is read when that module is being changed. Entries may record their source file; when it changes the entry is '
  + 'reported as possibly stale.'

/**
 * @param {any} ctx
 */
export function registerMemoryTool(ctx) {
  ctx.tools.register(defineTool({
    name: 'ue_memory',
    description: DESCRIPTION,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['recall', 'remember', 'modules'],
        description: 'recall: read the hot file, or one module file when module is given. '
          + 'remember: append facts to the hot file, or to a module when module is given. '
          + 'modules: list the cold files that exist.',
      },
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file.',
      },
      module: {
        type: 'string',
        description: 'Read or write the cold file for this module instead of the hot file.',
      },
      kind: {
        type: 'string',
        enum: MEMORY_KINDS,
        description: 'For remember: what kind of knowledge this is. Defaults to convention.',
      },
      text: {
        type: 'string',
        description: 'For remember: the fact, stated so a later session can act on it.',
      },
      why: {
        type: 'string',
        description: 'For remember: why it matters or how it was learned.',
      },
      sourceFile: {
        type: 'string',
        description: 'For remember: the project-relative file this fact came from. Used later to report the entry '
          + 'as possibly stale when that file changes.',
      },
      entries: {
        type: 'array',
        description: 'For remember: several facts at once, each with kind/text/why/sourceFile.',
        items: {
          type: 'object',
          additionalProperties: true,
          properties: {
            kind: { type: 'string', enum: MEMORY_KINDS },
            text: { type: 'string', required: true },
            why: { type: 'string' },
            sourceFile: { type: 'string' },
          },
        },
      },
      limit: {
        type: 'number',
        description: 'For recall: how many recent entries to return. Defaults to 60.',
      },
      maxEntries: {
        type: 'number',
        description: 'For remember: cap on retained entries in that file, oldest dropped first.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          layer: { type: 'string' },
          module: { type: 'string' },
          exists: { type: 'boolean' },
          path: { type: 'string' },
          migratedFrom: { type: 'string' },
          total: { type: 'integer' },
          written: { type: 'integer' },
          dropped: { type: 'integer' },
          staleCount: { type: 'integer' },
          entries: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                text: { type: 'string', required: true },
                why: { type: 'string' },
                added: { type: 'string' },
                sourceFile: { type: 'string' },
                stale: { type: 'boolean' },
              },
            },
          },
          modules: { type: 'array', items: { type: 'string' } },
          routing: { type: 'string' },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderMemory(value) }],
    },
    async execute(args) {
      try {
        const project = inspectUproject(args.uprojectPath)
        const projectDir = project.projectDir

        if (args.action === 'modules') {
          const modules = listMemoryModules(projectDir)
          return {
            success: true,
            action: 'modules',
            modules,
            routing: routingHint(projectDir),
            message: modules.length === 0
              ? 'No per-module memory yet. Write one with action:remember module:<name>.'
              : `${modules.length} module file(s).`,
          }
        }

        const module = typeof args.module === 'string' && args.module.trim().length > 0
          ? args.module.trim()
          : undefined
        const layer = module === undefined ? 'hot' : 'module'
        const file = module === undefined ? hotPath(projectDir) : modulePath(projectDir, module)

        if (args.action === 'recall') {
          const read = module === undefined
            ? readHot(projectDir)
            : (() => {
              const direct = readMemoryFile(file)
              return { ...direct, path: file }
            })()

          const entries = withStaleness(projectDir, read.entries)
          const limit = args.limit ?? 60
          const visible = entries.slice(-limit)

          return {
            success: true,
            action: 'recall',
            layer,
            ...(module === undefined ? {} : { module }),
            exists: read.exists,
            path: relative(projectDir, read.path).replace(/\\/g, '/'),
            ...('migratedFrom' in read && typeof read.migratedFrom === 'string'
              ? { migratedFrom: relative(projectDir, read.migratedFrom).replace(/\\/g, '/') }
              : {}),
            total: read.entries.length,
            staleCount: entries.filter((entry) => entry.stale === true).length,
            entries: visible.map((entry) => ({
              id: entry.id,
              kind: entry.kind,
              text: entry.text,
              ...(entry.why === undefined ? {} : { why: entry.why }),
              ...(entry.added.length === 0 ? {} : { added: entry.added }),
              ...(entry.sourceFile === undefined ? {} : { sourceFile: entry.sourceFile }),
              ...(entry.stale === true ? { stale: true } : {}),
            })),
            routing: module === undefined ? routingHint(projectDir) : '',
            ...(read.entries.length === 0
              ? {
                message: module === undefined
                  ? 'Hot memory is empty. Record the rules an agent must not miss with action:remember.'
                  : `No memory for module ${module} yet.`,
              }
              : {}),
          }
        }

        // remember
        /** @type {{ kind?: string, text: string, why?: string, sourceFile?: string }[]} */
        const additions = []
        if (Array.isArray(args.entries)) {
          for (const entry of args.entries) {
            if (entry === null || typeof entry !== 'object') continue
            if (typeof entry.text !== 'string') continue
            additions.push({
              ...(typeof entry.kind === 'string' ? { kind: entry.kind } : {}),
              text: entry.text,
              ...(typeof entry.why === 'string' ? { why: entry.why } : {}),
              ...(typeof entry.sourceFile === 'string' ? { sourceFile: entry.sourceFile } : {}),
            })
          }
        }
        if (typeof args.text === 'string' && args.text.trim().length > 0) {
          additions.push({
            ...(args.kind === undefined ? {} : { kind: args.kind }),
            text: args.text,
            ...(args.why === undefined ? {} : { why: args.why }),
            ...(args.sourceFile === undefined ? {} : { sourceFile: args.sourceFile }),
          })
        }

        if (additions.length === 0) {
          return {
            success: false,
            action: 'remember',
            layer,
            ...(module === undefined ? {} : { module }),
            path: relative(projectDir, file).replace(/\\/g, '/'),
            written: 0,
            message: 'Nothing to remember: pass text or entries.',
          }
        }

        const result = appendMemoryFile({
          file,
          additions,
          projectDir,
          title: module === undefined ? 'Agent hot memory' : `${module} module memory`,
          limit: args.maxEntries ?? (module === undefined ? DEFAULT_HOT_LIMIT : DEFAULT_COLD_LIMIT),
        })

        return {
          success: true,
          action: 'remember',
          layer,
          ...(module === undefined ? {} : { module }),
          exists: true,
          path: relative(projectDir, file).replace(/\\/g, '/'),
          total: result.total,
          written: result.written,
          dropped: result.dropped,
          message: result.written === 0
            ? 'All of those facts were already recorded.'
            : `Recorded ${result.written} fact(s) in the ${layer} layer; ${result.total} total.`,
        }
      } catch (error) {
        return {
          success: false,
          action: args.action,
          written: 0,
          message: error instanceof Error ? error.message : String(error),
        }
      }
    },
  }))
}

/**
 * The text injected into a session's prompt: the hot file, plus the routing rule.
 *
 * @param {string} projectDir
 * @param {number} [limit]
 * @returns {string}
 */
export function memoryForPrompt(projectDir, limit = 40) {
  const hot = readHot(projectDir)
  const entries = withStaleness(projectDir, hot.entries)
  const formatted = formatEntries(entries, limit)
  if (formatted.length === 0) return ''

  const stale = entries.filter((entry) => entry.stale === true).length
  const routing = routingHint(projectDir)

  return [
    formatted,
    ...(stale > 0
      ? ['', `${stale} entr(y/ies) are marked possibly stale: their source file changed. Confirm before relying on them.`]
      : []),
    ...(routing.length > 0 ? ['', routing] : []),
  ].join('\n')
}

/**
 * @param {any} value
 * @returns {string}
 */
function renderMemory(value) {
  if (value.success !== true) return `ue_memory ${value.action}: ${value.message ?? 'failed'}`

  if (value.action === 'modules') {
    const lines = [value.message ?? '']
    for (const module of value.modules ?? []) lines.push(`  ${module}`)
    if (value.routing !== undefined && value.routing.length > 0) lines.push(value.routing)
    return lines.join('\n')
  }

  if (value.action === 'remember') return value.message ?? 'Recorded.'

  if ((value.entries ?? []).length === 0) {
    return value.message ?? `No memory at ${value.path}`
  }

  const layer = value.layer === 'module' ? `module ${value.module}` : 'hot'
  const lines = [`${value.total} fact(s) in ${value.path} (${layer})`
    + `${value.staleCount > 0 ? ` · ${value.staleCount} possibly stale` : ''}`]

  /** @type {string|undefined} */
  let lastKind
  for (const entry of value.entries) {
    if (entry.kind !== lastKind) {
      lines.push('')
      lines.push(`${entry.kind}:`)
      lastKind = entry.kind
    }
    const why = entry.why === undefined ? '' : ` — ${entry.why}`
    const stale = entry.stale === true ? ' [possibly stale]' : ''
    lines.push(`  [${entry.id}] ${entry.text}${why}${stale}`)
  }
  if (value.routing !== undefined && value.routing.length > 0) {
    lines.push('')
    lines.push(value.routing)
  }
  return lines.join('\n')
}