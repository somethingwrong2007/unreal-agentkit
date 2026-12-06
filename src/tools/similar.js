/**
 * `ue_similar` — find how this project already solved something.
 *
 * An agent that has no example invents an implementation, compiles it, and only then
 * learns it breaks a project convention. This tool supplies the example first: it
 * ranks the project's own reflected types against what the caller is trying to build
 * and returns the matches with the reason each one matched.
 *
 * @module unreal-agentkit/src/tools/similar
 */

// @ts-check

import { defineTool } from '../lib/tool-kit.js'
import { inspectUproject } from '../lib/engine.js'
import { buildIndex, searchSimilar, excerptOf, searchFunctions, searchSlatePriorArt } from '../lib/similar.js'
import { loadIndex } from './navigate.js'
import { readCache, writeCache, fingerprintFiles } from '../lib/cache.js'
import { walkProjectHeaders } from '../lib/index-files.js'
import { relative } from 'node:path'

const DESCRIPTION = 'Find prior art in this Unreal project: which existing classes already solve a similar problem. '
  + 'Ranks reflected types by base class, specifiers, member names and free text, and explains why each matched. '
  + 'Use it before implementing a mechanic that may already have a convention here.'

/**
 * @param {any} ctx
 */
export function registerSimilarTool(ctx) {
  ctx.tools.register(defineTool({
    name: 'ue_similar',
    description: DESCRIPTION,
    parameters: {
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file; its Source and Plugins are searched.',
      },
      query: {
        type: 'string',
        description: 'Free text describing what you are building, for example "component that ticks and draws debug".',
      },
      parent: {
        type: 'string',
        description: 'Only consider types deriving from this class, for example AActor or UActorComponent.',
      },
      specifier: {
        type: 'string',
        description: 'Only consider types carrying this UCLASS specifier, for example Blueprintable.',
      },
      member: {
        type: 'string',
        description: 'Only consider types declaring a member with this exact name.',
      },
      includeExcerpt: {
        type: 'boolean',
        description: 'Include a short body excerpt of the best match. Defaults to false.',
      },
      limit: {
        type: 'number',
        description: 'Maximum matches to return. Defaults to 10.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          indexed: { type: 'integer', required: true },
          slatePriorArt: {
            type: 'array',
            description: 'Existing Slate layouts that build something similar, ranked by the vocabulary they '
              + 'use rather than by type name. Empty on a project with no Slate.',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                file: { type: 'string', required: true },
                score: { type: 'integer', required: true },
                reasons: { type: 'array', items: { type: 'string' } },
                widgets: { type: 'array', items: { type: 'string' } },
                slots: { type: 'array', items: { type: 'string' } },
                lines: { type: 'integer' },
              },
            },
          },
          matches: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                parent: { type: 'string' },
                module: { type: 'string', required: true },
                file: { type: 'string', required: true },
                score: { type: 'integer', required: true },
                reasons: { type: 'array', items: { type: 'string' } },
                excerpt: { type: 'string' },
              },
            },
          },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderSimilar(value) }],
    },
    async execute(args) {
      try {
        const project = inspectUproject(args.uprojectPath)
        // The index is rebuilt only when a header's metadata changes; repeated
        // searches in one session are then effectively free.
        const files = walkProjectHeaders(project.projectDir)
        const fingerprint = fingerprintFiles(files)
        const cached = readCache({ projectDir: project.projectDir, name: 'similar-index', fingerprint })
        const units = cached.hit
          ? cached.data
          : buildIndex({ projectDir: project.projectDir })
        if (!cached.hit) {
          writeCache({ projectDir: project.projectDir, name: 'similar-index', fingerprint, data: units })
        }
        const hasFilter = (args.query !== undefined && args.query.trim().length > 0)
          || args.parent !== undefined
          || args.specifier !== undefined
          || args.member !== undefined

        if (!hasFilter) {
          return {
            success: false,
            indexed: units.length,
            matches: [],
            message: 'Give at least one of query, parent, specifier or member so the search has something to rank on.',
          }
        }

        const ranked = searchSimilar(units, {
          query: args.query,
          parent: args.parent,
          specifier: args.specifier,
          member: args.member,
          limit: args.limit ?? 10,
        })

        // Declarations miss the most useful precedent: how another class implemented it.
        // The C++ index is already cached, so searching definitions costs nothing extra.
        const { index: cppIndex } = loadIndex(project.projectDir)
        const functionHits = searchFunctions(cppIndex, {
          ...(args.query === undefined ? {} : { query: args.query }),
          ...(args.member === undefined ? {} : { member: args.member }),
          limit: args.limit ?? 10,
        })
        const declarationMatches = ranked.map(({ unit, score, reasons }, index) => ({
          name: unit.name,
          kind: unit.kind,
          ...(unit.parent === undefined ? {} : { parent: unit.parent }),
          module: unit.module,
          file: relative(project.projectDir, unit.file).replace(/\\/g, '/'),
          score,
          reasons,
          // Only the best match gets an excerpt by default: it is the one the caller
          // will read, and the body costs tokens.
          ...(args.includeExcerpt === true && index === 0 ? { excerpt: excerptOf(unit, { maxLines: 40 }) } : {}),
        }))

        // Definitions are ranked separately and merged, keeping the best of both.
        const definitionMatches = functionHits.map(({ unit, score, reasons }) => ({
          name: unit.name,
          kind: 'function',
          module: unit.file.split('/').slice(0, 3).join('/'),
          file: unit.file,
          score,
          reasons: [...reasons, `${unit.lineCount} line(s)`],
        }))
        // A layout is recognised by the Slate vocabulary it uses, not by its type name, so these
        // are ranked separately and given their own field instead of being mixed into the pile.
        const slatePriorArt = searchSlatePriorArt(cppIndex, {
          ...(args.query === undefined ? {} : { query: args.query }),
          limit: args.limit ?? 10,
        }).map(({ unit, score, reasons, slate }) => ({
          name: unit.name,
          file: unit.file,
          score,
          reasons,
          widgets: slate.widgets,
          slots: slate.slots,
          lines: unit.lineCount,
        }))

        const matches = [...declarationMatches, ...definitionMatches]
          .sort((a, b) => b.score - a.score)
          .slice(0, args.limit ?? 10)

        return {
          success: true,
          ...(slatePriorArt.length === 0 ? {} : { slatePriorArt }),
          indexed: units.length,
          matches,
          message: matches.length === 0
            ? `No prior art found among ${units.length} reflected type(s). The project may not have solved this yet.`
            : `${matches.length} match(es) among ${units.length} reflected type(s).`,
        }
      } catch (error) {
        return {
          success: false,
          indexed: 0,
          matches: [],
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
function renderSimilar(value) {
  if (!value.success) return `ue_similar: ${value.message ?? 'failed'}`
  const lines = [value.message ?? '']
  for (const match of value.matches ?? []) {
    const parent = match.parent === undefined ? '' : ` : ${match.parent}`
    lines.push(`  [${match.score}] ${match.name}${parent} · ${match.module} · ${match.file}`)
    if ((match.reasons ?? []).length > 0) lines.push(`        why: ${match.reasons.join('; ')}`)
    if (match.excerpt !== undefined) {
      lines.push('')
      lines.push(match.excerpt.split('\n').map((line) => `        ${line}`).join('\n'))
    }
  }
  return lines.join('\n')
}
