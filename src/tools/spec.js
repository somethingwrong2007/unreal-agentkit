/**
 * `ue_spec` — read and write module contracts.
 *
 * A contract is what an agent should read *before* touching a module: what it may depend on,
 * what it promises to expose, and which checks must hold. Writing one is how a team turns
 * "everyone knows gameplay must not depend on the editor" into something a check can enforce.
 *
 * The file is Markdown with frontmatter so a human can read and edit it; `ue_check` is what
 * turns the mechanical part of it into pass/fail.
 *
 * @module unreal-agentkit/src/tools/spec
 */

// @ts-check

import { defineTool } from '../lib/tool-kit.js'
import { inspectUproject } from '../lib/engine.js'
import { readContract, writeContract, listContracts, contractsDir } from '../lib/contracts.js'
import { RULES, DEFAULT_RULES } from '../lib/checks.js'
import { relative } from 'node:path'

const DESCRIPTION = 'Read or write a module contract: which modules it may depend on, which interfaces it promises, '
  + 'and which checks must pass. Read the contract before changing a module; write one to make a convention '
  + 'enforceable. Stored as Markdown with frontmatter under Memory/contracts/.'

/**
 * @param {any} ctx
 */
export function registerSpecTool(ctx) {
  ctx.tools.register(defineTool({
    name: 'ue_spec',
    description: DESCRIPTION,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['read', 'write', 'list', 'rules'],
        description: 'read: one module contract. write: create or update it. list: every contract in the project. '
          + 'rules: the checks that exist and what each enforces.',
      },
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file.',
      },
      module: {
        type: 'string',
        description: 'For read and write: the module name, which is also the file name.',
      },
      allow: {
        type: 'array',
        description: 'For write: modules this one may depend on. Omit to keep the existing list.',
        items: { type: 'string' },
      },
      forbid: {
        type: 'array',
        description: 'For write: modules this one must not depend on. Omit to keep the existing list.',
        items: { type: 'string' },
      },
      interfaces: {
        type: 'array',
        description: 'For write: symbols the module promises, as {kind, name} or a bare name for a class.',
        items: { type: 'object', additionalProperties: true },
      },
      checks: {
        type: 'array',
        description: `For write: rule ids to run. Defaults to ${DEFAULT_RULES.join(', ')}.`,
        items: { type: 'string' },
      },
      body: {
        type: 'string',
        description: 'For write: the prose part of the contract. Omit to keep the existing text.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          module: { type: 'string' },
          file: { type: 'string' },
          exists: { type: 'boolean' },
          created: { type: 'boolean' },
          allow: { type: 'array', items: { type: 'string' } },
          forbid: { type: 'array', items: { type: 'string' } },
          checks: { type: 'array', items: { type: 'string' } },
          interfaces: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                kind: { type: 'string', required: true },
                name: { type: 'string', required: true },
                owner: { type: 'string' },
              },
            },
          },
          body: { type: 'string' },
          errors: { type: 'array', items: { type: 'string' } },
          contracts: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                module: { type: 'string', required: true },
                file: { type: 'string', required: true },
                allow: { type: 'integer', required: true },
                forbid: { type: 'integer', required: true },
                interfaces: { type: 'integer', required: true },
                checks: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          rules: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                description: { type: 'string', required: true },
              },
            },
          },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderSpec(value) }],
    },
    async execute(args) {
      try {
        const project = inspectUproject(args.uprojectPath)
        const projectDir = project.projectDir

        if (args.action === 'rules') {
          return {
            success: true,
            action: 'rules',
            rules: Object.entries(RULES).map(([id, description]) => ({ id, description })),
          }
        }

        if (args.action === 'list') {
          const contracts = listContracts(projectDir)
          return {
            success: true,
            action: 'list',
            contracts: contracts.map((contract) => ({
              module: contract.module,
              file: relative(projectDir, contract.file).replace(/\\/g, '/'),
              allow: contract.allow.length,
              forbid: contract.forbid.length,
              interfaces: contract.interfaces.length,
              checks: contract.checks,
            })),
            message: contracts.length === 0
              ? `No contracts yet. Write one with action:write module:<name> (they live in ${relative(projectDir, contractsDir(projectDir)).replace(/\\/g, '/')}).`
              : `${contracts.length} contract(s).`,
          }
        }

        if (typeof args.module !== 'string' || args.module.trim().length === 0) {
          return { success: false, action: args.action, message: 'module is required for read and write.' }
        }
        const module = args.module.trim()

        if (args.action === 'read') {
          const contract = readContract(projectDir, module)
          return {
            success: true,
            action: 'read',
            module: contract.module,
            file: relative(projectDir, contract.file).replace(/\\/g, '/'),
            exists: contract.exists,
            allow: contract.allow,
            forbid: contract.forbid,
            checks: contract.checks.length > 0 ? contract.checks : DEFAULT_RULES,
            interfaces: contract.interfaces,
            body: contract.body,
            errors: contract.errors,
            ...(contract.exists
              ? {}
              : { message: `No contract for ${module}. Read the module's code before changing it, then write one with action:write.` }),
          }
        }

        // write
        const written = writeContract({
          projectDir,
          module,
          contract: {
            ...(Array.isArray(args.allow) ? { allow: args.allow.filter((entry) => typeof entry === 'string') } : {}),
            ...(Array.isArray(args.forbid) ? { forbid: args.forbid.filter((entry) => typeof entry === 'string') } : {}),
            ...(Array.isArray(args.interfaces) ? { interfaces: args.interfaces } : {}),
            ...(Array.isArray(args.checks) ? { checks: args.checks.filter((entry) => typeof entry === 'string') } : {}),
            ...(typeof args.body === 'string' ? { body: args.body } : {}),
          },
        })
        const stored = readContract(projectDir, module)
        return {
          success: true,
          action: 'write',
          module,
          file: relative(projectDir, written.file).replace(/\\/g, '/'),
          exists: true,
          created: written.created,
          allow: stored.allow,
          forbid: stored.forbid,
          checks: stored.checks,
          interfaces: stored.interfaces,
          body: stored.body,
          errors: stored.errors,
          message: written.created
            ? `Created the ${module} contract. Run ue_check to see which rules already fail.`
            : `Updated the ${module} contract.`,
        }
      } catch (error) {
        return {
          success: false,
          action: args.action,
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
function renderSpec(value) {
  if (value.success !== true) return `ue_spec ${value.action}: ${value.message ?? 'failed'}`

  if (value.action === 'rules') {
    const lines = ['checks that exist:']
    for (const rule of value.rules) lines.push(`  ${rule.id} — ${rule.description}`)
    return lines.join('\n')
  }

  if (value.action === 'list') {
    const lines = [value.message ?? '']
    for (const contract of value.contracts ?? []) {
      lines.push(`  ${contract.module} · allow ${contract.allow} · forbid ${contract.forbid} · `
        + `${contract.interfaces} interface(s) · checks ${contract.checks.length === 0 ? 'default' : contract.checks.join(',')}`)
    }
    return lines.join('\n')
  }

  if (value.exists === false) {
    return `ue_spec: ${value.message ?? `no contract for ${value.module}`}`
  }

  const lines = [`${value.module} · ${value.file}`]
  if (value.created === true) lines.push('  (created)')
  if ((value.allow ?? []).length > 0) lines.push(`  allow: ${value.allow.join(', ')}`)
  if ((value.forbid ?? []).length > 0) lines.push(`  forbid: ${value.forbid.join(', ')}`)
  if ((value.checks ?? []).length > 0) lines.push(`  checks: ${value.checks.join(', ')}`)
  if ((value.interfaces ?? []).length > 0) {
    lines.push('  interfaces:')
    for (const entry of value.interfaces) lines.push(`    ${entry.kind} ${entry.name}`)
  }
  for (const error of value.errors ?? []) lines.push(`  ! ${error}`)
  if (typeof value.body === 'string' && value.body.trim().length > 0) {
    lines.push('')
    lines.push(value.body.trim().split('\n').slice(0, 20).join('\n'))
  }
  if (value.message !== undefined) {
    lines.push('')
    lines.push(value.message)
  }
  return lines.join('\n')
}