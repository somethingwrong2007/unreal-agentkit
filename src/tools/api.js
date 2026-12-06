/**
 * `ue_api` — look up an engine API you are about to write against.
 *
 * The engine is too large to index and too easy to misremember. This answers the narrow question an
 * agent actually has while writing: *what is the exact signature, where is it declared, and what does
 * its comment warn about?* — for the modules this project depends on, resolved on demand.
 *
 * A confident wrong answer is the failure mode to avoid, so the tool distinguishes three outcomes:
 * a declaration with its file and line, "the owner has no such member", and "not found in the
 * dependency set". Silence is never presented as absence.
 *
 * @module unreal-agentkit/src/tools/api
 */

// @ts-check

import { defineTool } from '../lib/tool-kit.js'
import { inspectUproject, resolveEngineLayout, readEngineAssociation } from '../lib/engine.js'
import { resolveModuleDirs, findType, findMember, searchDeclarations } from '../lib/engine-api.js'
import { loadIndex } from './navigate.js'

const DESCRIPTION = 'Look up an Unreal engine API before writing against it: the exact signature, the header that '
  + 'declares it, the module to depend on, and the doc comment (which often states the caveat the signature hides). '
  + 'Also answers "this type has no such member" explicitly, instead of staying silent. Searches the modules this '
  + 'project depends on, then the engine at large.'

/** Modules every project can include, whatever its Build.cs says. */
const BASELINE_MODULES = ['Core', 'CoreUObject', 'Engine']

/**
 * @param {any} ctx
 * @param {{ engineRoot?: string }} [deps] The engine this plugin resolved at activation.
 */
export function registerApiTool(ctx, deps = {}) {
  ctx.tools.register(defineTool({
    name: 'ue_api',
    description: DESCRIPTION,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['symbol', 'member', 'search'],
        description: 'symbol: a type or namespace by name (FSlateApplication, ERawImageFormat). '
          + 'member: one member of one type (owner + member) — the only way to get the overloads right. '
          + 'search: a keyword scan over declaration lines, for when you know what you need but not its name.',
      },
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file: its Build.cs dependencies decide which modules are '
          + 'searched first.',
      },
      symbol: {
        type: 'string',
        description: 'For symbol: the type or namespace name.',
      },
      owner: {
        type: 'string',
        description: 'For member: the type that declares it, e.g. FSlateApplication.',
      },
      member: {
        type: 'string',
        description: 'For member: the function or field name, e.g. TakeScreenshot.',
      },
      query: {
        type: 'string',
        description: 'For search: a word or phrase expected in a declaration, e.g. "decode png".',
      },
      limit: {
        type: 'number',
        description: 'Maximum declarations to return. Defaults to 8.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          query: { type: 'string' },
          modules: { type: 'array', items: { type: 'string' } },
          hits: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                kind: { type: 'string', required: true },
                name: { type: 'string', required: true },
                declaration: { type: 'string', required: true },
                header: { type: 'string', required: true, description: 'The include path to paste: relative to the module Public dir.' },
                file: { type: 'string', description: 'Absolute path, for opening the header.' },
                module: { type: 'string' },
                line: { type: 'integer' },
                doc: { type: 'string' },
              },
            },
          },
          scanned: { type: 'integer' },
          truncated: { type: 'boolean' },
          unresolved: { type: 'array', items: { type: 'string' } },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderApi(value) }],
    },
    async execute(args) {
      try {
        const project = inspectUproject(args.uprojectPath)

        // Resolve per project, the way ue_compile does: at plugin activation there may be no project yet,
        // and a project's EngineAssociation is the authority on which install its headers come from.
        /** @type {string} */
        let engineRoot
        try {
          const layout = resolveEngineLayout({
            configuredRoot: deps.engineRoot,
            engineAssociation: readEngineAssociation(project.absolute),
          })
          engineRoot = layout.engineRoot
        } catch (error) {
          return failure(args.action, `the engine could not be located for this project: `
            + `${error instanceof Error ? error.message : String(error)}`)
        }

        // The module set shapes both cost and relevance: a project depends on a few dozen modules out of
        // several hundred, and a symbol from one it does not include will not compile anyway.
        const modules = projectModules(project.projectDir)
        const dirs = resolveModuleDirs({ engineRoot, modules })

        if (args.action === 'symbol') {
          if (typeof args.symbol !== 'string' || args.symbol.trim().length === 0) {
            return failure(args.action, 'symbol is required for the symbol action')
          }
          const result = findType({ engineRoot, dirs, name: args.symbol.trim() })
          const hits = result.hits.slice(0, args.limit ?? 8)
          return {
            success: hits.length > 0,
            action: 'symbol',
            query: args.symbol.trim(),
            modules,
            hits,
            scanned: result.scanned,
            truncated: false,
            unresolved: hits.length > 0
              ? []
              : [`${args.symbol.trim()} was not found in the modules this project depends on, nor in the engine `
                + 'sources. It may belong to a module not listed in any Build.cs, or be generated by a macro.'],
          }
        }

        if (args.action === 'member') {
          if (typeof args.owner !== 'string' || args.owner.trim().length === 0
            || typeof args.member !== 'string' || args.member.trim().length === 0) {
            return failure(args.action, 'owner and member are both required for the member action')
          }
          const result = findMember({ engineRoot, dirs, owner: args.owner.trim(), member: args.member.trim() })
          const unresolved = []
          if (result.unresolvedOwner === true) {
            unresolved.push(`${args.owner.trim()} itself was not found, so its members cannot be listed.`)
          } else if (result.notFoundOnOwner === true) {
            // The most valuable answer this tool gives: the member does not exist.
            unresolved.push(`${args.owner.trim()} declares no member named ${args.member.trim()} in its own header. `
              + 'Check the spelling, or search with action:search if the name is approximate.')
          }
          return {
            success: result.hits.length > 0,
            action: 'member',
            query: `${args.owner.trim()}::${args.member.trim()}`,
            modules,
            hits: result.hits.slice(0, args.limit ?? 8),
            scanned: result.scanned,
            truncated: false,
            unresolved,
          }
        }

        // search
        if (typeof args.query !== 'string' || args.query.trim().length === 0) {
          return failure(args.action, 'query is required for the search action')
        }
        const words = args.query.trim().split(/\s+/).filter((word) => word.length > 2)
        const pattern = new RegExp(words.map((word) => escapeRegExp(word)).join('.*?'), 'i')
        const result = searchDeclarations({ dirs, pattern, limit: args.limit ?? 8 })
        return {
          success: result.hits.length > 0,
          action: 'search',
          query: args.query.trim(),
          modules,
          hits: result.hits,
          scanned: result.scanned,
          truncated: result.truncated,
          unresolved: result.hits.length === 0
            ? ['no declaration line matched those words in the dependency modules. Search a wider phrase, or '
              + 'try action:symbol if you know the type name.']
            : [],
        }
      } catch (error) {
        return failure(args.action, error instanceof Error ? error.message : String(error))
      }
    },
  }))
}

/**
 * The modules a project can see: everything its Build.cs files depend on, plus the baseline.
 *
 * @param {string} projectDir
 * @returns {string[]}
 */
function projectModules(projectDir) {
  /** @type {Set<string>} */
  const modules = new Set(BASELINE_MODULES)
  try {
    const { index } = loadIndex(projectDir)
    for (const deps of Object.values(index.moduleDeps ?? {})) {
      for (const name of deps.public ?? []) modules.add(name)
      for (const name of deps.private ?? []) modules.add(name)
    }
  } catch {
    // A project whose index cannot be built still gets the baseline modules.
  }
  return [...modules].sort()
}

/**
 * @param {string} action
 * @param {string} message
 * @returns {any}
 */
function failure(action, message) {
  return {
    success: false,
    action,
    modules: [],
    hits: [],
    scanned: 0,
    truncated: false,
    unresolved: [message],
    message,
  }
}

/**
 * @param {any} value
 * @returns {string}
 */
function renderApi(value) {
  if (value.hits.length === 0) {
    const lines = [`ue_api ${value.action}${value.query === undefined ? '' : ` · ${value.query}`} · not found`]
    for (const note of value.unresolved ?? []) lines.push(`  ${note}`)
    if (value.scanned > 0) lines.push(`  scanned ${value.scanned} header(s)`)
    return lines.join('\n')
  }

  const lines = [`ue_api ${value.action} · ${value.query} · ${value.hits.length} hit(s)`
    + ` (searched ${value.modules.length} module(s))`]
  for (const hit of value.hits) {
    lines.push('')
    lines.push(`  ${hit.kind} ${hit.name} · ${hit.header}:${hit.line}${hit.module === '' ? '' : ` [${hit.module}]`}`)
    lines.push(`    ${hit.declaration}`)
    if (hit.doc !== undefined && hit.doc.length > 0) {
      // The comment is where the engine states the caveat the signature hides.
      for (const line of wrap(hit.doc, 110)) lines.push(`    // ${line}`)
    }
  }
  if (value.truncated === true) lines.push('\n  (the scan hit its budget; narrow the query)')
  return lines.join('\n')
}

/**
 * @param {string} text
 * @param {number} width
 * @returns {string[]}
 */
function wrap(text, width) {
  /** @type {string[]} */
  const out = []
  let current = ''
  for (const word of text.split(/\s+/)) {
    if (current.length === 0) {
      current = word
      continue
    }
    if (current.length + word.length + 1 > width) {
      out.push(current)
      current = word
      continue
    }
    current = `${current} ${word}`
  }
  if (current.length > 0) out.push(current)
  return out
}

/**
 * @param {string} value
 * @returns {string}
 */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}