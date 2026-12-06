/**
 * Module contracts: what a module promises and what it may depend on.
 *
 * A contract is the thing an agent should read *before* writing a module, and the thing a
 * check can be run against afterwards. It is Markdown with a frontmatter block, so a human
 * can read and edit it and a machine can enforce the parts that are mechanical.
 *
 * ```md
 * ---
 * module: Gameplay
 * depends:
 *   allow: [Core, Engine, GameplayAbilities]
 *   forbid: [UI, UnrealEd]
 * interfaces:
 *   - kind: class
 *     name: UGameplayComponent
 *   - kind: function
 *     name: UGameplayComponent::BeginPlay
 * checks:
 *   - naming
 *   - dependency-direction
 *   - interface-signature
 * ---
 * # Gameplay
 * Prose keeps the parts a checker cannot express.
 * ```
 *
 * @module unreal-agentkit/lib/contracts
 */

// @ts-check

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, basename } from 'node:path'
import { parseFrontmatter, stringifyFrontmatter } from './frontmatter.js'

/** Contract directory inside the project's tracked memory area. */
export function contractsDir(projectDir) {
  return join(projectDir, 'Memory', 'contracts')
}

/**
 * @param {string} projectDir
 * @param {string} module
 * @returns {string}
 */
export function contractPath(projectDir, module) {
  return join(contractsDir(projectDir), `${module}.md`)
}

/**
 * @typedef {object} ContractInterface
 * @property {'class'|'struct'|'enum'|'interface'|'function'|'property'} kind
 * @property {string} name
 * @property {string} [owner] For a function or property.
 */

/**
 * @typedef {object} Contract
 * @property {string} module
 * @property {string} file
 * @property {boolean} exists
 * @property {string[]} allow Modules this one may depend on, when declared.
 * @property {string[]} forbid Modules this one must not depend on.
 * @property {ContractInterface[]} interfaces
 * @property {string[]} checks Rule ids this contract asks for.
 * @property {string} body Prose.
 * @property {string[]} errors Frontmatter problems.
 */

/**
 * Read one module's contract.
 *
 * A missing contract is returned as `exists: false` rather than an error: not every module
 * has one yet, and `ue_spec` is how that gets fixed.
 *
 * @param {string} projectDir
 * @param {string} module
 * @returns {Contract}
 */
export function readContract(projectDir, module) {
  const file = contractPath(projectDir, module)
  if (!existsSync(file)) {
    return { module, file, exists: false, allow: [], forbid: [], interfaces: [], checks: [], body: '', errors: [] }
  }
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return { module, file, exists: false, allow: [], forbid: [], interfaces: [], checks: [], body: '', errors: ['the file exists but could not be read'] }
  }

  const parsed = parseFrontmatter(text)
  const depends = parsed.data.depends ?? {}
  return {
    module: typeof parsed.data.module === 'string' ? parsed.data.module : module,
    file,
    exists: true,
    allow: asStringArray(depends.allow),
    forbid: asStringArray(depends.forbid),
    interfaces: asInterfaces(parsed.data.interfaces),
    checks: asStringArray(parsed.data.checks),
    body: parsed.body,
    errors: parsed.errors,
  }
}

/**
 * Every contract in the project, keyed by module.
 * @param {string} projectDir
 * @returns {Contract[]}
 */
export function listContracts(projectDir) {
  const dir = contractsDir(projectDir)
  if (!existsSync(dir)) return []
  /** @type {Contract[]} */
  const out = []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue
    out.push(readContract(projectDir, entry.name.replace(/\.md$/, '')))
  }
  out.sort((a, b) => a.module.localeCompare(b.module))
  return out
}

/**
 * Write a contract, creating the directory when needed.
 *
 * @param {object} options
 * @param {string} options.projectDir
 * @param {string} options.module
 * @param {Partial<Contract>} options.contract Fields to write; omitted ones are left as-is when
 *   the contract already exists.
 * @returns {{ file: string, created: boolean }}
 */
export function writeContract(options) {
  const file = contractPath(options.projectDir, options.module)
  const created = !existsSync(file)
  const existing = created
    ? { allow: [], forbid: [], interfaces: [], checks: [], body: '' }
    : readContract(options.projectDir, options.module)

  const next = {
    module: options.module,
    allow: options.contract.allow ?? existing.allow,
    forbid: options.contract.forbid ?? existing.forbid,
    interfaces: options.contract.interfaces ?? existing.interfaces,
    checks: options.contract.checks ?? existing.checks,
    body: options.contract.body ?? existing.body,
  }

  const frontmatter = {
    module: next.module,
    ...(next.allow.length === 0 && next.forbid.length === 0
      ? {}
      : {
        depends: {
          ...(next.allow.length === 0 ? {} : { allow: next.allow }),
          ...(next.forbid.length === 0 ? {} : { forbid: next.forbid }),
        },
      }),
    ...(next.interfaces.length === 0 ? {} : { interfaces: next.interfaces }),
    ...(next.checks.length === 0 ? {} : { checks: next.checks }),
  }

  const body = next.body.trim().length > 0
    ? `${next.body.replace(/^\n+/, '').replace(/\n+$/, '')}\n`
    : `# ${next.module}\n\nDescribe here what a checker cannot: intent, invariants, and why the constraints exist.\n`

  mkdirSync(contractsDir(options.projectDir), { recursive: true })
  writeFileSync(file, `${stringifyFrontmatter(frontmatter)}\n\n${body}`, 'utf8')
  return { file, created }
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function asStringArray(value) {
  if (Array.isArray(value)) return value.filter((entry) => typeof entry === 'string')
  if (typeof value === 'string' && value.length > 0) return [value]
  return []
}

/**
 * @param {unknown} value
 * @returns {ContractInterface[]}
 */
function asInterfaces(value) {
  if (!Array.isArray(value)) return []
  /** @type {ContractInterface[]} */
  const out = []
  for (const entry of value) {
    if (typeof entry === 'string') {
      // `- UGameplayComponent` is shorthand for a class.
      out.push({ kind: 'class', name: entry })
      continue
    }
    if (entry === null || typeof entry !== 'object') continue
    const kind = typeof entry.kind === 'string' ? entry.kind : 'class'
    const name = typeof entry.name === 'string' ? entry.name : ''
    if (name.length === 0) continue
    out.push({
      kind: /** @type {ContractInterface['kind']} */ (
        ['class', 'struct', 'enum', 'interface', 'function', 'property'].includes(kind) ? kind : 'class'
      ),
      name,
      ...(typeof entry.owner === 'string' ? { owner: entry.owner } : {}),
    })
  }
  return out
}

/**
 * The module name a contract file belongs to, from its path.
 * @param {string} file
 * @returns {string}
 */
export function moduleOfContract(file) {
  return basename(file).replace(/\.md$/, '')
}