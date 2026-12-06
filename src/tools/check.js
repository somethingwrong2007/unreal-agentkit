/**
 * `ue_check` — run a module contract's acceptance checks.
 *
 * The mechanical part of a review, done before the build: a dependency pointing the wrong way,
 * a promised interface that no longer exists, a name that breaks the project's convention, a
 * header duplicate that will fail UHT. Each violation names a file and a line, so the fix is a
 * location rather than a search.
 *
 * @module unreal-agentkit/src/tools/check
 */

// @ts-check

import { defineTool } from '../lib/tool-kit.js'
import { inspectUproject } from '../lib/engine.js'
import { readContract, listContracts } from '../lib/contracts.js'
import { runChecks, RULES } from '../lib/checks.js'
import { loadIndex } from './navigate.js'
import { relative } from 'node:path'

const DESCRIPTION = 'Verify a module against its contract: dependency direction and whitelist, promised interfaces, '
  + 'naming conventions, and duplicate declarations. Returns pass/fail per rule with the file and line of every '
  + 'violation. Run it before a build to catch what a reviewer would otherwise find later.'

/**
 * @param {any} ctx
 */
export function registerCheckTool(ctx) {
  ctx.tools.register(defineTool({
    name: 'ue_check',
    description: DESCRIPTION,
    parameters: {
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file.',
      },
      module: {
        type: 'string',
        description: 'The module to check. Omit to check every module that has a contract.',
      },
      rules: {
        type: 'array',
        description: `Restrict to these rules. Defaults to the contract's own list, or ${Object.keys(RULES).slice(0, 3).join(', ')}.`,
        items: { type: 'string' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          modules: { type: 'integer', required: true },
          passed: { type: 'integer', required: true },
          failed: { type: 'integer', required: true },
          skipped: { type: 'integer', required: true },
          results: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                module: { type: 'string', required: true },
                rule: { type: 'string', required: true },
                status: { type: 'string', required: true },
                note: { type: 'string' },
                violations: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      rule: { type: 'string', required: true },
                      severity: { type: 'string', required: true },
                      message: { type: 'string', required: true },
                      file: { type: 'string' },
                      line: { type: 'integer' },
                      fix: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderCheck(value) }],
    },
    async execute(args) {
      try {
        const project = inspectUproject(args.uprojectPath)
        const projectDir = project.projectDir

        const targets = typeof args.module === 'string' && args.module.length > 0
          ? [args.module.trim()]
          : listContracts(projectDir).map((contract) => contract.module)

        if (targets.length === 0) {
          return {
            success: false,
            modules: 0,
            passed: 0,
            failed: 0,
            skipped: 0,
            results: [],
            message: `No contracts found. Write one with ue_spec action:write module:<name> — until then there is `
              + 'nothing to check against, and every rule would fail for the wrong reason.',
          }
        }

        const { index } = loadIndex(projectDir)
        const only = Array.isArray(args.rules) ? args.rules.filter((rule) => typeof rule === 'string') : []

        /** @type {any[]} */
        const results = []
        let passed = 0
        let failed = 0
        let skipped = 0

        for (const module of targets) {
          const contract = readContract(projectDir, module)
          if (!contract.exists) {
            skipped += 1
            results.push({
              module,
              rule: '(contract)',
              status: 'skipped',
              note: `no contract for ${module}`,
              violations: [],
            })
            continue
          }

          const outcome = runChecks({
            contract,
            index,
            projectDir,
            ...(only.length === 0 ? {} : { only }),
          })
          passed += outcome.passed
          failed += outcome.failed
          skipped += outcome.skipped
          for (const result of outcome.results) {
            results.push({
              module,
              rule: result.rule,
              status: result.status,
              ...(result.note === undefined ? {} : { note: result.note }),
              violations: result.violations.map((violation) => ({
                rule: violation.rule,
                severity: violation.severity,
                message: violation.message,
                ...(violation.file === undefined ? {} : { file: violation.file }),
                ...(violation.line === undefined ? {} : { line: violation.line }),
                ...(violation.fix === undefined ? {} : { fix: violation.fix }),
              })),
            })
          }
        }

        return {
          success: failed === 0,
          modules: targets.length,
          passed,
          failed,
          skipped,
          results,
          message: failed === 0
            ? `${passed} rule(s) passed across ${targets.length} module(s)${skipped > 0 ? `, ${skipped} skipped` : ''}.`
            : `${failed} rule(s) failed across ${targets.length} module(s).`,
        }
      } catch (error) {
        return {
          success: false,
          modules: 0,
          passed: 0,
          failed: 0,
          skipped: 0,
          results: [],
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
function renderCheck(value) {
  const lines = [value.message ?? (value.success ? 'checks passed' : 'checks failed')]
  if ((value.results ?? []).length === 0) return lines.join('\n')

  for (const result of value.results) {
    const marker = result.status === 'pass' ? 'ok  ' : result.status === 'skipped' ? 'skip' : 'FAIL'
    lines.push(`  ${marker} ${result.module}/${result.rule}${result.note === undefined ? '' : ` — ${result.note}`}`)
    for (const violation of result.violations ?? []) {
      const where = violation.file === undefined
        ? ''
        : ` (${violation.file}${violation.line === undefined ? '' : `:${violation.line}`})`
      lines.push(`      ${violation.severity}: ${violation.message}${where}`)
      if (violation.fix !== undefined) lines.push(`        fix: ${violation.fix}`)
    }
  }
  void relative
  return lines.join('\n')
}