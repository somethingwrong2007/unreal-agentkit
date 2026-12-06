/**
 * `ue_navigate` — replace grep for Unreal C++.
 *
 * Searching Unreal headers by text is unreliable: `GENERATED_BODY()`, `UFUNCTION`, and the
 * `MyModule_API` macro make most hits noise, and confirming one call site can take
 * several files. This tool answers from a structural index instead.
 *
 * The index is syntax-level, not a compiler front end — see `limitations`, which is
 * returned with every answer.
 *
 * @module unreal-agentkit/src/tools/navigate
 */

// @ts-check

import { defineTool } from '../lib/tool-kit.js'
import { inspectUproject } from '../lib/engine.js'
import { buildCppIndex, discoverFiles, limitations } from '../lib/cpp-index.js'
import {
  findDefinition, findReferences, findCallers, findHierarchy, findImpact, readSymbol,
} from '../lib/navigate.js'
import { readCache, writeCache, fingerprintFiles } from '../lib/cache.js'

const DESCRIPTION = 'Navigate Unreal C++ without grep: where a symbol is defined, every place it is used, who calls a '
  + 'function, a class\'s inheritance chain and overrides, and what breaks if a file or class changes. '
  + 'Indexed at syntax level, so macro-generated members are invisible — the limitations field says what was not seen.'

/**
 * Load the index, using the cache when no source file changed.
 * @param {string} projectDir
 * @returns {{ index: any, cacheHit: boolean, drift: boolean }}
 */
export function loadIndex(projectDir) {
  const files = discoverFiles(projectDir).map((file) => file.absolute)
  const fingerprint = fingerprintFiles(files)
  const cached = readCache({ projectDir, name: 'cpp-index', fingerprint })
  if (cached.hit) return { index: cached.data, cacheHit: true, drift: false }

  // A stale entry means files changed since the last build; note it so a caller knows
  // the index was rebuilt rather than reused.
  const previous = readCache({ projectDir, name: 'cpp-index', fingerprint: 'probe' })
  void previous

  const index = buildCppIndex({ projectDir })
  writeCache({ projectDir, name: 'cpp-index', fingerprint, data: index })
  return { index, cacheHit: false, drift: true }
}

/**
 * @param {any} ctx
 */
export function registerNavigateTool(ctx) {
  ctx.tools.register(defineTool({
    name: 'ue_navigate',
    description: DESCRIPTION,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['definition', 'references', 'callers', 'hierarchy', 'impact', 'stats'],
        description: 'definition: where a symbol is declared or defined. references: every use, classified read/write. '
          + 'callers: who calls a function, optionally transitively. hierarchy: inheritance chain and overrides. '
          + 'impact: what must change if a file or class changes. stats: index size and coverage.',
      },
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file; its Source and Plugins are indexed.',
      },
      symbol: {
        type: 'string',
        description: 'For definition and references: a type or function name, optionally Owner::Name.',
      },
      function: {
        type: 'string',
        description: 'For callers: the function name to find callers of.',
      },
      className: {
        type: 'string',
        description: 'For hierarchy and impact: the class name.',
      },
      file: {
        type: 'string',
        description: 'For references and impact: limit to (or analyse) this project-relative path.',
      },
      depth: {
        type: 'number',
        description: 'For callers: 1 returns direct callers only. Maximum 5.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          index: {
            type: 'object',
            additionalProperties: false,
            properties: {
              files: { type: 'integer', required: true },
              types: { type: 'integer', required: true },
              functions: { type: 'integer', required: true },
              callEdges: { type: 'integer', required: true },
              cacheHit: { type: 'boolean', required: true },
            },
          },
          hits: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                kind: { type: 'string', required: true },
                name: { type: 'string', required: true },
                owner: { type: 'string' },
                file: { type: 'string', required: true },
                line: { type: 'integer', required: true },
                signature: { type: 'string' },
                bases: { type: 'array', items: { type: 'string' } },
                isDefinition: { type: 'boolean' },
                isReflected: { type: 'boolean' },
              },
            },
          },
          references: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                file: { type: 'string', required: true },
                line: { type: 'integer', required: true },
                column: { type: 'integer' },
                access: { type: 'string', required: true },
                reflected: { type: 'boolean' },
                context: { type: 'string' },
              },
            },
          },
          callers: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                owner: { type: 'string' },
                file: { type: 'string', required: true },
                line: { type: 'integer', required: true },
                signature: { type: 'string' },
                isDefinition: { type: 'boolean' },
                depth: { type: 'integer' },
              },
            },
          },
          chain: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                file: { type: 'string' },
                line: { type: 'integer' },
                resolved: { type: 'boolean', required: true },
              },
            },
          },
          overrides: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                file: { type: 'string', required: true },
                line: { type: 'integer', required: true },
                signature: { type: 'string' },
              },
            },
          },
          interfaces: { type: 'array', items: { type: 'string' } },
          mustChange: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                file: { type: 'string', required: true },
                reason: { type: 'string', required: true },
              },
            },
          },
          mayChange: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                file: { type: 'string', required: true },
                reason: { type: 'string', required: true },
              },
            },
          },
          unresolved: { type: 'array', items: { type: 'string' } },
          limitations: { type: 'array', items: { type: 'string' } },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderNav(value) }],
    },
    async execute(args) {
      try {
        const project = inspectUproject(args.uprojectPath)
        const { index, cacheHit } = loadIndex(project.projectDir)
        const indexInfo = {
          files: index.counts.files,
          types: index.counts.types,
          functions: index.counts.functions,
          callEdges: index.counts.callEdges,
          cacheHit,
        }
        const common = { success: true, action: args.action, index: indexInfo, limitations: limitations() }

        if (args.action === 'stats') {
          return {
            ...common,
            message: `${index.counts.files} file(s), ${index.counts.types} type(s), `
              + `${index.counts.functions} function(s), ${index.counts.callEdges} call edge(s)`
              + (cacheHit ? ' (cached)' : ' (built now)'),
          }
        }

        if (args.action === 'definition') {
          if (typeof args.symbol !== 'string' || args.symbol.trim().length === 0) {
            return { ...common, success: false, message: 'symbol is required for definition.' }
          }
          const result = findDefinition(index, { symbol: args.symbol })
          return {
            ...common,
            hits: result.hits.map((hit) => ({
              kind: hit.kind,
              name: hit.name,
              ...(hit.owner === undefined ? {} : { owner: hit.owner }),
              file: hit.file,
              line: hit.line,
              ...(hit.signature === undefined ? {} : { signature: hit.signature }),
              ...(hit.bases === undefined ? {} : { bases: hit.bases }),
              ...(hit.isDefinition === undefined ? {} : { isDefinition: hit.isDefinition }),
              ...(hit.isReflected === undefined ? {} : { isReflected: hit.isReflected }),
            })),
            unresolved: result.unresolved,
          }
        }

        if (args.action === 'references') {
          if (typeof args.symbol !== 'string' || args.symbol.trim().length === 0) {
            return { ...common, success: false, message: 'symbol is required for references.' }
          }
          const result = findReferences(index, {
            symbol: args.symbol,
            ...(typeof args.file === 'string' ? { file: args.file } : {}),
          })
          return {
            ...common,
            references: result.references,
            unresolved: [
              ...result.unresolved,
              ...(result.truncated ? ['the scan hit its file limit; narrow with file or a more specific symbol'] : []),
            ],
          }
        }

        if (args.action === 'callers') {
          if (typeof args.function !== 'string' || args.function.trim().length === 0) {
            return { ...common, success: false, message: 'function is required for callers.' }
          }
          const result = findCallers(index, {
            function: args.function,
            ...(args.depth === undefined ? {} : { depth: args.depth }),
          })
          return { ...common, callers: result.callers, unresolved: result.unresolved }
        }

        if (args.action === 'hierarchy') {
          if (typeof args.className !== 'string' || args.className.trim().length === 0) {
            return { ...common, success: false, message: 'className is required for hierarchy.' }
          }
          const result = findHierarchy(index, { className: args.className })
          return {
            ...common,
            chain: result.chain,
            overrides: result.overrides.map((hit) => ({
              name: hit.name,
              file: hit.file,
              line: hit.line,
              ...(hit.signature === undefined ? {} : { signature: hit.signature }),
            })),
            interfaces: result.interfaces,
            unresolved: result.unresolved,
          }
        }

        // impact
        if (
          (typeof args.file !== 'string' || args.file.length === 0)
          && (typeof args.className !== 'string' || args.className.length === 0)
        ) {
          return { ...common, success: false, message: 'impact needs file or className.' }
        }
        const result = findImpact(index, {
          ...(typeof args.file === 'string' && args.file.length > 0 ? { file: args.file } : {}),
          ...(typeof args.className === 'string' && args.className.length > 0 ? { className: args.className } : {}),
        })
        return {
          ...common,
          mustChange: result.mustChange,
          mayChange: result.mayChange,
          unresolved: result.unresolved,
        }
      } catch (error) {
        return {
          success: false,
          action: args.action,
          limitations: limitations(),
          message: error instanceof Error ? error.message : String(error),
        }
      }
    },
  }))
}

/**
 * @param {any} value
 * @returns {string}
 */
function renderNav(value) {
  if (value.success !== true) return `ue_navigate: ${value.message ?? 'failed'}`

  const index = value.index ?? { files: 0, types: 0, functions: 0, callEdges: 0, cacheHit: false }
  const lines = [`${value.action} · index ${index.files}f/${index.types}t/${index.functions}fn`
    + `${index.cacheHit ? ' (cached)' : ' (built)'}`]

  if (value.message !== undefined && value.action === 'stats') lines.push(value.message)

  if ((value.hits ?? []).length > 0) {
    lines.push('')
    for (const hit of value.hits) {
      const label = hit.owner === undefined ? hit.name : `${hit.owner}::${hit.name}`
      const extra = hit.isDefinition === false ? ' (declaration)' : ''
      lines.push(`  ${hit.kind} ${label}${extra} · ${hit.file}:${hit.line}`)
      if (hit.signature !== undefined) lines.push(`      ${hit.signature.slice(0, 160)}`)
      if (hit.bases !== undefined && hit.bases.length > 0) lines.push(`      bases: ${hit.bases.join(', ')}`)
    }
  }

  if ((value.references ?? []).length > 0) {
    /** @type {Map<string, any[]>} */
    const byFile = new Map()
    for (const reference of value.references) {
      const list = byFile.get(reference.file) ?? []
      list.push(reference)
      byFile.set(reference.file, list)
    }
    lines.push('')
    for (const [file, list] of [...byFile.entries()].sort((a, b) => b[1].length - a[1].length)) {
      lines.push(`  ${file} (${list.length})`)
      for (const reference of list.slice(0, 6)) {
        const flags = [reference.access, reference.reflected === true ? 'reflected' : ''].filter(Boolean).join(', ')
        lines.push(`      L${reference.line} [${flags}] ${String(reference.context ?? '').slice(0, 120)}`)
      }
      if (list.length > 6) lines.push(`      … ${list.length - 6} more`)
    }
  }

  if ((value.callers ?? []).length > 0) {
    lines.push('')
    for (const caller of value.callers) {
      const label = caller.owner === undefined ? caller.name : `${caller.owner}::${caller.name}`
      lines.push(`  → ${label} · ${caller.file}:${caller.line}${caller.depth === undefined ? '' : ` (depth ${caller.depth})`}`)
    }
  }

  if ((value.chain ?? []).length > 0) {
    lines.push('')
    lines.push(`  ${value.chain.map((entry) => entry.name + (entry.resolved === false ? ' (external)' : '')).join(' -> ')}`)
    if ((value.interfaces ?? []).length > 0) lines.push(`  interfaces: ${value.interfaces.join(', ')}`)
    if ((value.overrides ?? []).length > 0) {
      lines.push('  overrides:')
      for (const override of value.overrides) lines.push(`      ${override.name} · ${override.file}:${override.line}`)
    }
  }

  if ((value.mustChange ?? []).length > 0 || (value.mayChange ?? []).length > 0) {
    lines.push('')
    lines.push(`  must change: ${(value.mustChange ?? []).length}`)
    for (const entry of (value.mustChange ?? []).slice(0, 15)) lines.push(`      ${entry.file} — ${entry.reason}`)
    if ((value.mustChange ?? []).length > 15) lines.push(`      … ${value.mustChange.length - 15} more`)
    lines.push(`  may change: ${(value.mayChange ?? []).length}`)
    for (const entry of (value.mayChange ?? []).slice(0, 10)) lines.push(`      ${entry.file} — ${entry.reason}`)
    if ((value.mayChange ?? []).length > 10) lines.push(`      … ${value.mayChange.length - 10} more`)
  }

  if ((value.unresolved ?? []).length > 0) {
    lines.push('')
    for (const note of value.unresolved) lines.push(`  note: ${note}`)
  }

  return lines.join('\n')
}