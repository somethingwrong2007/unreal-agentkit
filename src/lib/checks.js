/**
 * Contract checks: the mechanical half of a module contract.
 *
 * A contract states intent in prose and constraints in frontmatter. Only some constraints can
 * be verified by a machine, and those are exactly the ones a human keeps correcting by hand:
 * a dependency that points the wrong way, an interface the contract promises but the code no
 * longer declares, a class that breaks the project's naming, a header that will make UHT fail.
 *
 * Each rule reports a **location** and a **reason**. A rule that cannot be evaluated says so
 * instead of passing silently — a green check that never ran is worse than a red one.
 *
 * @module unreal-agentkit/lib/checks
 */

// @ts-check

import { relative } from 'node:path'

/**
 * @typedef {object} Violation
 * @property {string} rule
 * @property {'error'|'warning'} severity
 * @property {string} message
 * @property {string} [file]
 * @property {number} [line]
 * @property {string} [fix]
 */

/**
 * @typedef {object} CheckResult
 * @property {string} rule
 * @property {'pass'|'fail'|'skipped'} status
 * @property {Violation[]} violations
 * @property {string} [note] Why the rule was skipped.
 */

/**
 * Every rule this engine knows, with a one-line description.
 */
export const RULES = {
  'dependency-direction': 'A module must not depend on a module its contract forbids.',
  'dependency-whitelist': 'A module may only depend on modules its contract allows.',
  'interface-signature': 'Every interface the contract declares must exist in the code.',
  naming: 'Reflected type names must carry the prefix their kind implies (A/U/F/I).',
  'duplicate-declaration': 'No two headers may share a file name, and no type may be declared twice.',
}

/** Rules a contract runs when it names none. */
export const DEFAULT_RULES = ['naming', 'duplicate-declaration', 'interface-signature']

/**
 * Run a contract's checks.
 *
 * @param {object} options
 * @param {import('./contracts.js').Contract} options.contract
 * @param {import('./cpp-index.js').ProjectIndex} options.index
 * @param {string} options.projectDir
 * @param {string[]} [options.only] Restrict to these rule ids.
 * @returns {{ results: CheckResult[], passed: number, failed: number, skipped: number }}
 */
export function runChecks(options) {
  const requested = options.only !== undefined && options.only.length > 0
    ? options.only
    : options.contract.checks.length > 0
      ? options.contract.checks
      : DEFAULT_RULES

  /** @type {CheckResult[]} */
  const results = []
  for (const rule of requested) {
    if (!(rule in RULES)) {
      results.push({ rule, status: 'skipped', violations: [], note: `unknown rule "${rule}"` })
      continue
    }
    results.push(RUNNERS[rule](options))
  }

  return {
    results,
    passed: results.filter((result) => result.status === 'pass').length,
    failed: results.filter((result) => result.status === 'fail').length,
    skipped: results.filter((result) => result.status === 'skipped').length,
  }
}

/**
 * @type {Record<string, (options: any) => CheckResult>}
 */
const RUNNERS = {
  /**
   * A forbidden dependency is a design decision, not a preference: gameplay depending on the
   * editor breaks packaged builds, and a check is the only way to keep it from creeping back.
   */
  'dependency-direction': (options) => {
    const module = options.contract.module
    const forbid = options.contract.forbid
    if (forbid.length === 0) return { rule: 'dependency-direction', status: 'skipped', violations: [], note: 'the contract declares no forbidden dependencies' }

    const deps = options.index.moduleDeps?.[module]
    if (deps === undefined) {
      return { rule: 'dependency-direction', status: 'skipped', violations: [], note: `no ${module}.Build.cs was found in the index` }
    }

    const declared = [...(deps.public ?? []), ...(deps.private ?? [])]
    /** @type {Violation[]} */
    const violations = []
    for (const forbidden of forbid) {
      if (!declared.includes(forbidden)) continue
      violations.push({
        rule: 'dependency-direction',
        severity: 'error',
        message: `${module} depends on ${forbidden}, which its contract forbids.`,
        file: buildCsPath(options.index, module),
        fix: `Remove "${forbidden}" from ${module}.Build.cs, or change the contract if the dependency is now intended.`,
      })
    }
    return { rule: 'dependency-direction', status: violations.length === 0 ? 'pass' : 'fail', violations }
  },

  /** A whitelist catches the accidental dependency rather than the deliberate one. */
  'dependency-whitelist': (options) => {
    const module = options.contract.module
    const allow = options.contract.allow
    if (allow.length === 0) return { rule: 'dependency-whitelist', status: 'skipped', violations: [], note: 'the contract declares no allow list' }

    const deps = options.index.moduleDeps?.[module]
    if (deps === undefined) {
      return { rule: 'dependency-whitelist', status: 'skipped', violations: [], note: `no ${module}.Build.cs was found in the index` }
    }

    // Engine and third-party modules are outside the contract's remit; the whitelist governs
    // project modules, which are the ones a team actually orders.
    const projectModules = new Set(Object.keys(options.index.moduleDeps ?? {}))
    const allowed = new Set([...allow, module])

    /** @type {Violation[]} */
    const violations = []
    for (const dep of [...(deps.public ?? []), ...(deps.private ?? [])]) {
      if (!projectModules.has(dep)) continue
      if (allowed.has(dep)) continue
      violations.push({
        rule: 'dependency-whitelist',
        severity: 'warning',
        message: `${module} depends on project module ${dep}, which is not in its allow list.`,
        file: buildCsPath(options.index, module),
        fix: `Add "${dep}" to the contract's depends.allow, or remove the dependency.`,
      })
    }
    return { rule: 'dependency-whitelist', status: violations.length === 0 ? 'pass' : 'fail', violations }
  },

  /**
   * The interface list is the contract's promise to its consumers. If the code stops
   * declaring a promised symbol, every caller outside the module is about to break.
   */
  'interface-signature': (options) => {
    const interfaces = options.contract.interfaces
    if (interfaces.length === 0) {
      return { rule: 'interface-signature', status: 'skipped', violations: [], note: 'the contract declares no interfaces' }
    }

    /** @type {Violation[]} */
    const violations = []
    for (const entry of interfaces) {
      const [owner, name] = entry.kind === 'function' && entry.name.includes('::')
        ? entry.name.split('::')
        : [entry.owner, entry.name]

      if (entry.kind === 'class' || entry.kind === 'struct' || entry.kind === 'enum' || entry.kind === 'interface') {
        const type = options.index.types.find((candidate) => candidate.name === entry.name)
        if (type === undefined) {
          violations.push({
            rule: 'interface-signature',
            severity: 'error',
            message: `the contract declares ${entry.kind} ${entry.name}, but the code does not declare it.`,
            fix: 'Declare the type, or update the contract if it was removed deliberately.',
          })
        }
        continue
      }

      // Compare against the *split* name: `entry.name` may still be `Owner::Name`.
      const declaration = options.index.functions.find((candidate) =>
        candidate.name === name && (owner === undefined || candidate.owner === owner))
      if (declaration === undefined) {
        violations.push({
          rule: 'interface-signature',
          severity: 'error',
          message: `the contract declares ${entry.kind} ${entry.name}, but no declaration was found.`,
          fix: 'Restore the declaration, or update the contract.',
        })
        continue
      }
      if (!declaration.isDefinition) {
        violations.push({
          rule: 'interface-signature',
          severity: 'warning',
          message: `${entry.name} is declared but has no definition in the indexed sources.`,
          file: declaration.file,
          line: declaration.line,
          fix: 'Implement it, or the first caller will fail to link.',
        })
      }
    }
    return { rule: 'interface-signature', status: violations.length === 0 ? 'pass' : 'fail', violations }
  },

  /**
   * Naming is the cheapest convention to check and the one a reviewer notices first. Only
   * types whose kind is unambiguous are judged.
   */
  naming: (options) => {
    const module = options.contract.module
    const types = (options.index.types ?? []).filter((type) => type.module === module)
    if (types.length === 0) {
      return { rule: 'naming', status: 'skipped', violations: [], note: `no reflected types found for module ${module}` }
    }

    /** @type {Violation[]} */
    const violations = []
    for (const type of types) {
      const expected = expectedPrefix(type)
      if (expected === undefined) continue
      if (type.name.startsWith(expected)) continue
      violations.push({
        rule: 'naming',
        severity: 'error',
        message: `${type.name} is a ${type.kind}${type.bases[0] === undefined ? '' : ` deriving from ${type.bases[0]}`}, `
          + `so its name should start with ${expected}.`,
        file: type.file,
        line: type.line,
        fix: `Rename to ${expected}${type.name}, or correct the base class if the prefix is right.`,
      })
    }
    return { rule: 'naming', status: violations.length === 0 ? 'pass' : 'fail', violations }
  },

  /**
   * Two headers sharing a file name make UnrealHeaderTool fail the whole build, and a type
   * declared twice produces a redefinition the linker reports far from the cause.
   */
  'duplicate-declaration': (options) => {
    /** @type {Violation[]} */
    const violations = []

    /** @type {Map<string, string[]>} */
    const headersByName = new Map()
    for (const file of options.index.files ?? []) {
      if (file.kind !== 'header') continue
      const name = file.path.split('/').pop() ?? file.path
      const list = headersByName.get(name) ?? []
      list.push(file.path)
      headersByName.set(name, list)
    }
    for (const [name, files] of headersByName) {
      if (files.length < 2) continue
      violations.push({
        rule: 'duplicate-declaration',
        severity: 'error',
        message: `${files.length} headers are named ${name}; UnrealHeaderTool rejects duplicate header names.`,
        file: files[0],
        fix: `Rename or delete one of: ${files.join(', ')}`,
      })
    }

    /** @type {Map<string, typeof options.index.types>} */
    const typesByName = new Map()
    for (const type of options.index.types ?? []) {
      const list = typesByName.get(type.name) ?? []
      list.push(type)
      typesByName.set(type.name, list)
    }
    for (const [name, declarations] of typesByName) {
      if (declarations.length < 2) continue
      violations.push({
        rule: 'duplicate-declaration',
        severity: 'error',
        message: `${name} is declared in ${declarations.length} places: ${declarations.map((entry) => `${entry.file}:${entry.line}`).join(', ')}`,
        file: declarations[0].file,
        line: declarations[0].line,
        fix: 'Keep one declaration, or give the types distinct names.',
      })
    }

    return { rule: 'duplicate-declaration', status: violations.length === 0 ? 'pass' : 'fail', violations }
  },
}

/**
 * The prefix a type's kind implies, when that is unambiguous.
 * @param {import('./cpp-index.js').IndexedType} type
 * @returns {string|undefined}
 */
function expectedPrefix(type) {
  if (type.kind === 'struct') return 'F'
  if (type.kind === 'enum') return 'E'
  if (type.kind === 'interface') return 'I'
  const base = type.bases[0]
  if (base === undefined) return undefined
  if (/^A[A-Z]/.test(base)) return 'A'
  if (/^U[A-Z]/.test(base)) return 'U'
  if (/^I[A-Z]/.test(base)) return 'I'
  return undefined
}

/**
 * @param {import('./cpp-index.js').ProjectIndex} index
 * @param {string} module
 * @returns {string|undefined}
 */
function buildCsPath(index, module) {
  const file = (index.files ?? []).find((entry) => entry.kind === 'build' && entry.module === module)
  return file?.path
}

/**
 * @param {string} projectDir
 * @param {string} file
 * @returns {string}
 */
export function displayPath(projectDir, file) {
  return relative(projectDir, file).replace(/\\/g, '/')
}