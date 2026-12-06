/**
 * `ue_read_symbol` — read what a change needs, not the whole file.
 *
 * To change one function an agent needs that function, and the signatures of who calls it.
 * Reading a three-thousand-line file for one of them is most of the context cost of an
 * edit, so this returns the definition body plus caller signatures, never the callers'
 * bodies.
 *
 * @module unreal-agentkit/src/tools/read-symbol
 */

// @ts-check

import { defineTool } from '../lib/tool-kit.js'
import { inspectUproject } from '../lib/engine.js'
import { limitations } from '../lib/cpp-index.js'
import { readSymbol } from '../lib/navigate.js'
import { loadIndex } from './navigate.js'

const DESCRIPTION = 'Return one symbol\'s definition body plus the signatures of its direct callers, without the rest '
  + 'of the file. Use it before changing a function: you get what the change affects, at a fraction of reading '
  + 'the whole file.'

/**
 * @param {any} ctx
 */
export function registerReadSymbolTool(ctx) {
  ctx.tools.register(defineTool({
    name: 'ue_read_symbol',
    description: DESCRIPTION,
    parameters: {
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file.',
      },
      symbol: {
        type: 'string',
        required: true,
        description: 'Function name, optionally Owner::Name.',
      },
      maxBodyLines: {
        type: 'number',
        description: 'Maximum body lines to return. Defaults to 120; a longer body is truncated and says so.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          found: { type: 'boolean', required: true },
          name: { type: 'string' },
          owner: { type: 'string' },
          signature: { type: 'string' },
          file: { type: 'string' },
          line: { type: 'integer' },
          endLine: { type: 'integer' },
          isReflected: { type: 'boolean' },
          calls: { type: 'array', items: { type: 'string' } },
          body: { type: 'string' },
          truncated: { type: 'boolean' },
          callerSignatures: {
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
              },
            },
          },
          unresolved: { type: 'array', items: { type: 'string' } },
          limitations: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderSymbolRead(value) }],
    },
    async execute(args) {
      try {
        const project = inspectUproject(args.uprojectPath)
        const { index } = loadIndex(project.projectDir)
        const result = readSymbol(index, {
          symbol: args.symbol,
          ...(args.maxBodyLines === undefined ? {} : { maxBodyLines: args.maxBodyLines }),
        })

        if (result.found !== true) {
          return {
            success: false,
            found: false,
            callerSignatures: [],
            unresolved: result.unresolved,
            limitations: limitations(),
          }
        }

        const symbol = result.symbol
        return {
          success: true,
          found: true,
          name: symbol.name,
          ...(symbol.owner === undefined ? {} : { owner: symbol.owner }),
          signature: symbol.signature,
          file: symbol.file,
          line: symbol.line,
          ...(symbol.endLine === undefined ? {} : { endLine: symbol.endLine }),
          isReflected: symbol.isReflected,
          calls: symbol.calls,
          body: result.body,
          truncated: result.truncated === true,
          callerSignatures: result.callerSignatures,
          unresolved: result.unresolved,
          limitations: limitations(),
        }
      } catch (error) {
        return {
          success: false,
          found: false,
          callerSignatures: [],
          unresolved: [error instanceof Error ? error.message : String(error)],
          limitations: limitations(),
        }
      }
    },
  }))
}

/**
 * @param {any} value
 * @returns {string}
 */
function renderSymbolRead(value) {
  if (value.found !== true) {
    const head = value.unresolved ?? ['symbol not found']
    return head.map((note) => `ue_read_symbol: ${note}`).join('\n')
  }

  const label = value.owner === undefined ? value.name : `${value.owner}::${value.name}`
  const lines = [
    `${label} · ${value.file}:${value.line}${value.endLine === undefined ? '' : `-${value.endLine}`}`
      + (value.isReflected === true ? ' · reflected' : ''),
    `  ${value.signature}`,
  ]

  if ((value.calls ?? []).length > 0) lines.push(`  calls: ${value.calls.join(', ')}`)
  if (value.body !== undefined && value.body.length > 0) {
    lines.push('')
    lines.push(value.body)
    if (value.truncated === true) lines.push('… (body truncated)')
  }

  if ((value.callerSignatures ?? []).length > 0) {
    lines.push('')
    lines.push(`callers (${value.callerSignatures.length}):`)
    for (const caller of value.callerSignatures) {
      const callerLabel = caller.owner === undefined ? caller.name : `${caller.owner}::${caller.name}`
      lines.push(`  ${callerLabel} · ${caller.file}:${caller.line}`)
      if (caller.signature !== undefined) lines.push(`      ${caller.signature.slice(0, 140)}`)
    }
  } else {
    lines.push('')
    lines.push('callers: none found in the indexed sources (may be called from engine, Blueprint, or a macro)')
  }

  return lines.join('\n')
}