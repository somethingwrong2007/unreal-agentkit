/**
 * `ue_asset_op` — create, duplicate and move assets without leaving the headless
 * editor session.
 *
 * Why one tool with an `action` parameter: create, duplicate and move are the same
 * operation family over the same path semantics, and three near-identical tools
 * would triple the schema an agent must read. They also share the one hazard that
 * matters — a change that is not saved does not exist for anyone else.
 *
 * Two behaviours were measured on a real engine and are encoded here rather than
 * assumed:
 * - `duplicate_asset` copies in memory only; the package appears on disk after
 *   `save_asset`. Without the save, other assets cannot reference the copy.
 * - `rename_asset` moves through the asset tools, which updates references; the
 *   old path stops resolving immediately (it does not linger as a usable asset).
 *
 * @module unreal-agentkit/src/tools/asset-op
 */

// @ts-check

import { defineTool } from '../lib/tool-kit.js'
import { inspectUproject } from '../lib/engine.js'
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * @typedef {object} AssetOpDeps
 * @property {(args: any) => Promise<any>} runEditorSession
 * @property {number} defaultTimeoutSeconds
 */

const DESCRIPTION = 'Create, duplicate or move Unreal assets in a headless editor session, then save them. '
  + 'Duplicate and create only persist after the explicit save this tool performs. '
  + 'Use it for data assets and asset reorganisation; it never opens a GUI editor.'

/** Editor-side script; the result is written as JSON so the tool reads facts, not log text. */
/** The editor script lives beside this module so it can be linted and tested directly. */
const SCRIPT = readFileSync(new URL('./asset-op.py', import.meta.url), 'utf8')

/**
 * @param {any} ctx
 * @param {AssetOpDeps} deps
 */
export function registerAssetOpTool(ctx, deps) {
  ctx.tools.register(defineTool({
    name: 'ue_asset_op',
    description: DESCRIPTION,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['create', 'duplicate', 'move', 'exists'],
        description: 'Operation to perform: create, duplicate, move, or exists.',
      },
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file.',
      },
      assetPath: {
        type: 'string',
        description: 'Target asset path for create/exists, for example /Game/Data/DA_Rifle.',
      },
      sourcePath: {
        type: 'string',
        description: 'Existing asset path for duplicate/move.',
      },
      destinationPath: {
        type: 'string',
        description: 'New asset path for duplicate/move.',
      },
      assetClass: {
        type: 'string',
        description: 'Class to instantiate for create. Defaults to DataAsset; PrimaryDataAsset is also recognised.',
      },
      overwrite: {
        type: 'boolean',
        description: 'For duplicate: delete an existing destination first. Defaults to false and fails instead.',
      },
      timeoutSeconds: {
        type: 'number',
        description: `Deadline in seconds. Defaults to ${deps.defaultTimeoutSeconds}.`,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          exitCode: { type: 'integer', required: true },
          timedOut: { type: 'boolean', required: true },
          destination: { type: 'string' },
          exists: { type: 'boolean' },
          sourceStillExists: { type: 'boolean' },
          oldPathExists: { type: 'boolean' },
          steps: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                step: { type: 'string', required: true },
                ok: { type: 'boolean', required: true },
                value: { type: 'string' },
              },
            },
          },
          warnings: { type: 'array', items: { type: 'string' } },
          errors: { type: 'array', items: { type: 'string' } },
          stderrTail: { type: 'string' },
          logPath: { type: 'string' },
          crash: {
            type: 'object',
            additionalProperties: false,
            properties: {
              severity: { type: 'string', required: true },
              kind: { type: 'string', required: true },
              message: { type: 'string', required: true },
              exitCode: { type: 'integer' },
              dumpPath: { type: 'string' },
              hint: { type: 'string', required: true },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderAssetOp(value) }],
    },
    async execute(args) {
      const timeoutSeconds = args.timeoutSeconds ?? deps.defaultTimeoutSeconds
      const project = inspectUproject(args.uprojectPath)

      const workDir = mkdtempSync(join(tmpdir(), 'ue-asset-op-'))
      const requestPath = join(workDir, 'request.json')
      const resultPath = join(workDir, 'result.json')
      const scriptPath = join(workDir, 'asset_op.py')

      try {
        writeFileSync(scriptPath, SCRIPT, 'utf8')
        writeFileSync(requestPath, JSON.stringify({
          action: args.action,
          assetPath: args.assetPath ?? '',
          sourcePath: args.sourcePath ?? '',
          destinationPath: args.destinationPath ?? '',
          assetClass: args.assetClass ?? 'DataAsset',
          overwrite: args.overwrite === true,
          resultPath,
        }), 'utf8')

        const session = await deps.runEditorSession({
          uprojectPath: project.absolute,
          pythonScript: scriptPath,
          // sys.argv does not carry extra tokens through -ExecutePythonScript on this
          // engine, so the request travels in the environment instead.
          env: { UE_CODE_PIPELINE_REQUEST: requestPath },
          timeoutSeconds,
        })

        if (!existsSync(resultPath)) {
          const detail = session.timedOut
            ? 'editor session timed out before the operation reported a result'
            : `the operation produced no result; exitCode=${session.exitCode}`
          return {
            success: false,
            action: args.action,
            exitCode: session.exitCode,
            timedOut: session.timedOut,
            steps: [],
            warnings: [],
            errors: [detail],
            ...(session.crash === undefined ? {} : { crash: session.crash }),
          ...(typeof session.logPath === 'string' ? { logPath: session.logPath } : {}),
            stderrTail: session.stderrTail ?? '',
          }
        }

        const result = JSON.parse(readFileSync(resultPath, 'utf8'))
        return {
          success: (result.errors ?? []).length === 0 && !session.timedOut,
          action: args.action,
          exitCode: session.exitCode,
          timedOut: session.timedOut,
          ...(typeof result.destination === 'string' ? { destination: result.destination } : {}),
          ...(typeof result.exists === 'boolean' ? { exists: result.exists } : {}),
          ...(typeof result.sourceStillExists === 'boolean' ? { sourceStillExists: result.sourceStillExists } : {}),
          ...(typeof result.oldPathExists === 'boolean' ? { oldPathExists: result.oldPathExists } : {}),
          ...(session.crash === undefined ? {} : { crash: session.crash }),
          ...(typeof session.logPath === 'string' ? { logPath: session.logPath } : {}),
          steps: Array.isArray(result.steps) ? result.steps : [],
          warnings: Array.isArray(result.warnings) ? result.warnings : [],
          errors: Array.isArray(result.errors) ? result.errors : [],
          stderrTail: (session.stderrTail ?? '').slice(-2000),
        }
      } catch (error) {
        return {
          success: false,
          action: args.action,
          exitCode: -1,
          timedOut: false,
          steps: [],
          warnings: [],
          errors: [error instanceof Error ? error.message : String(error)],
          stderrTail: '',
        }
      } finally {
        // The scratch directory is per-call, so removing it cannot touch user data.
        try {
          rmSync(workDir, { recursive: true, force: true })
        } catch {
          // A leftover temp directory is not worth failing the tool call.
        }
      }
    },
  }))
}

/**
 * @param {any} value
 * @returns {string}
 */
function renderAssetOp(value) {
  const head = value.timedOut
    ? `asset ${value.action} timed out`
    : value.success ? `asset ${value.action} succeeded` : `asset ${value.action} failed`
  const lines = [`${head} · exit=${value.exitCode}`]

  if (value.destination !== undefined) lines.push(`destination: ${value.destination}`)
  if (value.exists !== undefined) lines.push(`destination exists: ${value.exists}`)
  if (value.sourceStillExists !== undefined) lines.push(`source still exists: ${value.sourceStillExists}`)
  if (value.oldPathExists === true) lines.push('note: the old path still resolves (a redirector remains)')

  for (const step of value.steps) {
    lines.push(`  ${step.ok ? 'ok  ' : 'FAIL'} ${step.step}${step.value === undefined ? '' : ` = ${step.value}`}`)
  }
  if (value.crash !== undefined) {
    if (value.crash.severity === 'ensure') {
      lines.push(`EDITOR ENSURE (handled, not fatal): ${value.crash.message}`)
    } else {
      lines.push(`EDITOR CRASH (${value.crash.kind}): ${value.crash.message}`)
    }
    if (value.crash.dumpPath !== undefined) lines.push(`report: ${value.crash.dumpPath}`)
    lines.push(`hint: ${value.crash.hint}`)
  }
  for (const warning of value.warnings) lines.push(`warning: ${warning}`)
  for (const error of value.errors) lines.push(`error: ${error}`)

  if (!value.success && typeof value.stderrTail === 'string' && value.stderrTail.trim().length > 0) {
    lines.push('')
    lines.push('stderr tail:')
    lines.push(value.stderrTail.trim())
  }
  return lines.join('\n')
}
