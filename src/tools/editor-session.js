/**
 * `ue_editor_session` — run one headless UnrealEditor-Cmd invocation.
 *
 * This is the fast cold-start primitive: launch the commandlet or Python script,
 * wait for natural exit, and on timeout kill the whole tree and verify quiescence.
 * Process exit *is* the session end, so there is no separate close tool.
 *
 * @module unreal-agentkit/src/tools/editor-session
 */

// @ts-check

import { defineTool } from '../lib/tool-kit.js'
import { resolveEngineLayout, inspectUproject, readEngineAssociation, hostPlatform } from '../lib/engine.js'
import { runProcess, sweepStaleEditors } from '../lib/process.js'
import { detectCrash } from '../lib/crash.js'
import { editorSessionMeta } from '../lib/ui-meta.js'
import { liveLogPath } from '../lib/log-read.js'
import { describeBusy } from '../lib/gate.js'
import { dirname } from 'node:path'
import { existsSync } from 'node:fs'

/**
 * @typedef {object} EditorDeps
 * @property {string|undefined} configuredEngineRoot
 * @property {number} defaultTimeoutSeconds
 * @property {ReturnType<typeof createSessionRunner>}
 */

const DESCRIPTION = 'Run UnrealEditor-Cmd headless for one commandlet or Python script and return its exit facts. '
  + 'Timeout kills the whole process tree and verifies no instance survives, so the next launch is not blocked. '
  + 'The session ends when the process exits; there is nothing to close.'

/**
 * Flags that make the editor deterministic and non-interactive without a GUI.
 * `-stdout`/`-FullStdOutLogOutput` route the log to the streams this tool reads.
 */
export const HEADLESS_FLAGS = [
  '-unattended',
  '-nop4',
  '-nosplash',
  '-nullrhi',
  '-NoSound',
  '-stdout',
  '-FullStdOutLogOutput',
]

/**
 * The headless flag set, with `-nullrhi` optional.
 *
 * `-nullrhi` makes a session deterministic and cheap, and it is the right default. It also
 * means the render target holds nothing, so `TakeScreenshot` returns a correctly sized
 * all-black buffer — a capture that reports success and is useless. Anything that reads
 * pixels must run without it.
 *
 * @param {boolean|undefined} nullRhi Default true.
 * @returns {string[]}
 */
export function headlessFlags(nullRhi) {
  return nullRhi === false ? HEADLESS_FLAGS.filter((flag) => flag !== '-nullrhi') : [...HEADLESS_FLAGS]
}

/**
 * @param {any} ctx
 * @param {EditorDeps} deps
 */
export function registerEditorSessionTool(ctx, deps) {
  ctx.tools.register(defineTool({
    name: 'ue_editor_session',
    description: DESCRIPTION,
    parameters: {
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file the editor opens.',
      },
      commandlet: {
        type: 'string',
        description: 'Commandlet to run, passed as -run=<commandlet>, for example "ResavePackages".',
      },
      pythonScript: {
        type: 'string',
        description: 'Absolute path to a Python script, passed as -ExecutePythonScript=<script>.',
      },
      extraArgs: {
        type: 'array',
        description: 'Additional argv entries appended verbatim, for example ["-Map=/Game/Maps/Test"].',
        items: { type: 'string' },
      },
      nullRhi: {
        type: 'boolean',
        description: 'Pass -nullrhi. Defaults to true: deterministic and fastest, but the render '
          + 'target stays empty, so anything that reads pixels (a Slate capture) gets a black frame. '
          + 'Set false for a capture.',
      },
      timeoutSeconds: {
        type: 'number',
        description: `Deadline in seconds. Defaults to ${deps.defaultTimeoutSeconds}. On expiry the tree is killed and timedOut is true.`,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          exitCode: { type: 'integer', required: true },
          timedOut: { type: 'boolean', required: true },
          durationMs: { type: 'integer', required: true },
          stdoutTail: { type: 'string', required: true },
          stderrTail: { type: 'string', required: true },
          truncated: { type: 'boolean', required: true },
          meta: {
            type: 'object',
            additionalProperties: true,
            description: 'Bounded card metadata: kind, status (a timeout and a crash stay distinct), '
              + 'duration and the crash summary when there is one.',
          },
          residuals: { type: 'array', items: { type: 'string' } },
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
              stack: { type: 'array', items: { type: 'string' } },
              hint: { type: 'string', required: true },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderSession(value) }],
      presentationMeta: (_args, value) => value.meta,
    },
    async execute(args) {
      const timeoutSeconds = args.timeoutSeconds ?? deps.defaultTimeoutSeconds
      return deps.runner({
        uprojectPath: args.uprojectPath,
        commandlet: args.commandlet,
        pythonScript: args.pythonScript,
        extraArgs: args.extraArgs ?? [],
        nullRhi: args.nullRhi,
        timeoutSeconds,
      })
    },
  }))
}

/**
 * Build the shared session runner. The blueprint export fallback calls this too,
 * so one implementation owns argv shape, teardown and exit facts.
 * @param {EditorDeps} deps
 * @returns {(request: {
 *   uprojectPath: string,
 *   commandlet?: string,
 *   pythonScript?: string,
 *   extraArgs?: string[],
 *   timeoutSeconds: number,
 * }) => Promise<any>}
 */
export function createSessionRunner(deps) {
  return async function runSession(request) {
    // An editor session holds the module DLLs of its engine, and UBT is single
    // instance per engine, so a build cannot run beside it. Both operations take the
    // same exclusive lease; this is the half that covers every editor path, including
    // the ones the asset and blueprint tools reach through this runner.
    if (deps.gate !== undefined) {
      const lease = await deps.gate.run({
        engineRoot: engineRootFor(deps, request.uprojectPath),
        // An editor holds only its own project's DLLs, so it takes the project lease and not the
        // engine one — that is what stops it blocking another project's build.
        projectDir: dirname(request.uprojectPath),
        kind: 'editor',
        label: describeSessionLabel(request),
        waitMs: (request.waitSeconds ?? EDITOR_BUSY_WAIT_SECONDS) * 1000,
      }, () => runSessionInner(request))
      if (!lease.ok) {
        return busyResult(lease.busy, 'an editor session', lease.resource)
      }
      return lease.value
    }
    return runSessionInner(request)
  }

  async function runSessionInner(request) {
    try {
      const project = inspectUproject(request.uprojectPath)
      const engine = resolveEngineLayout({
        configuredRoot: deps.configuredEngineRoot,
        engineAssociation: readEngineAssociation(project.absolute),
      })

      /** @type {string[]} */
      const editorArgs = [project.absolute, ...headlessFlags(request.nullRhi)]

      if (request.commandlet !== undefined && request.commandlet.trim().length > 0) {
        editorArgs.push(`-run=${request.commandlet.trim()}`)
      }
      if (request.pythonScript !== undefined && request.pythonScript.trim().length > 0) {
        // The engine ignores `-ExecutePythonScript` when the file is not there: the session exits 0,
        // prints nothing, and looks exactly like a script whose output was not captured. So the path
        // is checked here, where a wrong one can be reported as itself.
        const scriptPath = request.pythonScript.trim()
        if (!existsSync(scriptPath)) {
          return {
            success: false,
            exitCode: -1,
            timedOut: false,
            durationMs: 0,
            stdoutTail: '',
            stderrTail: `the python script was not found: ${scriptPath}\n`
              + 'Unreal does not report a missing -ExecutePythonScript; it skips it and exits 0, so this '
              + 'check is what turns that into an answer. On Windows the engine does not interpret a '
              + 'POSIX-style path such as /tmp/script.py — pass a drive path or let the caller write the '
              + 'script into a real temporary directory.',
            truncated: false,
            residuals: [],
            meta: editorSessionMeta({ success: false, exitCode: -1, timedOut: false, durationMs: 0 }),
          }
        }
        editorArgs.push(`-ExecutePythonScript=${scriptPath}`)
      }
      if (request.extraArgs !== undefined) {
        for (const extra of request.extraArgs) editorArgs.push(extra)
      }

      const sessionStartedAt = Date.now()
      const result = await runProcess({
        file: engine.editorCmd,
        args: editorArgs,
        cwd: project.projectDir,
        timeoutSeconds: request.timeoutSeconds,
        ...(request.env === undefined ? {} : { env: request.env }),
      })

      // A timed-out kill can still leave an instance; sweep before reporting so the
      // caller never inherits a held single-instance lock.
      let residuals = result.residuals
      if (result.timedOut) {
        const swept = await sweepStaleEditors()
        residuals = [...new Set([...residuals, ...swept.map((s) => s.pid.toString())])]
      }

      // Only a session this plugin started is inspected; a crash here is ours to
      // explain, and reporting it is the whole point of this block.
      const crash = detectCrash({
        exitCode: result.exitCode,
        signal: result.signal,
        timedOut: result.timedOut,
        stdoutTail: result.stdoutTail,
        stderrTail: result.stderrTail,
        projectDir: project.projectDir,
        startedAt: sessionStartedAt,
      })

      return {
        success: result.success,
        exitCode: result.exitCode ?? -1,
        timedOut: result.timedOut,
        durationMs: result.durationMs,
        stdoutTail: result.stdoutTail.slice(-8000),
        stderrTail: result.stderrTail.slice(-8000),
        truncated: result.truncated,
        residuals,
        // Point the caller at the log it can keep reading with ue_log, even after
        // the process is gone.
        logPath: liveLogPath(project.projectDir, project.projectName),
        ...(crash === null ? {} : { crash }),
        // `timedOut` and a crash stay distinct here: the card renders them as different states,
        // because one means "raise the deadline" and the other means "read the crash report".
        meta: editorSessionMeta({
          success: result.success,
          exitCode: result.exitCode ?? -1,
          timedOut: result.timedOut,
          durationMs: result.durationMs,
          ...(crash === null ? {} : { crash }),
          residuals: residuals.length,
        }),
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      /** @type {string|undefined} */
      const code = error instanceof Error && 'code' in error ? String(error.code) : undefined
      return {
        success: false,
        exitCode: -1,
        timedOut: false,
        durationMs: 0,
        stdoutTail: '',
        stderrTail: `${code === undefined ? '' : `${code}: `}${message}`,
        truncated: false,
        residuals: [],
      }
    }
  }
}

/** How long an editor session waits for a busy engine before failing. */
export const EDITOR_BUSY_WAIT_SECONDS = 60

/**
 * @param {any} deps
 * @param {string} uprojectPath
 * @returns {string}
 */
function engineRootFor(deps, uprojectPath) {
  try {
    const project = inspectUproject(uprojectPath)
    return resolveEngineLayout({
      configuredRoot: deps.configuredEngineRoot,
      engineAssociation: readEngineAssociation(project.absolute),
    }).engineRoot
  } catch {
    // An unresolvable engine still needs a key; the project path is a stable one.
    return `unknown:${uprojectPath}`
  }
}

/**
 * @param {any} request
 * @returns {string}
 */
function describeSessionLabel(request) {
  if (request.commandlet !== undefined) return `commandlet ${request.commandlet}`
  if (request.pythonScript !== undefined) return 'python script'
  return 'editor session'
}

/**
 * @param {import('../lib/gate.js').LeaseHolder} holder
 * @param {string} wanted
 * @returns {any}
 */
function busyResult(holder, wanted, resource) {
  return {
    success: false,
    exitCode: -1,
    timedOut: false,
    durationMs: 0,
    stdoutTail: '',
    stderrTail: describeBusy(holder, wanted, resource),
    truncated: false,
    residuals: [],
    busy: {
      kind: holder.kind,
      label: holder.label,
      heldForSeconds: Math.max(1, Math.round((Date.now() - holder.since) / 1000)),
    },
  }
}

/**
 * @param {any} value
 * @returns {string}
 */
function renderSession(value) {
  const lines = []
  // Same reason as ue_compile: the transcript line is the presentation that always works, so it
  // leads with the state a reader scans for. A timeout and a crash are different states on purpose.
  const fatalCrash = value.crash !== undefined && value.crash.severity !== 'ensure'
  const glyph = value.timedOut || fatalCrash || !value.success ? '✕' : '✓'
  const label = value.timedOut
    ? '会话超时（进程已强杀）'
    : fatalCrash
      ? '编辑器崩溃'
      : value.success
        ? '会话完成'
        : '会话失败'
  const parts = [`${(value.durationMs / 1000).toFixed(1)}s`]
  if (value.crash !== undefined) parts.push(value.crash.severity === 'ensure' ? 'ensure（已处理）' : `crash ${value.crash.kind ?? ''}`.trim())
  if ((value.residuals ?? []).length > 0) parts.push(`残留 ${value.residuals.length}`)
  lines.push(`${glyph} ${label} · ${parts.join(' · ')}`)
  lines.push(`exit=${value.exitCode}${value.timedOut ? ' · timedOut=true' : ''}`)
  if (value.truncated) lines.push('Output was truncated to its tail.')
  if (value.residuals.length > 0) lines.push(`Residual processes killed: ${value.residuals.join(', ')}`)
  if (typeof value.logPath === 'string') lines.push(`log: ${value.logPath} (read more with ue_log)`)

  if (value.crash !== undefined) {
    lines.push('')
    if (value.crash.severity === 'ensure') {
      lines.push(`EDITOR ENSURE (handled, not fatal): ${value.crash.message}`)
    } else {
      lines.push(`EDITOR CRASH (${value.crash.kind}): ${value.crash.message}`)
    }
    if (value.crash.dumpPath !== undefined) lines.push(`report: ${value.crash.dumpPath}`)
    // The report itself is XML plus a minidump; the log-derived frames are what an
    // agent can actually read.
    if ((value.crash.stack ?? []).length > 0) {
      lines.push('stack:')
      for (const frame of value.crash.stack) lines.push(`  ${frame}`)
    }
    lines.push(`hint: ${value.crash.hint}`)
  }

  const stderr = value.stderrTail.trim()
  if (stderr.length > 0) {
    lines.push('')
    lines.push('stderr tail:')
    lines.push(stderr)
  }

  const stdout = value.stdoutTail.trim()
  if (stdout.length > 0) {
    lines.push('')
    lines.push('stdout tail:')
    lines.push(stdout)
  }

  return lines.join('\n')
}
