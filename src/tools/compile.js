/**
 * `ue_compile` — build one Unreal target under an exclusive engine lease.
 *
 * Build orchestration: resolve the engine, run UnrealBuildTool while holding the
 * engine's lease, parse the merged output into structured diagnostics, and report
 * exit facts.
 *
 * The lease unit is the engine, not a module, because that is what the toolchain
 * enforces: `BuildMode` is `SingleInstance` and its mutex name is derived from the
 * UBT assembly path, so every build from one engine serializes inside UBT itself. A
 * module-level lock would promise parallelism UBT cannot deliver, and would not cover
 * the real conflict — an editor session holding the module DLLs.
 *
 * @module unreal-agentkit/src/tools/compile
 */

// @ts-check

import { defineTool } from '../lib/tool-kit.js'
import { resolveEngineLayout, inspectUproject, readEngineAssociation, hostPlatform } from '../lib/engine.js'
import { runProcess } from '../lib/process.js'
import { decideBuildSuccess, parseCompileOutput, summarizeBuild, groupDiagnostics, describeBuildState, compileModeArgs } from '../lib/compile-parser.js'
import { looksLikeDllLock, mentionsLiveCoding, lockedFileFrom, describeLock, retryDelayMs, shouldRetry } from '../lib/dll-lock.js'
import { pickDefaultTarget, buildTargetString } from '../lib/targets.js'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { describeBusy } from '../lib/gate.js'
import { readClaims, sessionIdOf, releaseAutoClaims } from '../lib/claims.js'
import { compileMeta } from '../lib/ui-meta.js'
import { findEditorsOnProject } from '../lib/editor-processes.js'
import {
  attributeErrors, snapshotFiles, recordBuild, detectExternalChanges,
} from '../lib/build-attribution.js'
import { discoverFiles } from '../lib/cpp-index.js'
import { relative } from 'node:path'
import { suggestFixes, groupByFile, moduleCandidates, discoverModuleNames } from '../lib/compile-suggestions.js'

/**
 * @typedef {object} CompileDeps
 * @property {import('../lib/gate.js').EngineGate} gate
 * @property {string|undefined} configuredEngineRoot
 * @property {number} defaultTimeoutSeconds
 */

/** Per-stream log retention for a build; diagnostics can be hundreds of KB. */
const COMPILE_TAIL_BYTES = 4 * 1024 * 1024

const DESCRIPTION = 'Build one Unreal target with UnrealBuildTool and return structured diagnostics. '
  + 'Builds on the same engine are serialized, because UnrealBuildTool is single-instance per engine and an '
  + 'editor session locks the module DLLs; a build waits for it or reports the engine as busy. '
  + 'Compilation runs headless through UnrealBuildTool, never through a live editor. '
  + 'A successful build reports buildState (up-to-date, rebuilt or linked). In every success case the '
  + 'DLL is current: do not delete Binaries or Intermediate to force a rebuild — use clean:true for that.'

/**
 * @param {any} ctx
 * @param {CompileDeps} deps
 */
export function registerCompileTool(ctx, deps) {
  ctx.tools.register(defineTool({
    name: 'ue_compile',
    description: DESCRIPTION,
    parameters: {
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file.',
      },
      target: {
        type: 'string',
        description: 'UnrealBuildTool target plus platform and configuration, for example "MyGameEditor Win64 Development". '
          + 'Omit to build the project\'s Editor target with the default platform and configuration.',
      },
      module: {
        type: 'string',
        description: 'Label for this build in status output. It is not a lock key: UnrealBuildTool builds every module '
          + 'of the target, and it is single-instance per engine, so all builds on one engine serialize regardless of module.',
      },
      waitSeconds: {
        type: 'number',
        description: 'How long to wait when the engine is busy with another build or an editor session. '
          + 'Defaults to 120; 0 fails immediately with a busy result.',
      },
      platform: {
        type: 'string',
        description: 'Target platform when target is omitted. Defaults to the host platform (Win64 on Windows).',
      },
      configuration: {
        type: 'string',
        description: 'Build configuration when target is omitted. Defaults to Development.',
      },
      timeoutSeconds: {
        type: 'number',
        description: `Build deadline in seconds. Defaults to ${deps.defaultTimeoutSeconds}. On expiry the build tree is killed and timedOut is true.`,
      },
      clean: {
        type: 'boolean',
        description: 'Rebuild from clean by passing -Clean to UnrealBuildTool. Defaults to false (incremental).',
      },
      singleFile: {
        type: 'string',
        description: 'Compile one source file instead of the whole target. Takes an absolute path to a '
          + '.cpp or .h and passes -SingleFile=<path> to UBT. Single files always rebuild regardless of '
          + 'timestamp and are NOT linked, so this cannot surface linker errors. Best-effort detection '
          + 'refuses a path outside the project. Header files need buildDependents:true to recompile '
          + 'the .cpp files that include them.',
      },
      buildDependents: {
        type: 'boolean',
        description: 'With singleFile: pass -SingleFileBuildDependents, so a header also rebuilds every '
          + '.cpp that includes it. Defaults to false.',
      },
      vsAlign: {
        type: 'boolean',
        description: 'Invoke UBT with the same -FromMsBuild and -architecture flags Visual Studio uses, '
          + 'so agent and VS builds share a makefile fingerprint and neither invalidates the other. '
          + 'Defaults to true; set false for the raw UBT form.',
      },
      noPch: {
        type: 'boolean',
        description: 'Pass -NoPCH to UnrealBuildTool. Off by default. Turn it on to expose includes that '
          + 'a precompiled header was supplying implicitly — a file may compile in one configuration '
          + 'and fail in another because of those hidden dependencies.',
      },
      ignoreOpenEditor: {
        type: 'boolean',
        description: 'Build even when an Unreal Editor already has this project open. Defaults to false: '
          + 'that editor holds the module DLLs, so the link would fail with LNK1104 after the compile. '
          + 'Detection is best-effort and only refuses when it is confident.',
      },
      retryOnDllLock: {
        type: 'boolean',
        description: 'Retry the build when a DLL/PDB is held by another process. Defaults to true; set false to fail fast.',
      },
      maxLockRetries: {
        type: 'number',
        description: 'Maximum DLL-lock retries when retryOnDllLock is enabled. Defaults to 3.',
      },
      errorsOnly: {
        type: 'boolean',
        description: 'Return only error diagnostics, dropping warnings. Defaults to false; useful when feeding the '
          + 'result straight back into a fix attempt.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          buildState: { type: 'string' },
          buildHint: { type: 'string' },
          exitCode: { type: 'integer', required: true },
          timedOut: { type: 'boolean', required: true },
          durationMs: { type: 'integer', required: true },
          errors: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                file: { type: 'string' },
                line: { type: 'integer' },
                severity: { type: 'string', required: true },
                message: { type: 'string', required: true },
                code: { type: 'string' },
              },
            },
          },
          groups: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                kind: { type: 'string', required: true },
                count: { type: 'integer', required: true },
                sample: { type: 'string', required: true },
                files: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          errorCount: { type: 'integer', required: true },
          warningCount: { type: 'integer', required: true },
          lockedBy: {
            type: 'object',
            additionalProperties: false,
            properties: {
              file: { type: 'string' },
              liveCoding: { type: 'boolean', required: true },
              reason: { type: 'string', required: true },
              hint: { type: 'string', required: true },
            },
          },
          attempts: { type: 'integer', required: true },
          target: { type: 'string' },
          module: { type: 'string' },
          singleFile: { type: 'string' },
          singleFileMode: { type: 'boolean' },
          noPch: { type: 'boolean' },
          vsAligned: { type: 'boolean' },
          flags: { type: 'array', items: { type: 'string' } },
          ignoredFlags: { type: 'array', items: { type: 'string' } },
          unclassified: {
            type: 'array',
            items: { type: 'string' },
          },
          rawStderrTail: { type: 'string' },
          residuals: {
            type: 'array',
            items: { type: 'string' },
          },
          warnings: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                count: { type: 'integer', required: true },
                sample: { type: 'string', required: true },
              },
            },
          },
          busy: {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string', required: true },
              label: { type: 'string', required: true },
              heldForSeconds: { type: 'integer', required: true },
            },
          },
          nearTimeout: { type: 'boolean' },
          byFile: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                file: { type: 'string', required: true },
                errors: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      line: { type: 'integer' },
                      severity: { type: 'string', required: true },
                      code: { type: 'string' },
                      message: { type: 'string', required: true },
                    },
                  },
                },
              },
            },
          },
          buildCs: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                module: { type: 'string', required: true },
                file: { type: 'string', required: true },
                content: { type: 'string' },
              },
            },
          },
          meta: {
            type: 'object',
            additionalProperties: true,
            description: 'Bounded card metadata recorded on the tool result: kind, status, counts and the '
              + 'first few diagnostics. The chat card reads it, so the result text is not re-parsed.',
          },
          attribution: {
            type: 'object',
            additionalProperties: false,
            properties: {
              mine: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    file: { type: 'string', required: true },
                    line: { type: 'integer' },
                    message: { type: 'string', required: true },
                    code: { type: 'string' },
                  },
                },
              },
              others: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    file: { type: 'string', required: true },
                    line: { type: 'integer' },
                    message: { type: 'string', required: true },
                    code: { type: 'string' },
                    owner: { type: 'string', required: true },
                  },
                },
              },
              unowned: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    file: { type: 'string', required: true },
                    line: { type: 'integer' },
                    message: { type: 'string', required: true },
                    code: { type: 'string' },
                  },
                },
              },
              instructions: { type: 'array', items: { type: 'string' } },
            },
          },
          environmentChanged: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true },
                owner: { type: 'string' },
              },
            },
          },
          session: { type: 'string' },
          suggestions: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                rule: { type: 'string', required: true },
                reason: { type: 'string', required: true },
                fix: { type: 'string', required: true },
                file: { type: 'string' },
                line: { type: 'integer' },
                includeThis: { type: 'string' },
                addToBuildCs: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderCompile(value) }],
      // The card reads this, not the value's own `meta` field: the Host only records what this
      // projection returns.
      presentationMeta: (_args, value) => value.meta,
    },
    async execute(args, exec) {
      const timeoutSeconds = args.timeoutSeconds ?? deps.defaultTimeoutSeconds

      // A bad project path is a caller mistake, not an exception: report it in the
      // same result shape the caller already handles for a failed build.
      let project
      try {
        project = inspectUproject(args.uprojectPath)
      } catch (error) {
        return buildFailure(error)
      }

      // A single file must be a real source file inside this project. UBT accepts a path from
      // anywhere, so without this check a typo or a path from another project would compile a file
      // that is not part of the target and report a verdict that has nothing to do with the build.
      if (typeof args.singleFile === 'string' && args.singleFile.length > 0) {
        const file = resolve(args.singleFile)
        const sourceRoot = resolve(project.projectDir, 'Source')
        if (!/\.(cpp|cc|cxx|h|hpp|inl)$/i.test(file) || !existsSync(file)) {
          return buildFailure(new Error(
            `singleFile must be an existing .cpp or .h file, got: ${args.singleFile}`))
        }
        if (!file.startsWith(sourceRoot + sep)) {
          return buildFailure(new Error(
            `singleFile must be inside ${sourceRoot}; got ${file}. Files outside this project's Source tree are not part of the target.`))
        }
      }

      // One-call usage: with no target, build the project's Editor target so the
      // caller gets a compiler verdict without reconstructing a UBT string.
      let targetString = args.target
      if (targetString === undefined || targetString.trim().length === 0) {
        const picked = pickDefaultTarget(project.projectDir)
        if (picked.target === undefined) {
          return buildFailure(new Error(
            `cannot infer a build target: ${picked.reason}. Pass target explicitly, for example "MyGameEditor Win64 Development".`))
        }
        const platform = args.platform ?? (hostPlatform() === 'win32' ? 'Win64' : hostPlatform() === 'darwin' ? 'Mac' : 'Linux')
        const configuration = args.configuration ?? 'Development'
        targetString = buildTargetString(picked.target, platform, configuration)
      }

      // `module` is a label, not a lock key. UnrealBuildTool is single-instance per
      // engine install and a build compiles every module of the target, so the only
      // honest unit is the engine.
      const label = args.module === undefined ? project.projectName : `${project.projectName}/${args.module}`

      const session = sessionIdOf(exec)
      const claims = readClaims(project.projectDir)

      /** Convert an absolute diagnostic path to a project-relative one. */
      const toProjectPath = (/** @type {string} */ file) => {
        const normalized = file.replace(/\\/g, '/')
        const absolute = project.projectDir.replace(/\\/g, '/')
        return normalized.toLowerCase().startsWith(`${absolute.toLowerCase()}/`)
          ? normalized.slice(absolute.length + 1)
          : normalized
      }

      // Snapshot before the build: comparing it afterwards is what detects that the ground
      // moved while this session was not the one moving it.
      let preSnapshot = {}
      let environmentChanged = []
      try {
        const sourceFiles = discoverFiles(project.projectDir).map((file) => file.relative)
        preSnapshot = snapshotFiles(project.projectDir, sourceFiles)
        environmentChanged = detectExternalChanges({
          projectDir: project.projectDir,
          session,
          claims,
          current: preSnapshot,
        })
      } catch {
        // Change detection is a convenience; a failure must not block the build.
        environmentChanged = []
      }

      const retryOnLock = args.retryOnDllLock !== false
      const maxAttempts = retryOnLock ? Math.max(1, args.maxLockRetries ?? 3) : 1

      let engine
      try {
        engine = resolveEngineLayout({
          configuredRoot: deps.configuredEngineRoot,
          engineAssociation: readEngineAssociation(project.absolute),
        })
      } catch (error) {
        return buildFailure(error)
      }

      // The lease only knows about sessions this plugin started. An editor the user launched holds
      // the same DLLs, so a build of this project would link-fail long after it began. Refusing now
      // is the difference between a one-line answer and a twelve-minute LNK1104.
      if (args.ignoreOpenEditor !== true) {
        const open = await findEditorsOnProject({ projectDir: project.projectDir })
        if (open.matches.length > 0) {
          return buildBlockedByEditor(open.matches, project.projectName)
        }
      }

      const gated = await deps.gate.run({
        engineRoot: engine.engineRoot,
        // A build owns this project's module DLLs and contends for UBT's per-engine mutex.
        projectDir: project.projectDir,
        kind: 'build',
        label,
        waitMs: (args.waitSeconds ?? COMPILE_BUSY_WAIT_SECONDS) * 1000,
      }, async () => {
        try {

          // The target string is three separate argv entries (`Target Platform
          // Configuration`). Passing it as one quoted argument makes UBT see a single
          // unknown target and fail immediately with almost no output.
          const targetParts = targetString.trim().split(/\s+/)
          // -NoLiveCoding is deliberately absent. It is folded into the makefile fingerprint —
          // a full-build A/B on TrackSim reproduced "command line arguments changed" when adding it,
          // then again when removing it, so an agent build and a VS build would keep invalidating
          // each other's makefile. -FromMsBuild / -architecture / -WaitMutex / -VeryVerbose are not.
          const buildArgs = [...targetParts, project.absolute, '-WaitMutex', '-NoHotReload', '-Progress']
          buildArgs.push(...compileModeArgs(args))

          let attempt = 0
          let result
          let parsed
          let lockInfo
          // The merged output is produced inside the retry loop but consumed after it.
          let mergedOutput = ''

          for (;;) {
            attempt += 1
            result = await runProcess({
              file: engine.ubt,
              args: buildArgs,
              cwd: project.projectDir,
              timeoutSeconds,
              // A UBT log is far larger than the default 8 KiB tail, and the
              // diagnostics sit above the trailing "Result: Failed" line. Keeping
              // only the tail would drop every real error.
              tailBytes: COMPILE_TAIL_BYTES,
            })

            const merged = `${result.stdoutTail}\n${result.stderrTail}`
            mergedOutput = merged
            parsed = parseCompileOutput(merged)

            if (result.timedOut) break
            if (result.exitCode === 0 && parsed.counts.error === 0) break
            if (!looksLikeDllLock(merged)) break

            const liveCoding = mentionsLiveCoding(merged)
            lockInfo = {
              ...(lockedFileFrom(merged) === undefined ? {} : { file: lockedFileFrom(merged) }),
              liveCoding,
              ...describeLock({ file: lockedFileFrom(merged), liveCoding }),
            }
            if (!shouldRetry(attempt, maxAttempts)) break
            await sleep(retryDelayMs(attempt))
          }

          // UBT names an argument it does not understand; surface that rather than
          // implying every requested flag took effect.
          const ignored = [...new Set(
            [...mergedOutput.matchAll(/[Uu]nknown (?:command line )?argument[^:\n]*[:\s]+['"]?(-[\w=]+)/g)]
              .map((match) => match[1]),
          )]

          const success = decideBuildSuccess({
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            counts: parsed.counts,
          })

          // A caller about to fix the build wants errors, not the warning noise that
          // usually surrounds them — but a dropped warning list must not become a
          // dropped *fact*: deprecation warnings predict the next build failure, so
          // their count and one example survive in a separate field.
          const allErrors = parsed.errors.filter((entry) => entry.severity === 'error')
          const allWarnings = parsed.errors.filter((entry) => entry.severity === 'warning')
          const reported = args.errorsOnly === true ? allErrors : parsed.errors

          // A build can fail with no diagnostic that matches a compiler pattern — UBT refusing a
          // target, a project-file problem, a missing module. Returning `success: false` with an
          // empty error list leaves the caller with nothing to act on, so the failure itself
          // becomes the error.
          if (!success && result.timedOut !== true && reported.length === 0) {
            const detail = [...parsed.unclassified].reverse().find((line) => line.trim().length > 0)
              ?? String(result.stderrTail ?? '').trim().split('\n').filter((line) => line.trim().length > 0).pop()
              ?? ''
            reported.push({
              severity: 'error',
              message: detail.length > 0
                ? `build failed (exit ${result.exitCode ?? '?'}) without a compiler diagnostic: ${detail.slice(0, 600)}`
                : `build failed with exit ${result.exitCode ?? '?'} and produced no diagnostic output`,
            })
          }
          const warnings = allWarnings.length === 0
            ? []
            : [{ count: allWarnings.length, sample: `${allWarnings[0].file ?? ''}${allWarnings[0].file === undefined ? '' : ' '}${allWarnings[0].message}`.trim() }]

          // Attribution runs on the reported set: which session owns each failing file.
          const attributionForBuild = attributeErrors({ errors: reported, claims, session, toProjectPath })

          // A successful build proves this session's own files compile, so the claims it acquired by
          // writing them have done their job. A *failed* build keeps them: attributing the errors is
          // exactly what is still needed. Hand-made claims are never touched.
          if (success) {
            try {
              releaseAutoClaims({ projectDir: project.projectDir, session })
            } catch {
              // A failed cleanup must not fail a build that already succeeded.
            }
          }

          // Record what this build saw, so the next build can tell whether the ground moved
          // and so the write guard knows which files a broken change already touched. The
          // files recorded are the *attributed* ones: the guard must block the header a
          // caller would edit, not the intermediate manifest the diagnostic named.
          try {
            const attributed = [
              ...attributionForBuild.mine,
              ...attributionForBuild.others,
              ...attributionForBuild.unowned,
            ]
            recordBuild({
              projectDir: project.projectDir,
              session,
              snapshots: preSnapshot,
              errorFiles: attributed
                .map((entry) => entry.file)
                .filter((file) => typeof file === 'string' && file.length > 0),
            })
          } catch {
            // Recording is bookkeeping; it must not fail a completed build.
          }

          const buildState = describeBuildState(mergedOutput, success)
          return {
            success,
            buildState: buildState.state,
            buildHint: buildState.hint,
            ...(typeof args.singleFile === 'string' && args.singleFile.length > 0
              ? { singleFile: args.singleFile, singleFileMode: true } : {}),
            ...(args.noPch === true ? { noPch: true } : {}),
            vsAligned: args.vsAlign !== false,
            exitCode: result.exitCode ?? -1,
            timedOut: result.timedOut,
            durationMs: result.durationMs,
            errors: reported,
            groups: groupDiagnostics(reported),
            errorCount: parsed.counts.error,
            warningCount: parsed.counts.warning,
            ...(warnings.length === 0 ? {} : { warnings }),
            // A build that used most of its deadline will probably need a larger one
            // next time; say so rather than letting it fail at the wall.
            ...(result.durationMs > timeoutSeconds * 1000 * 0.8 ? { nearTimeout: true } : {}),
            // Pattern-matched next steps: a diagnostic without a remedy costs another
            // build cycle to learn.
            // Attribution: whose change is this error? The caller fixes `mine` by default.
            attribution: attributionForBuild,
            // Structured state for the chat card. Recorded on the tool/result event, so it is
            // bounded: counts plus the first few diagnostics, never the log.
            meta: compileMeta({
              success,
              exitCode: result.exitCode ?? -1,
              timedOut: result.timedOut,
              durationMs: result.durationMs,
              attempts: attempt,
              target: targetString,
              attribution: attributionForBuild,
              errors: reported,
              changedOutside: environmentChanged.length,
              session,
            }),
            ...(environmentChanged.length === 0 ? {} : { environmentChanged }),
            session,
            // Grouped view: fix one file's errors per build instead of one error per build.
            byFile: groupByFile(reported),
            // A module dependency fix lives in a *.Build.cs; attach the candidate files so
            // the caller does not have to find and read them.
            buildCs: (() => {
              const modules = moduleCandidates(reported, discoverModuleNames(project.projectDir))
              /** @type {{ module: string, file: string, content?: string }[]} */
              const out = []
              for (const module of modules.slice(0, 4)) {
                for (const candidate of [
                  join(project.projectDir, 'Source', module, `${module}.Build.cs`),
                  join(project.projectDir, 'Plugins', module, 'Source', module, `${module}.Build.cs`),
                ]) {
                  if (!existsSync(candidate)) continue
                  try {
                    out.push({
                      module,
                      file: candidate,
                      // Bounded: a Build.cs is small, but nothing here is unbounded.
                      content: readFileSync(candidate, 'utf8').slice(0, 6000),
                    })
                  } catch {
                    // An unreadable Build.cs is skipped rather than failing the build result.
                  }
                  break
                }
              }
              return out
            })(),
            ...(() => {
              const suggestions = suggestFixes({ errors: reported, outputText: mergedOutput, projectDir: project.projectDir })
              return suggestions.length === 0
                ? {}
                : { suggestions: suggestions.map((entry) => ({
                  rule: entry.rule,
                  reason: entry.reason,
                  fix: entry.fix,
                  ...(entry.file === undefined ? {} : { file: entry.file }),
                  ...(entry.line === undefined ? {} : { line: entry.line }),
                  ...(entry.includeThis === undefined ? {} : { includeThis: entry.includeThis }),
                  ...(entry.addToBuildCs === undefined ? {} : { addToBuildCs: entry.addToBuildCs }),
                })) }
            })(),
            ...(lockInfo === undefined ? {} : { lockedBy: lockInfo }),
            attempts: attempt,
            target: targetString,
            module: args.module ?? '',
            // Report what was actually passed: an older UBT may ignore a flag, and a
            // caller should not assume Live Coding was disabled just because it was asked.
            flags: buildArgs.filter((entry) => entry.startsWith('-')),
            ...(ignored.length === 0 ? {} : { ignoredFlags: ignored }),
            unclassified: parsed.unclassified,
            rawStderrTail: result.stderrTail.slice(-2000),
            residuals: result.residuals,
          }
        } catch (error) {
          return buildFailure(error)
        }
      })

      if (!gated.ok) {
        return buildBusy(gated.busy, args.module, gated.resource)
      }
      return gated.value
    },
  }))
}

/** How long a build waits for a busy engine before reporting it as busy. */
export const COMPILE_BUSY_WAIT_SECONDS = 120

/**
 * The engine is held by another build or an editor session.
 *
 * @param {import('../lib/gate.js').LeaseHolder} holder
 * @param {string|undefined} module
 * @returns {any}
 */
/**
 * Refuse a build while an editor has the project open.
 *
 * Shape matches the busy result so a caller handles one kind of "did not build" answer. The reason
 * is a fact about this machine, not a preference, so it names the process.
 *
 * @param {{ pid: number, exe: string, projectFile?: string }[]} editors
 * @param {string} projectName
 * @returns {any}
 */
function buildBlockedByEditor(editors, projectName) {
  const first = editors[0]
  const which = editors.length === 1
    ? `${first.exe || 'UnrealEditor'} (pid ${first.pid})`
    : `${editors.length} Unreal editors (pids ${editors.map((editor) => editor.pid).join(', ')})`
  const where = first.projectFile === undefined ? projectName : first.projectFile
  return {
    success: false,
    buildState: 'failed',
    buildHint: 'The editor holds the module DLLs, so this build never linked. Close the editor; do not delete Binaries or Intermediate.',
    exitCode: -1,
    timedOut: false,
    durationMs: 0,
    errors: [{
      severity: 'error',
      code: 'UE_EDITOR_OPEN',
      message: `${which} already has ${where} open, so this build cannot link: the editor holds the `
        + 'project\'s module DLLs and the linker would fail with LNK1104. Use ue_editor_process '
        + '(action:list, then action:close) to close that editor gracefully, run the work '
        + 'through ue_editor_session (which takes the project lease), or pass ignoreOpenEditor:true to '
        + 'build anyway and let the link decide.',
    }],
    groups: [],
    errorCount: 1,
    warningCount: 0,
    attempts: 0,
    target: '',
    module: '',
    flags: [],
    unclassified: [],
    rawStderrTail: '',
    residuals: [],
    busy: {
      kind: 'editor',
      label: which,
      heldForSeconds: 0,
      hint: 'an editor session outside this plugin is holding the project',
    },
  }
}

function buildBusy(holder, module, resource) {
  return {
    success: false,
    buildState: 'failed',
    buildHint: 'The build did not run because the engine was busy; no DLL was changed. Retry later; do not delete build artifacts.',
    exitCode: -1,
    timedOut: false,
    durationMs: 0,
    errors: [{
      severity: 'error',
      code: 'UE_ENGINE_BUSY',
      message: describeBusy(holder, 'the build', resource),
    }],
    groups: [],
    errorCount: 1,
    warningCount: 0,
    attempts: 0,
    target: '',
    module: module ?? '',
    unclassified: [],
    rawStderrTail: '',
    residuals: [],
    busy: {
      kind: holder.kind,
      label: holder.label,
      heldForSeconds: Math.max(1, Math.round((Date.now() - holder.since) / 1000)),
    },
  }
}

/**
 * Turn a coded setup failure into the same result shape, so a missing engine is
 * a structured answer rather than a thrown tool error.
 * @param {unknown} error
 */
function buildFailure(error) {
  const message = error instanceof Error ? error.message : String(error)
  /** @type {string|undefined} */
  const code = error instanceof Error && 'code' in error ? String(error.code) : undefined
  return {
    success: false,
    buildState: 'failed',
    buildHint: 'The build could not start; no DLL was changed. Fix the setup problem; do not delete build artifacts.',
    exitCode: -1,
    timedOut: false,
    durationMs: 0,
    errors: [{
      severity: 'error',
      message,
      ...(code !== undefined ? { code } : {}),
    }],
    groups: [],
    errorCount: 1,
    warningCount: 0,
    attempts: 0,
    target: '',
    module: '',
    unclassified: [],
    rawStderrTail: '',
    residuals: [],
  }
}

/**
 * @param {any} value
 * @returns {string}
 */
/**
 * The card line, in the transcript.
 *
 * A custom slot view is the nicer presentation, but it depends on the client half being loaded and
 * on the keyed slot dispatching by wire name — neither of which this tool can guarantee. The
 * rendered text always reaches the transcript, so it leads with the same status line the card
 * would show: a reader scanning the conversation sees "failed, 2 errors, none of them mine"
 * without expanding anything.
 *
 * @param {any} value
 * @returns {string}
 */
function statusLine(value) {
  const glyph = value.success
    ? (value.attempts > 1 ? '✓' : '✓')
    : value.timedOut ? '✕' : '✕'
  const label = value.success
    ? (value.attempts > 1 ? `编译成功（重试 ×${value.attempts}）` : '编译成功')
    : value.timedOut ? '编译超时' : '编译失败'

  /** @type {string[]} */
  const parts = []
  if (value.errorCount > 0) parts.push(`${value.errorCount} error`)
  if (value.warningCount > 0) parts.push(`${value.warningCount} warn`)
  const attribution = value.attribution
  if (attribution !== undefined) {
    if (attribution.mine.length > 0) parts.push(`你 ${attribution.mine.length}`)
    for (const entry of attribution.others) {
      const owner = entry.owner ?? 'another session'
      parts.push(`${owner} × ${attribution.others.filter((other) => other.owner === entry.owner).length}`)
      break
    }
    if (attribution.unowned.length > 0) parts.push(`无归属 ${attribution.unowned.length}`)
  }
  if (typeof value.durationMs === 'number' && value.durationMs > 0) {
    parts.push(value.durationMs < 1000 ? `${value.durationMs}ms` : `${(value.durationMs / 1000).toFixed(1)}s`)
  }
  return `${glyph} ${label}${parts.length === 0 ? '' : ` · ${parts.join(' · ')}`}`
}

function renderCompile(value) {
  const lines = [statusLine(value), '']
  if (value.lockedBy !== undefined) {
    lines.push(value.lockedBy.reason)
    lines.push(value.lockedBy.hint)
    lines.push('')
  }
  lines.push(summarizeBuild({
    success: value.success,
    exitCode: value.exitCode,
    timedOut: value.timedOut,
    counts: { error: value.errorCount, warning: value.warningCount },
    durationMs: value.durationMs,
  }))

  // The state is the answer to "is the DLL current?" — say it plainly so the reader never needs to
  // delete artifacts to find out.
  if (value.success === true && value.buildState !== undefined) {
    lines.push(`DLL state: ${value.buildState}`)
    if (typeof value.buildHint === 'string') lines.push(value.buildHint)
  }

  if (value.attempts > 1) lines.push(`Build attempts: ${value.attempts}`)

  if (value.residuals.length > 0) {
    lines.push(`Residual Unreal processes killed: ${value.residuals.join(', ')}`)
  }

  // Attribution counts errors by owner. Printing "0 yours / 0 others / 0 unowned" on a successful
  // build reads as "your changes were not detected", which is the opposite of what it means: there
  // were no errors to attribute. So it is shown only when there is an error to attribute.
  if (value.attribution !== undefined && value.errorCount > 0) {
    const a = value.attribution
    lines.push('')
    lines.push(`error attribution (session ${value.session ?? 'unknown'}): `
      + `${a.mine.length} yours · ${a.others.length} another session · ${a.unowned.length} unowned`)
    // Without a claim every error is unowned, which is true and useless. Name the reason.
    if (a.mine.length === 0 && a.others.length === 0 && a.unowned.length > 0) {
      lines.push('  No session has claimed these files, so ownership is unknown. Claim your write set with '
        + 'ue_workspace action:claim to make attribution meaningful.')
    }
    for (const entry of a.others.slice(0, 10)) {
      lines.push(`  NOT YOURS [${entry.owner}] ${entry.file}${entry.line === undefined ? '' : `:${entry.line}`} — ${entry.message.slice(0, 120)}`)
    }
    for (const instruction of a.instructions ?? []) lines.push(`  ${instruction}`)
  }

  if (Array.isArray(value.environmentChanged) && value.environmentChanged.length > 0) {
    lines.push('')
    lines.push('changed since the last build (outside your write set):')
    for (const entry of value.environmentChanged.slice(0, 10)) {
      lines.push(`  ${entry.path}${entry.owner === undefined ? ' (unclaimed)' : ` — session ${entry.owner}`}`)
    }
    lines.push('  Some of these errors may come from those changes rather than your own.')
  }

  if (Array.isArray(value.suggestions) && value.suggestions.length > 0) {
    lines.push('')
    lines.push('Suggested fixes:')
    for (const suggestion of value.suggestions) {
      const where = suggestion.file === undefined
        ? ''
        : ` (${suggestion.file}${suggestion.line === undefined ? '' : `:${suggestion.line}`})`
      lines.push(`- [${suggestion.rule}]${where} ${suggestion.reason}`)
      lines.push(`    fix: ${suggestion.fix}`)
    }
  }

  if (Array.isArray(value.groups) && value.groups.length > 0) {
    lines.push('')
    lines.push('Root causes (grouped):')
    for (const g of value.groups) {
      lines.push(`- ${g.kind} x${g.count}: ${g.sample}`)
      if (g.files !== undefined && g.files.length > 0) {
        lines.push(`    files: ${g.files.slice(0, 4).join(', ')}${g.files.length > 4 ? ' …' : ''}`)
      }
    }
  }

  if (value.errors.length > 0) {
    lines.push('')
    for (const entry of value.errors.slice(0, 50)) {
      const location = entry.file === undefined
        ? ''
        : `${entry.file}${entry.line === undefined ? '' : `:${entry.line}`} `
      const code = entry.code === undefined ? '' : ` [${entry.code}]`
      lines.push(`${entry.severity}: ${location}${entry.message}${code}`)
    }
    if (value.errors.length > 50) lines.push(`... ${value.errors.length - 50} more diagnostics omitted`)
  }

  if (value.unclassified.length > 0) {
    lines.push('')
    lines.push('Unclassified failure lines:')
    for (const line of value.unclassified.slice(0, 10)) lines.push(`  ${line}`)
  }

  if (!value.success && value.rawStderrTail.trim().length > 0) {
    lines.push('')
    lines.push('stderr tail:')
    lines.push(value.rawStderrTail.trim())
  }

  return lines.join('\n')
}

/**
 * @param {number} ms
 */
function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}
