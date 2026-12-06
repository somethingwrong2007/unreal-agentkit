/**
 * `ue_symbols` — show an agent what a UE class actually exposes.
 *
 * An agent reading a UE header sees macro text, not the reflected surface: UHT
 * generates members into `*.generated.h` before compilation, so the header alone
 * under-describes the class. That gap is why models guess specifiers and includes.
 * This tool closes it by reporting the declared surface — parent, every
 * `UPROPERTY`/`UFUNCTION` with its specifiers, the includes to copy, and the owning
 * module — plus a list mode for discovery.
 *
 * @module unreal-agentkit/src/tools/symbols
 */

// @ts-check

import { defineTool } from '../lib/tool-kit.js'
import { slateSlotReference } from '../lib/slate.js'
import { inspectUproject, resolveEngineLayout, readEngineAssociation } from '../lib/engine.js'
import { parseHeader, findTypeDeclarations, listProjectTypes, moduleNameOf } from '../lib/symbols.js'
import { readCache, writeCache, fingerprintFiles } from '../lib/cache.js'
import { listProjectTargets } from '../lib/targets.js'
import { walkProjectHeaders } from '../lib/index-files.js'
import { readFileSync, existsSync } from 'node:fs'
import { relative } from 'node:path'

const DESCRIPTION = 'Report the reflected surface of an Unreal C++ type: parent class, every UPROPERTY/UFUNCTION with '
  + 'its specifiers, the includes to copy, and the owning module. Use it before writing code that extends or calls a '
  + 'class, because UnrealHeaderTool members are not visible by reading the header alone. '
  + 'Also lists every reflected type a project declares.'

/**
 * @param {any} ctx
 * @param {{ configuredEngineRoot?: string }} deps
 */
export function registerSymbolsTool(ctx, deps) {
  ctx.tools.register(defineTool({
    name: 'ue_symbols',
    description: DESCRIPTION,
    parameters: {
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file; its Source and Plugins are searched.',
      },
      name: {
        type: 'string',
        description: 'Type name to describe, for example AMyWeapon or UMyComponent. Omit to list project types.',
      },
      includeEngine: {
        type: 'boolean',
        description: 'Also search engine headers when the type is not in the project. Defaults to true.',
      },
      limit: {
        type: 'number',
        description: 'Maximum types to list, or declarations to consider. Defaults to 200 for list, 8 for lookup.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          found: { type: 'boolean', required: true },
          mode: { type: 'string', required: true },
          name: { type: 'string' },
          kind: { type: 'string' },
          parent: { type: 'string' },
          module: { type: 'string' },
          file: { type: 'string' },
          includes: { type: 'array', items: { type: 'string' } },
          specifiers: { type: 'array', items: { type: 'string' } },
          members: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                type: { type: 'string' },
                note: { type: 'string' },
              },
            },
          },
          properties: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                type: { type: 'string', required: true },
                specifiers: { type: 'array', items: { type: 'string' } },
                line: { type: 'integer' },
              },
            },
          },
          functions: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                type: { type: 'string', required: true },
                specifiers: { type: 'array', items: { type: 'string' } },
                line: { type: 'integer' },
              },
            },
          },
          types: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                module: { type: 'string', required: true },
                file: { type: 'string', required: true },
                memberCount: { type: 'integer', required: true },
              },
            },
          },
          candidates: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                file: { type: 'string', required: true },
                module: { type: 'string', required: true },
                source: { type: 'string', required: true },
              },
            },
          },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderSymbols(value) }],
    },
    async execute(args) {
      // Slate slot types are engine types, not project types: the project index never sees them, and
      // guessing the members from memory is exactly how a wrong Padding arity gets written. The
      // surface below is transcribed from the installed engine headers, and says so.
      if (typeof args.name === 'string' && /^(S[A-Z]\w*)(::FSlot)?$/.test(args.name.trim())) {
        const wanted = args.name.trim()
        const reference = slateSlotReference().find((entry) =>
          entry.widget === wanted || entry.slotType === wanted || `${entry.widget}::FSlot` === wanted)
        if (reference !== undefined) {
          return {
            success: true,
            // `found` and `mode` are required by this tool's schema; a branch that omits them
            // is rejected by the Host before the caller ever sees it.
            found: true,
            mode: 'slot',
            name: wanted,
            kind: 'engine-slot',
            members: reference.members.map((member) => ({
              name: member.name,
              type: member.argument,
              note: member.note,
            })),
            message: `${reference.slotType} (${reference.axis} axis). Transcribed from `
              + 'Engine/Source/Runtime/SlateCore/Public — these are engine members, not project symbols.',
          }
        }
      }

      try {
        const project = inspectUproject(args.uprojectPath)
        const projectDir = project.projectDir

        // ---- list mode ----
        if (args.name === undefined || args.name.trim().length === 0) {
          // The header scan costs about a second and yields the same answer until a
          // file changes, so it is cached against a metadata fingerprint.
          const files = walkProjectHeaders(projectDir)
          const fingerprint = fingerprintFiles(files)
          const cached = readCache({ projectDir, name: 'symbols-list', fingerprint })
          const types = cached.hit
            ? cached.data
            : listProjectTypes({ projectDir, limit: args.limit ?? 200 })
          if (!cached.hit) {
            writeCache({ projectDir, name: 'symbols-list', fingerprint, data: types })
          }
          return {
            success: true,
            found: types.length > 0,
            mode: 'list',
            types: types.map((type) => ({
              name: type.name,
              kind: type.kind,
              module: type.module,
              file: relative(projectDir, type.file).replace(/\\/g, '/'),
              memberCount: type.memberCount,
            })),
            message: types.length === 0
              ? 'No reflected types found. Check that Source/ or Plugins/ contain UCLASS/USTRUCT declarations.'
              : `${types.length} reflected type(s). Pass name to describe one.`,
          }
        }

        // ---- describe mode ----
        const name = args.name.trim()
        let engineRoot = deps.configuredEngineRoot
        if (engineRoot === undefined && args.includeEngine !== false) {
          try {
            engineRoot = resolveEngineLayout({
              configuredRoot: deps.configuredEngineRoot,
              engineAssociation: readEngineAssociation(project.absolute),
            }).engineRoot
          } catch {
            // An unresolvable engine is not fatal: the project is still searchable.
            engineRoot = undefined
          }
        }

        const declarations = findTypeDeclarations({
          projectDir,
          ...(engineRoot === undefined || args.includeEngine === false ? {} : { engineRoot }),
          name,
          limit: args.limit ?? 8,
        })

        if (declarations.length === 0) {
          return {
            success: false,
            found: false,
            mode: 'describe',
            name,
            message: `No declaration found for ${name}. It may be a Blueprint-generated class, a macro-defined type, `
              + 'or live outside the searched roots. Try the unqualified name or list the project types.',
          }
        }

        const primary = declarations[0]
        const types = parseHeader(primary.file)
        const type = types.find((entry) => entry.name === name || entry.name === name.replace(/^[UA]/, ''))
          ?? types[0]

        if (type === undefined) {
          return {
            success: false,
            found: false,
            mode: 'describe',
            name,
            message: `Found ${primary.file} but it declares no reflected type matching ${name}.`,
          }
        }

        return {
          success: true,
          found: true,
          mode: 'describe',
          name: type.name,
          kind: type.kind,
          ...(type.parent === undefined ? {} : { parent: type.parent }),
          module: moduleNameOf(primary.file),
          file: relative(projectDir, primary.file).replace(/\\/g, '/'),
          includes: type.includes,
          specifiers: type.specifiers,
          properties: type.members
            .filter((member) => member.kind === 'property')
            .map((member) => ({
              name: member.name,
              type: member.type,
              specifiers: member.specifiers,
              line: member.line,
            })),
          functions: type.members
            .filter((member) => member.kind === 'function')
            .map((member) => ({
              name: member.name,
              type: member.type,
              specifiers: member.specifiers,
              line: member.line,
            })),
          candidates: declarations.map((entry) => ({
            file: relative(projectDir, entry.file).replace(/\\/g, '/'),
            module: entry.module,
            source: entry.source,
          })),
        }
      } catch (error) {
        return {
          success: false,
          found: false,
          mode: 'error',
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
function renderSymbols(value) {
  if (!value.success) return `ue_symbols: ${value.message ?? 'failed'}`

  if (value.mode === 'list') {
    const lines = [value.message ?? '']
    for (const type of value.types ?? []) {
      lines.push(`  ${type.name} · ${type.kind} · ${type.module} · ${type.memberCount} member(s) · ${type.file}`)
    }
    return lines.join('\n')
  }

  const lines = []
  lines.push(`${value.kind} ${value.name}${value.parent === undefined ? '' : ` : public ${value.parent}`}`)
  lines.push(`  module: ${value.module}`)
  lines.push(`  file:   ${value.file}`)
  if ((value.specifiers ?? []).length > 0) lines.push(`  specifiers: ${value.specifiers.join(', ')}`)

  const includes = (value.includes ?? []).filter((/** @type {string} */ inc) => !inc.endsWith('.generated.h'))
  if (includes.length > 0) {
    lines.push('')
    lines.push('includes:')
    for (const inc of includes) lines.push(`  #include "${inc}"`)
  }

  if ((value.properties ?? []).length > 0) {
    lines.push('')
    lines.push('UPROPERTY:')
    for (const prop of value.properties) {
      lines.push(`  ${prop.type} ${prop.name}   [${prop.specifiers.join(', ')}]`)
    }
  }
  if ((value.functions ?? []).length > 0) {
    lines.push('')
    lines.push('UFUNCTION:')
    for (const fn of value.functions) {
      lines.push(`  ${fn.type.replace(/\s+/g, ' ')}   [${fn.specifiers.join(', ')}]`)
    }
  }
  if ((value.candidates ?? []).length > 1) {
    lines.push('')
    lines.push('other declarations:')
    for (const candidate of value.candidates.slice(1)) lines.push(`  ${candidate.source}: ${candidate.file}`)
  }
  return lines.join('\n')
}
