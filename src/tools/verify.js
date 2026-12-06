/**
 * `ue_verify` — run behaviour, not just a build.
 *
 * `ue_compile` answers "does this compile" and `ue_blueprint_export` answers "what
 * shape is the graph". Neither answers the question that decides whether a
 * Blueprint-to-C++ translation is done: does the new code still behave the same way.
 * Only running the behaviour can answer it.
 *
 * This tool runs Unreal's own automation tests headlessly and returns a structured
 * pass/fail list. It deliberately stops there: deciding what "equivalent" means is the
 * caller's job, and a plugin that guessed at equivalence would be giving an opinion, not
 * a result.
 *
 * @module unreal-agentkit/src/tools/verify
 */

// @ts-check

import { defineTool } from '../lib/tool-kit.js'
import { inspectUproject } from '../lib/engine.js'
import { readAutomationReport } from '../lib/automation-report.js'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const DESCRIPTION = 'Run Unreal automation tests headlessly and return a structured pass/fail list with the runtime '
  + 'errors that failed them. Use it to check that behaviour still matches after a translation: a build only proves '
  + 'the code compiles. Compares nothing itself — interpreting the result is the caller\'s job.'

/**
 * @param {any} ctx
 * @param {{ runEditorSession: (args: any) => Promise<any> }} deps
 */
export function registerVerifyTool(ctx, deps) {
  ctx.tools.register(defineTool({
    name: 'ue_verify',
    description: DESCRIPTION,
    parameters: {
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file.',
      },
      filter: {
        type: 'string',
        description: 'Automation filter passed to `Automation RunTests`, for example "Project." or a test name prefix. '
          + 'Defaults to "Project." which matches tests the project defines.',
      },
      nullRhi: {
        type: 'boolean',
        description: 'Pass -nullrhi to the editor. Defaults to true. Set false when the test reads '
          + 'pixels — a Slate capture under -nullrhi writes a correctly sized all-black frame.',
      },
      timeoutSeconds: {
        type: 'number',
        description: 'Deadline for the whole run. Defaults to 900; a test suite can take minutes.',
      },
      extraArgs: {
        type: 'array',
        description: 'Additional editor argv entries appended verbatim.',
        items: { type: 'string' },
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
          durationMs: { type: 'integer' },
          filter: { type: 'string' },
          parsed: { type: 'boolean', required: true },
          source: { type: 'string' },
          reportPath: { type: 'string' },
          counts: {
            type: 'object',
            additionalProperties: false,
            properties: {
              succeeded: { type: 'integer', required: true },
              failed: { type: 'integer', required: true },
              notRun: { type: 'integer', required: true },
              skipped: { type: 'integer', required: true },
              succeededWithWarnings: { type: 'integer', required: true },
            },
          },
          tests: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                path: { type: 'string' },
                state: { type: 'string', required: true },
                duration: { type: 'number' },
                errors: { type: 'integer', required: true },
                warnings: { type: 'integer', required: true },
                messages: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          failures: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                messages: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          crash: {
            type: 'object',
            additionalProperties: false,
            properties: {
              severity: { type: 'string', required: true },
              kind: { type: 'string', required: true },
              message: { type: 'string', required: true },
              hint: { type: 'string', required: true },
            },
          },
          logPath: { type: 'string' },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderVerify(value) }],
    },
    async execute(args) {
      const filter = args.filter === undefined || args.filter.trim().length === 0 ? 'Project.' : args.filter.trim()
      const timeoutSeconds = args.timeoutSeconds ?? 900

      let project
      try {
        project = inspectUproject(args.uprojectPath)
      } catch (error) {
        return failureResult(args.uprojectPath, filter, error)
      }

      // Reports go to a per-run directory under the project's scratch area, so a
      // previous run's results can never be mistaken for this one's.
      const reportDir = join(project.projectDir, 'Saved', 'AgentScratch', 'verify', String(Date.now()))
      mkdirSync(reportDir, { recursive: true })

      try {
        const session = await deps.runEditorSession({
          uprojectPath: project.absolute,
          timeoutSeconds,
          // A test that reads pixels needs a real RHI; `-nullrhi` leaves the render target empty.
          nullRhi: args.nullRhi,
          extraArgs: [
            // `-ExecCmds` runs the test queue then quits, so the session terminates
            // without needing an external kill.
            `-ExecCmds=Automation RunTests ${filter};Quit`,
            `-ReportExportPath=${reportDir}`,
            '-TestExit=Automation Test Queue Empty',
            ...(Array.isArray(args.extraArgs) ? args.extraArgs : []),
          ],
        })

        const report = readAutomationReport(reportDir, `${session.stdoutTail ?? ''}\n${session.stderrTail ?? ''}`)

        const failures = report.tests
          .filter((test) => test.state === 'Fail')
          .map((test) => ({ name: test.name, messages: test.messages }))

        // A run that produced no results is not a pass. Saying so is the whole point:
        // an empty suite silently "succeeding" is how a broken verifier ships.
        const noResults = report.tests.length === 0
        const success = !session.timedOut && report.failed === 0 && !noResults

        return {
          success,
          exitCode: session.exitCode,
          timedOut: session.timedOut,
          durationMs: session.durationMs,
          filter,
          parsed: report.parsed,
          source: report.source,
          ...(report.reportPath === undefined ? {} : { reportPath: report.reportPath }),
          counts: {
            succeeded: report.succeeded,
            failed: report.failed,
            notRun: report.notRun,
            skipped: report.skipped,
            succeededWithWarnings: report.succeededWithWarnings,
          },
          tests: report.tests.map((test) => ({
            name: test.name,
            ...(test.path === undefined ? {} : { path: test.path }),
            state: test.state,
            ...(test.duration === undefined ? {} : { duration: test.duration }),
            errors: test.errors,
            warnings: test.warnings,
            messages: test.messages,
          })),
          failures,
          ...(session.crash === undefined ? {} : {
            crash: {
              severity: session.crash.severity,
              kind: session.crash.kind,
              message: session.crash.message,
              hint: session.crash.hint,
            },
          }),
          ...(session.logPath === undefined ? {} : { logPath: session.logPath }),
          ...(noResults
            ? {
              message: `No automation tests matched "${filter}". Nothing was verified — widen the filter or confirm `
                + 'the project defines tests.',
            }
            : {}),
        }
      } catch (error) {
        return failureResult(args.uprojectPath, filter, error)
      } finally {
        // The report is read before this runs; the directory is scratch.
        try {
          rmSync(reportDir, { recursive: true, force: true })
        } catch {
          // A leftover scratch directory is not worth failing the call.
        }
      }
    },
  }))
}

/**
 * @param {string} uprojectPath
 * @param {string} filter
 * @param {unknown} error
 * @returns {any}
 */
function failureResult(uprojectPath, filter, error) {
  return {
    success: false,
    exitCode: -1,
    timedOut: false,
    filter,
    parsed: false,
    source: 'report',
    counts: { succeeded: 0, failed: 0, notRun: 0, skipped: 0, succeededWithWarnings: 0 },
    tests: [],
    failures: [],
    message: `${error instanceof Error ? error.message : String(error)} (uprojectPath: ${uprojectPath})`,
  }
}

/**
 * @param {any} value
 * @returns {string}
 */
function renderVerify(value) {
  if (value.message !== undefined && value.success !== true) {
    const lines = [`verify: ${value.message}`]
    if (value.crash !== undefined) lines.push(`EDITOR CRASH (${value.crash.kind}): ${value.crash.message}`)
    return lines.join('\n')
  }

  const counts = value.counts ?? { succeeded: 0, failed: 0, notRun: 0, skipped: 0, succeededWithWarnings: 0 }
  const head = value.success ? 'verification passed' : 'verification failed'
  const lines = [
    `${head} · ${counts.succeeded} passed · ${counts.failed} failed · ${counts.notRun} not run · `
      + `${counts.skipped} skipped · filter "${value.filter}" · ${value.source}`,
  ]

  if (value.crash !== undefined) {
    lines.push(`EDITOR CRASH (${value.crash.kind}): ${value.crash.message}`)
    lines.push(`hint: ${value.crash.hint}`)
  }

  if ((value.failures ?? []).length > 0) {
    lines.push('')
    lines.push('failures:')
    for (const failure of value.failures) {
      lines.push(`  ${failure.name}`)
      for (const message of failure.messages.slice(0, 6)) lines.push(`    ${message.slice(0, 200)}`)
      if (failure.messages.length === 0) lines.push('    (no assertion text captured)')
    }
  }

  const passed = (value.tests ?? []).filter((/** @type {any} */ test) => test.state === 'Success')
  if (passed.length > 0 && passed.length <= 12) {
    lines.push('')
    lines.push('passed:')
    for (const test of passed) lines.push(`  + ${test.name}`)
  }

  if (value.logPath !== undefined) lines.push('')
  if (value.logPath !== undefined) lines.push(`log: ${value.logPath}`)
  return lines.join('\n')
}