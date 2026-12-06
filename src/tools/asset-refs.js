/**
 * `ue_asset_refs` — who points at this asset, and are the redirectors gone.
 *
 * Moving an asset is the easy half. Unreal references assets by path string, so the
 * questions that actually decide whether a move was safe are:
 *
 * 1. **Who still references this?** Answerable from the Asset Registry, which is an
 *    editor-side index: the `.uasset` on disk records its own dependencies but not its
 *    inbound references.
 * 2. **Did the move leave a redirector behind?** A rename leaves one so old references
 *    keep resolving, and those accumulate until loading slows and references rot.
 *    `ResavePackages -fixupredirects` clears them headlessly; calling `FixupReferencers`
 *    from Python would open a dialog, so the commandlet is the supported route.
 *
 * @module unreal-agentkit/src/tools/asset-refs
 */

// @ts-check

import { defineTool } from '../lib/tool-kit.js'
import { inspectUproject } from '../lib/engine.js'
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
/** The editor-side script, kept beside this module so it can be read and tested. */
const SCRIPT = readFileSync(join(HERE, 'asset-refs.py'), 'utf8')

const DESCRIPTION = 'Ask who references an asset, or clear the redirectors a move left behind. '
  + 'find_referencers returns every package pointing at the given asset (Asset Registry, headless). '
  + 'fixup_redirectors runs ResavePackages -fixupredirects and reports whether any remain. '
  + 'Use it after moving an asset: a move leaves a redirector and references resolve through it.'

/**
 * @param {any} ctx
 * @param {{ runEditorSession: (args: any) => Promise<any>, defaultTimeoutSeconds?: number }} deps
 */
export function registerAssetRefsTool(ctx, deps) {
  ctx.tools.register(defineTool({
    name: 'ue_asset_refs',
    description: DESCRIPTION,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['find_referencers', 'find_dependencies', 'fixup_redirectors'],
        description: 'find_referencers: packages that reference this asset. find_dependencies: packages this asset '
          + 'references. fixup_redirectors: clear redirectors left by moves.',
      },
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file.',
      },
      assetPath: {
        type: 'string',
        description: 'For the find actions: package path such as /Game/Data/DA_Rifle.',
      },
      folder: {
        type: 'string',
        description: 'For fixup_redirectors: limit the fixup to this content folder, for example /Game/Data. '
          + 'Omit to process the whole project.',
      },
      checkOutFromSourceControl: {
        type: 'boolean',
        description: 'For fixup_redirectors: pass -autocheckout so packages needing a resave are checked out. '
          + 'Defaults to false.',
      },
      timeoutSeconds: {
        type: 'number',
        description: 'Deadline in seconds. Defaults to 600; a whole-project fixup can take a while.',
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
          assetPath: { type: 'string' },
          count: { type: 'integer' },
          assets: { type: 'array', items: { type: 'string' } },
          fixedRedirectors: { type: 'integer' },
          remainingRedirectors: { type: 'integer' },
          affectedPackages: { type: 'array', items: { type: 'string' } },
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
          logPath: { type: 'string' },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderRefs(value) }],
    },
    async execute(args) {
      const timeoutSeconds = args.timeoutSeconds ?? 600
      let project
      try {
        project = inspectUproject(args.uprojectPath)
      } catch (error) {
        return failure(args.action, error)
      }

      if (args.action === 'fixup_redirectors') {
        return fixupRedirectors(args, project, deps, timeoutSeconds)
      }

      // Registry queries run in a headless editor session: the registry is editor-side.
      const workDir = mkdtempSync(join(tmpdir(), 'ue-asset-refs-'))
      try {
        const scriptPath = join(workDir, 'asset_refs.py')
        const requestPath = join(workDir, 'request.json')
        const resultPath = join(workDir, 'result.json')
        writeFileSync(scriptPath, SCRIPT, 'utf8')
        writeFileSync(requestPath, JSON.stringify({
          action: args.action,
          assetPath: args.assetPath ?? '',
          resultPath,
        }), 'utf8')

        const session = await deps.runEditorSession({
          uprojectPath: project.absolute,
          pythonScript: scriptPath,
          timeoutSeconds,
          // sys.argv does not carry extra tokens through -ExecutePythonScript on this
          // engine, so the request travels in the environment.
          env: { UE_CODE_PIPELINE_REQUEST: requestPath },
        })

        if (!existsSync(resultPath)) {
          return {
            success: false,
            action: args.action,
            exitCode: session.exitCode,
            timedOut: session.timedOut,
            steps: [],
            warnings: [],
            errors: [
              session.timedOut
                ? 'the editor session timed out before the query returned'
                : 'the registry query produced no result',
            ],
            ...(session.logPath === undefined ? {} : { logPath: session.logPath }),
          }
        }

        const result = JSON.parse(readFileSync(resultPath, 'utf8'))
        const assets = Array.isArray(result.assets) ? result.assets : []
        return {
          success: (result.errors ?? []).length === 0 && !session.timedOut,
          action: args.action,
          exitCode: session.exitCode,
          timedOut: session.timedOut,
          ...(typeof result.assetPath === 'string' ? { assetPath: result.assetPath } : {}),
          count: assets.length,
          assets,
          steps: Array.isArray(result.steps) ? result.steps : [],
          warnings: Array.isArray(result.warnings) ? result.warnings : [],
          errors: Array.isArray(result.errors) ? result.errors : [],
          ...(session.logPath === undefined ? {} : { logPath: session.logPath }),
          ...(assets.length === 0 && (result.errors ?? []).length === 0
            ? {
              message: 'No referencing packages reported. Confirm the asset exists and that the registry finished '
                + 'loading; a brand-new project can report nothing until assets are scanned once.',
            }
            : {}),
        }
      } catch (error) {
        return failure(args.action, error)
      } finally {
        try {
          rmSync(workDir, { recursive: true, force: true })
        } catch {
          // Scratch cleanup is best-effort.
        }
      }
    },
  }))
}

/**
 * Run the redirector fixup commandlet and report what it did.
 *
 * @param {any} args
 * @param {{ absolute: string, projectDir: string }} project
 * @param {{ runEditorSession: (args: any) => Promise<any> }} deps
 * @param {number} timeoutSeconds
 * @returns {Promise<any>}
 */
async function fixupRedirectors(args, project, deps, timeoutSeconds) {
  /** @type {string[]} */
  const extraArgs = ['-fixupredirects']
  if (typeof args.folder === 'string' && args.folder.startsWith('/')) {
    // The commandlet accepts a package path to scope the resave.
    extraArgs.push(`-package=${args.folder}`)
  }
  if (args.checkOutFromSourceControl === true) extraArgs.push('-autocheckout')

  const session = await deps.runEditorSession({
    uprojectPath: project.absolute,
    commandlet: 'ResavePackages',
    extraArgs,
    timeoutSeconds,
  })

  const output = `${session.stdoutTail ?? ''}\n${session.stderrTail ?? ''}`
  // The commandlet reports counts in its log; recover what it states rather than
  // inventing a number.
  const fixed = firstNumber(output, [
    /(\d+)\s+redirector/i,
    /Fixed\s+up\s+(\d+)/i,
    /(\d+)\s+packages?\s+resaved/i,
  ])
  const remaining = orphanRedirectors(output)

  return {
    success: session.success !== false && !session.timedOut,
    action: 'fixup_redirectors',
    exitCode: session.exitCode,
    timedOut: session.timedOut,
    ...(fixed === undefined ? {} : { fixedRedirectors: fixed }),
    remainingRedirectors: remaining.length,
    affectedPackages: remaining.slice(0, 50),
    steps: [],
    warnings: session.timedOut
      ? ['the fixup was killed by the deadline; some redirectors may remain']
      : [],
    errors: session.success === false
      ? [`ResavePackages -fixupredirects failed with exit code ${session.exitCode}`]
      : [],
    ...(session.logPath === undefined ? {} : { logPath: session.logPath }),
    ...(remaining.length > 0
      ? {
        message: `${remaining.length} redirector(s) still present after the fixup. Re-run, or narrow the scope with `
          + 'the folder argument.',
      }
      : {
        message: 'No redirectors reported after the fixup. A project with none to fix reports nothing, which is not '
          + 'an error.',
      }),
  }
}

/**
 * @param {string} text
 * @param {RegExp[]} patterns
 * @returns {number|undefined}
 */
function firstNumber(text, patterns) {
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (match !== null) {
      const value = Number(match[1])
      if (Number.isFinite(value)) return value
    }
  }
  return undefined
}

/**
 * Redirectors the commandlet named as still present.
 *
 * A redirector is an `ObjectRedirector` package; the commandlet logs them by path.
 *
 * @param {string} text
 * @returns {string[]}
 */
function orphanRedirectors(text) {
  /** @type {Set<string>} */
  const found = new Set()
  const pattern = /(?:LogRedirectors|ObjectRedirector)[^\n]*?(\/Game\/[^\s'"]+)/gi
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    found.add(match[1].replace(/\.$/, ''))
  }
  return [...found]
}

/**
 * @param {string} action
 * @param {unknown} error
 * @returns {any}
 */
function failure(action, error) {
  return {
    success: false,
    action,
    exitCode: -1,
    timedOut: false,
    steps: [],
    warnings: [],
    errors: [error instanceof Error ? error.message : String(error)],
  }
}

/**
 * @param {any} value
 * @returns {string}
 */
function renderRefs(value) {
  const head = value.success ? `${value.action} ok` : `${value.action} failed`
  const lines = [`${head} · exit=${value.exitCode}${value.timedOut ? ' · timedOut' : ''}`]

  if (value.message !== undefined) lines.push(value.message)

  if (Array.isArray(value.assets) && value.assets.length > 0) {
    lines.push('')
    lines.push(`${value.count} package(s):`)
    for (const asset of value.assets.slice(0, 40)) lines.push(`  ${asset}`)
    if (value.assets.length > 40) lines.push(`  … ${value.assets.length - 40} more`)
  }

  if (value.fixedRedirectors !== undefined) lines.push(`redirectors fixed: ${value.fixedRedirectors}`)
  if (value.remainingRedirectors !== undefined) lines.push(`redirectors remaining: ${value.remainingRedirectors}`)
  for (const step of value.steps ?? []) {
    lines.push(`  ${step.ok ? 'ok  ' : 'FAIL'} ${step.step}${step.value === undefined ? '' : ` = ${step.value}`}`)
  }
  for (const warning of value.warnings ?? []) lines.push(`warning: ${warning}`)
  for (const error of value.errors ?? []) lines.push(`error: ${error}`)
  return lines.join('\n')
}