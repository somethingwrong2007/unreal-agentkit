/**
 * Target discovery for a project.
 *
 * `ue_compile` originally required the caller to know the exact UBT target string
 * (`MyGameEditor Win64 Development`). An agent writing code should not have to
 * reconstruct that from scratch every time, so this module reads the project's own
 * `.Target.cs` files and derives the target name, kind and a default build string.
 *
 * @module unreal-agentkit/lib/targets
 */

// @ts-check

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * @typedef {object} ProjectTarget
 * @property {string} name Target name as UBT expects it (`FPVSkylineMobileEditor`).
 * @property {'Editor'|'Game'|'Client'|'Server'|'Program'} type
 * @property {string} className Declaring class, for diagnostics.
 * @property {string} file Absolute path.
 */

/**
 * Enumerate the targets a project declares.
 *
 * Reads `Source/*.Target.cs` and pulls `TargetType` from each. A target whose type
 * cannot be read is still listed, because the name is what UBT needs.
 *
 * @param {string} projectDir
 * @returns {ProjectTarget[]}
 */
export function listProjectTargets(projectDir) {
  const sourceDir = join(projectDir, 'Source')
  if (!existsSync(sourceDir)) return []

  /** @type {ProjectTarget[]} */
  const out = []
  let entries
  try {
    entries = readdirSync(sourceDir, { withFileTypes: true })
  } catch {
    return out
  }

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.Target.cs')) continue
    const file = join(sourceDir, entry.name)
    let text = ''
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }

    // `class FooTarget : TargetRules`
    const classMatch = /class\s+(\w+)\s*:\s*TargetRules/.exec(text)
    const className = classMatch?.[1] ?? entry.name.replace(/\.Target\.cs$/, 'Target')

    // `Type = TargetType.Editor;`
    const typeMatch = /Type\s*=\s*TargetType\.(\w+)/.exec(text)
    const rawType = typeMatch?.[1] ?? ''
    /** @type {ProjectTarget['type']} */
    const type = rawType === 'Editor' ? 'Editor'
      : rawType === 'Client' ? 'Client'
        : rawType === 'Server' ? 'Server'
          : rawType === 'Program' ? 'Program'
            : 'Game'

    out.push({
      // UBT takes the target name without the trailing "Target".
      name: className.replace(/Target$/, ''),
      type,
      className,
      file,
    })
  }
  return out
}

/**
 * Choose the target to build when the caller did not name one.
 *
 * An Editor target is the right default for iterating on gameplay code: it is what
 * the headless editor loads, so a successful build means the editor can start.
 *
 * @param {string} projectDir
 * @param {string} [preferredType]
 * @returns {{ target: ProjectTarget, reason: string } | { target: undefined, reason: string, candidates: ProjectTarget[] }}
 */
export function pickDefaultTarget(projectDir, preferredType = 'Editor') {
  const targets = listProjectTargets(projectDir)
  if (targets.length === 0) {
    return { target: undefined, reason: 'the project declares no Source/*.Target.cs', candidates: [] }
  }

  const exact = targets.find((entry) => entry.type === preferredType)
  if (exact !== undefined) {
    return { target: exact, reason: `selected the ${preferredType} target` }
  }
  if (targets.length === 1) {
    return { target: targets[0], reason: `only one target is declared (${targets[0].type})` }
  }

  // Prefer Editor, then Game, before falling back to declaration order.
  const byPriority = [...targets].sort((a, b) => rank(a.type) - rank(b.type))
  return { target: byPriority[0], reason: `no ${preferredType} target; chose ${byPriority[0].name} (${byPriority[0].type})` }
}

/**
 * @param {string} type
 * @returns {number}
 */
function rank(type) {
  switch (type) {
    case 'Editor': return 0
    case 'Game': return 1
    case 'Client': return 2
    case 'Server': return 3
    default: return 4
  }
}

/**
 * Build the UBT argument string from a target and platform/configuration.
 *
 * @param {ProjectTarget} target
 * @param {string} platform
 * @param {string} configuration
 * @returns {string}
 */
export function buildTargetString(target, platform, configuration) {
  return `${target.name} ${platform} ${configuration}`
}
