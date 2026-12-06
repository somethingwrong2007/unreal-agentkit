/**
 * `ue_project` — one call that answers "what am I looking at".
 *
 * An agent starting work on an unfamiliar project has to ask several questions
 * before it can write a line: what are the modules and targets, how does it build,
 * what engine, what is already known, what is dirty. Each of those is cheap but the
 * round trips are not, and a model that does not know the project will guess.
 *
 * This is a pure summary: it composes facts the other tools already compute and
 * reports the one thing it cannot infer (where the engine is) as a stated fact
 * rather than a failure.
 *
 * @module unreal-agentkit/src/tools/project
 */

// @ts-check

import { defineTool } from '../lib/tool-kit.js'
import { inspectUproject, readEngineAssociation, resolveEngineLayout } from '../lib/engine.js'
import { listProjectTargets } from '../lib/targets.js'
import { readMemory } from '../lib/memory.js'
import { cacheStats } from '../lib/cache.js'
import { extractConventions } from '../lib/conventions.js'
import { loadIndex } from './navigate.js'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const DESCRIPTION = 'Summarize an Unreal project in one call: modules, build targets, engine, plugins, recorded '
  + 'memory, cache state and obvious hazards. Use it before starting work so you do not have to ask these questions '
  + 'one at a time.'

/**
 * @param {any} ctx
 * @param {{ configuredEngineRoot?: string }} deps
 */
export function registerProjectTool(ctx, deps) {
  ctx.tools.register(defineTool({
    name: 'ue_project',
    description: DESCRIPTION,
    parameters: {
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          name: { type: 'string' },
          projectDir: { type: 'string' },
          engineAssociation: { type: 'string' },
          engineRoot: { type: 'string' },
          engineSource: { type: 'string' },
          modules: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                type: { type: 'string', required: true },
                loadingPhase: { type: 'string' },
              },
            },
          },
          targets: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                type: { type: 'string', required: true },
              },
            },
          },
          enabledPlugins: { type: 'integer' },
          memoryFacts: { type: 'integer' },
          memoryPath: { type: 'string' },
          cacheEntries: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                bytes: { type: 'integer', required: true },
              },
            },
          },
          hazards: { type: 'array', items: { type: 'string' } },
          warnings: { type: 'array', items: { type: 'string' } },
          liveCoding: { type: 'string' },
          conventions: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                rule: { type: 'string', required: true },
                statement: { type: 'string', required: true },
                evidence: { type: 'string', required: true },
                confidence: { type: 'string', required: true },
              },
            },
          },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderProject(value) }],
    },
    async execute(args) {
      try {
        const project = inspectUproject(args.uprojectPath)
        const uproject = readUprojectJson(project.absolute)
        const association = readEngineAssociation(project.absolute)

        // Engine resolution is reported, not required: a project without a local
        // engine is still worth summarising.
        let engineRoot = ''
        let engineSource = 'unresolved'
        try {
          const layout = resolveEngineLayout({
            configuredRoot: deps.configuredEngineRoot,
            engineAssociation: association,
          })
          engineRoot = layout.engineRoot
          engineSource = layout.source
        } catch {
          engineSource = 'unresolved'
        }

        const modules = Array.isArray(uproject?.Modules)
          ? uproject.Modules.map((/** @type {any} */ module) => ({
            name: String(module?.Name ?? ''),
            type: String(module?.Type ?? ''),
            ...(typeof module?.LoadingPhase === 'string' ? { loadingPhase: module.LoadingPhase } : {}),
          })).filter((/** @type {any} */ module) => module.name.length > 0)
          : []

        const targets = listProjectTargets(project.projectDir).map((target) => ({
          name: target.name,
          type: target.type,
        }))

        const plugins = Array.isArray(uproject?.Plugins) ? uproject.Plugins : []
        const enabledPlugins = plugins.filter((/** @type {any} */ plugin) => plugin?.Enabled === true).length

        const memory = readMemory(project.projectDir)
        const caches = cacheStats(project.projectDir).map((entry) => ({ name: entry.name, bytes: entry.bytes }))

        return {
          success: true,
          name: project.projectName,
          projectDir: project.projectDir,
          ...(association === undefined ? {} : { engineAssociation: association }),
          ...(engineRoot.length === 0 ? {} : { engineRoot }),
          engineSource,
          modules,
          targets,
          enabledPlugins,
          memoryFacts: memory.entries.length,
          memoryPath: memory.path,
          cacheEntries: caches,
          hazards: findHazards(project.projectDir),
          warnings: findWarnings(project.projectDir, uproject, association, engineSource),
          liveCoding: detectLiveCoding(project.projectDir),
          // Measured, not asserted: see lib/conventions.js. An index failure must not
          // break the summary, so it degrades to no conventions.
          conventions: (() => {
            try {
              const { index } = loadIndex(project.projectDir)
              return extractConventions(index)
            } catch {
              return []
            }
          })(),
          message: describeProject(project.projectName, modules.length, targets.length, memory.entries.length),
        }
      } catch (error) {
        return {
          success: false,
          message: error instanceof Error ? error.message : String(error),
        }
      }
    },
  }))
}

/**
 * Conditions worth stating up front but which do not break a build on their own.
 *
 * These are the questions an agent asks first about an unfamiliar project: is this
 * source-based at all, does the engine association resolve, is Live Coding going to
 * interfere.
 *
 * @param {string} projectDir
 * @param {any} uproject
 * @param {string|undefined} association
 * @param {string} engineSource
 * @returns {string[]}
 */
function findWarnings(projectDir, uproject, association, engineSource) {
  /** @type {string[]} */
  const warnings = []

  const sourceDir = join(projectDir, 'Source')
  if (!existsSync(sourceDir)) {
    warnings.push('No Source/ directory: this is a Blueprint-only project, so there is no C++ target to build '
      + 'and ue_compile will have nothing to do.')
  }

  if (association === undefined) {
    warnings.push('The .uproject declares no EngineAssociation, so no engine can be matched automatically.')
  } else if (engineSource === 'unresolved') {
    warnings.push(`EngineAssociation "${association}" could not be resolved to an installed engine. `
      + 'Set UE_ENGINE_ROOT to the directory containing Engine/.')
  }

  // A declared module without rules cannot be built.
  const modules = Array.isArray(uproject?.Modules) ? uproject.Modules : []
  for (const module of modules) {
    const name = typeof module?.Name === 'string' ? module.Name : ''
    if (name.length === 0) continue
    if (!existsSync(join(sourceDir, name))) {
      warnings.push(`Module "${name}" is declared in the .uproject but Source/${name} does not exist.`)
    }
  }

  return warnings
}

/**
 * Report the Live Coding setting the project states, if any.
 *
 * Live Coding defaults on for Win64 non-Shipping editor targets, and holding module
 * DLLs is what breaks a concurrent link. A project that disables it explicitly is
 * worth noting; so is one that enables it.
 *
 * @param {string} projectDir
 * @returns {string}
 */
function detectLiveCoding(projectDir) {
  const sourceDir = join(projectDir, 'Source')
  if (!existsSync(sourceDir)) return 'unknown (no Source directory)'
  let entries
  try {
    entries = readdirSync(sourceDir)
  } catch {
    return 'unknown'
  }
  for (const entry of entries) {
    if (!entry.endsWith('.Target.cs')) continue
    let text = ''
    try {
      text = readFileSync(join(sourceDir, entry), 'utf8')
    } catch {
      continue
    }
    if (/bWithLiveCoding\s*=\s*false/.test(text)) return `disabled in ${entry}`
    if (/bWithLiveCoding\s*=\s*true/.test(text)) return `enabled in ${entry}`
  }
  // The engine default for a Win64 editor target is on.
  return 'engine default (on for Win64 editor targets; headless builds pass -NoLiveCoding)'
}

/**
 * Detect the conditions that break a build or an editor session, so an agent does
 * not have to discover them by failing.
 *
 * @param {string} projectDir
 * @returns {string[]}
 */
function findHazards(projectDir) {
  /** @type {string[]} */
  const hazards = []

  // Two headers with the same file name make UHT refuse the whole build.
  const names = new Map()
  for (const root of [join(projectDir, 'Source'), join(projectDir, 'Plugins')]) {
    if (!existsSync(root)) continue
    collectHeaderNames(root, names, 0)
  }
  const duplicates = [...names.entries()].filter(([, count]) => count > 1)
  if (duplicates.length > 0) {
    hazards.push(
      `${duplicates.length} header name(s) appear more than once (${duplicates.slice(0, 3).map(([name]) => name).join(', ')}). `
      + 'UnrealHeaderTool rejects duplicate header names and fails the build.',
    )
  }

  // A missing .gitignore rule set is the usual cause of repository bloat.
  const gitignore = join(projectDir, '.gitignore')
  if (!existsSync(gitignore)) {
    hazards.push('No .gitignore: generated output can enter version control. Run ue_workspace harden.')
  }

  return hazards
}

/**
 * @param {string} dir
 * @param {Map<string, number>} names
 * @param {number} depth
 */
function collectHeaderNames(dir, names, depth) {
  if (depth > 12) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.name === 'Intermediate' || entry.name === 'Binaries' || entry.name === 'Saved') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      collectHeaderNames(full, names, depth + 1)
      continue
    }
    if (!entry.name.endsWith('.h') || entry.name.endsWith('.generated.h')) continue
    names.set(entry.name, (names.get(entry.name) ?? 0) + 1)
  }
}

/**
 * Read a `.uproject`, tolerating the comments the editor allows.
 * @param {string} file
 * @returns {any}
 */
function readUprojectJson(file) {
  try {
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    return JSON.parse(raw.replace(/,(\s*[}\]])/g, '$1'))
  } catch {
    return undefined
  }
}

/**
 * @param {string} name
 * @param {number} moduleCount
 * @param {number} targetCount
 * @param {number} memoryCount
 * @returns {string}
 */
function describeProject(name, moduleCount, targetCount, memoryCount) {
  const parts = [`${name}: ${moduleCount} module(s), ${targetCount} target(s)`]
  parts.push(memoryCount === 0 ? 'no recorded memory' : `${memoryCount} recorded fact(s)`)
  return parts.join(' · ')
}

/**
 * @param {any} value
 * @returns {string}
 */
function renderProject(value) {
  if (!value.success) return `ue_project: ${value.message ?? 'failed'}`

  const lines = [`${value.name}  ${value.projectDir}`]
  lines.push(`engine: ${value.engineRoot === undefined ? 'unresolved' : value.engineRoot} (${value.engineSource})`)
  if (value.engineAssociation !== undefined) lines.push(`association: ${value.engineAssociation}`)

  if ((value.modules ?? []).length > 0) {
    lines.push('')
    lines.push('modules:')
    for (const module of value.modules) lines.push(`  ${module.name} (${module.type})`)
  }
  if ((value.targets ?? []).length > 0) {
    lines.push('')
    lines.push('targets:')
    for (const target of value.targets) lines.push(`  ${target.name} (${target.type})`)
  }

  lines.push('')
  lines.push(`plugins enabled: ${value.enabledPlugins}`)
  if (value.liveCoding !== undefined) lines.push(`live coding: ${value.liveCoding}`)
  lines.push(`memory: ${value.memoryFacts} fact(s) in ${value.memoryPath}`)
  if ((value.cacheEntries ?? []).length > 0) {
    lines.push(`cache: ${value.cacheEntries.map((entry) => `${entry.name} ${Math.round(entry.bytes / 1024)}KB`).join(', ')}`)
  }

  if ((value.conventions ?? []).length > 0) {
    lines.push('')
    lines.push('conventions:')
    for (const convention of value.conventions) {
      lines.push(`  [${convention.confidence}] ${convention.statement}`)
      lines.push(`              ${convention.evidence}`)
    }
  }

  if ((value.warnings ?? []).length > 0) {
    lines.push('')
    lines.push('warnings:')
    for (const warning of value.warnings) lines.push(`  - ${warning}`)
  }

  if ((value.hazards ?? []).length > 0) {
    lines.push('')
    lines.push('hazards:')
    for (const hazard of value.hazards) lines.push(`  ! ${hazard}`)
  }
  return lines.join('\n')
}
