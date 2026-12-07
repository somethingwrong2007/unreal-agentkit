/**
 * `ue_slate_verify` — layout assertions over a Slate snapshot, without the editor.
 *
 * Replacing "open the editor and look" needs two halves: something that produces the resolved tree,
 * and something that judges it. This tool is the judging half, plus a generator for the producer.
 *
 * The judging half is pure and exact. The producing half is a generated automation spec: a Slate
 * widget is not a UObject, so no generic verifier can construct one by name — the spawner
 * expression has to come from the caller. That spec is emitted for review and compilation, and has
 * not been compiled here.
 *
 * @module unreal-agentkit/src/tools/slate-verify
 */

// @ts-check

import { defineTool } from '../lib/tool-kit.js'
import { auditSlateArguments } from '../lib/slate.js'
import { inspectUproject } from '../lib/engine.js'
import {
  evaluateSnapshot, compareRuns, buildSnapshotSpec, ASSERTION_PRESETS,
} from '../lib/slate-verify.js'
import {
  buildCaptureSpec, describeFrame, bindVerification, auditRecords, normalizeIssue,
} from '../lib/slate-capture.js'
import { readTextFile } from '../lib/encoding.js'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname, relative } from 'node:path'

const DESCRIPTION = 'Judge a Slate layout from a resolved snapshot instead of opening the editor: clipping, '
  + 'fill/axis pairing, padding sanity, visibility chains and text sizing. Also generates the headless '
  + 'automation spec that produces a snapshot, and compares two runs so an edit that changed nothing '
  + 'announceable is reported as such.'

/**
 * @param {any} ctx
 */
export function registerSlateVerifyTool(ctx) {
  ctx.tools.register(defineTool({
    name: 'ue_slate_verify',
    description: DESCRIPTION,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['evaluate', 'generate_spec', 'capture_spec', 'record', 'audit', 'audit_args', 'compare', 'presets'],
        description: 'evaluate: run assertions over a snapshot. generate_spec: emit the automation spec that '
          + 'produces one. capture_spec: emit the headless Slate capture spec. '
          + 'record: bind an issue list to a captured frame and store the audit record. '
          + 'audit: list stored records. compare: before/after issue lists with a verdict. '
          + 'presets: list the assertions.',
      },
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file.',
      },
      snapshotPath: {
        type: 'string',
        description: 'For evaluate: project-relative path to a snapshot JSON written by the spec.',
      },
      snapshot: {
        type: 'object',
        description: 'For evaluate: the snapshot inline, as {nodes:[...]} or a node tree.',
        additionalProperties: true,
      },
      assertions: {
        type: 'array',
        description: `Which presets to run. Defaults to all: ${Object.keys(ASSERTION_PRESETS).join(', ')}.`,
        items: { type: 'string' },
      },
      widgetClass: {
        type: 'string',
        description: 'For generate_spec: the Slate class to construct, e.g. SSettingsPanel.',
      },
      spawner: {
        type: 'string',
        description: 'For generate_spec: the C++ expression producing a TSharedRef<SWidget>. '
          + 'Defaults to SNew(<widgetClass>); a widget that needs arguments must supply its own.',
      },
      file: {
        type: 'string',
        description: 'For generate_spec: where to write the spec. Omit to only return the source.',
      },
      before: {
        type: 'array',
        description: 'For compare: the issue list from the earlier run.',
        items: { type: 'object', additionalProperties: true },
      },
      after: {
        type: 'array',
        description: 'For compare: the issue list from the later run.',
        items: { type: 'object', additionalProperties: true },
      },
      pngPath: {
        type: 'string',
        description: 'For record: project-relative path to the captured PNG that the issues were read from.',
      },
      note: {
        type: 'string',
        description: 'For record: a free-text note stored with the audit record.',
      },
      frameHash: {
        type: 'string',
        description: 'For audit: only records bound to this frame hash.',
      },
      outPng: {
        type: 'string',
        description: 'For capture_spec: where the PNG is written, project-relative. '
          + 'Defaults to Saved/AgentScratch/slate-capture/<class>.png.',
      },
      dryRun: {
        type: 'boolean',
        description: 'For generate_spec and capture_spec: do not write the file. Defaults to true.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          checked: { type: 'integer' },
          nodes: { type: 'integer' },
          issues: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                widgetPath: { type: 'string', required: true },
                property: { type: 'string', required: true },
                expected: { type: 'json' },
                actual: { type: 'json' },
                severity: { type: 'string', required: true },
                rule: { type: 'string', required: true },
                suggestion: { type: 'string' },
              },
            },
          },
          errorCount: { type: 'integer' },
          warningCount: { type: 'integer' },
          fixed: { type: 'array', items: { type: 'object', additionalProperties: true } },
          introduced: { type: 'array', items: { type: 'object', additionalProperties: true } },
          unchanged: { type: 'array', items: { type: 'object', additionalProperties: true } },
          verdict: { type: 'string' },
          source: { type: 'string' },
          frame: {
            type: 'object',
            additionalProperties: false,
            properties: {
              png: { type: 'string', required: true },
              hash: { type: 'string', required: true },
              bytes: { type: 'integer', required: true },
              width: { type: 'integer' },
              height: { type: 'integer' },
              capturedAt: { type: 'string' },
            },
          },
          verdict: { type: 'string' },
          recordFile: { type: 'string' },
          records: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                recordedAt: { type: 'string', required: true },
                verdict: { type: 'string', required: true },
                frameHash: { type: 'string' },
                png: { type: 'string' },
                issueCount: { type: 'integer' },
              },
            },
          },
          unified: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                severity: { type: 'string', required: true },
                widgetHint: { type: 'string', required: true },
                observation: { type: 'string', required: true },
                suggestedFix: { type: 'string', required: true },
                rule: { type: 'string', required: true },
                frameHash: { type: 'string' },
              },
            },
          },
          written: { type: 'string' },
          presets: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                description: { type: 'string', required: true },
              },
            },
          },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderSlateVerify(value) }],
    },
    async execute(args) {
      try {
        const project = inspectUproject(args.uprojectPath)

        if (args.action === 'presets') {
          return {
            success: true,
            action: 'presets',
            presets: Object.entries(ASSERTION_PRESETS).map(([name, description]) => ({ name, description })),
          }
        }

        if (args.action === 'generate_spec') {
          if (typeof args.widgetClass !== 'string' || args.widgetClass.length === 0) {
            return { success: false, action: args.action, message: 'widgetClass is required for generate_spec.' }
          }
          const source = buildSnapshotSpec({
            widgetClass: args.widgetClass,
            ...(typeof args.spawner === 'string' && args.spawner.length > 0 ? { spawner: args.spawner } : {}),
          })

          if (typeof args.file !== 'string' || args.file.length === 0 || args.dryRun !== false) {
            return {
              success: true,
              action: 'generate_spec',
              source,
              message: 'Spec generated. Pass file and dryRun:false to write it into the project, then compile and run '
                + 'it with ue_verify. It has not been compiled here: the spawner expression is yours to confirm.',
            }
          }

          const absolute = join(project.projectDir, args.file)
          mkdirSync(dirname(absolute), { recursive: true })
          writeFileSync(absolute, source, 'utf8')
          return {
            success: true,
            action: 'generate_spec',
            written: relative(project.projectDir, absolute).replace(/\\/g, '/'),
            source,
            message: `Wrote ${args.file}. Compile it, then run Project.Slate.Verify.${args.widgetClass} with ue_verify.`,
          }
        }

        if (args.action === 'capture_spec') {
          if (typeof args.widgetClass !== 'string' || args.widgetClass.length === 0) {
            return { success: false, action: args.action, message: 'widgetClass is required for capture_spec.' }
          }
          const source = buildCaptureSpec({
            widgetClass: args.widgetClass,
            ...(typeof args.spawner === 'string' && args.spawner.length > 0 ? { spawner: args.spawner } : {}),
            ...(typeof args.outPng === 'string' && args.outPng.length > 0 ? { outPng: args.outPng } : {}),
          })

          if (typeof args.file !== 'string' || args.file.length === 0 || args.dryRun !== false) {
            return {
              success: true,
              action: 'capture_spec',
              source,
              message: 'Capture spec generated. It asserts readiness (Slate initialised, window shown, widget '
                + 'prepped and resized, desired size non-zero) and forces a redraw instead of sleeping. '
                + 'Add ImageWrapper to the owning Build.cs before compiling; it has not been compiled here.',
            }
          }

          const absolute = join(project.projectDir, args.file)
          mkdirSync(dirname(absolute), { recursive: true })
          writeFileSync(absolute, source, 'utf8')
          return {
            success: true,
            action: 'capture_spec',
            written: relative(project.projectDir, absolute).replace(/\\/g, '/'),
            source,
            message: `Wrote ${args.file}. Run Project.Slate.Capture.${args.widgetClass} headlessly, then bind the result with action:record.`,
          }
        }

        if (args.action === 'record') {
          if (typeof args.pngPath !== 'string' || args.pngPath.length === 0) {
            return { success: false, action: 'record', message: 'pngPath is required for record.' }
          }
          let frame
          try {
            frame = describeFrame({ projectDir: project.projectDir, pngPath: args.pngPath })
          } catch (error) {
            return {
              success: false,
              action: 'record',
              message: `${args.pngPath} could not be read: ${error instanceof Error ? error.message : String(error)}. `
                + 'A verdict must be bound to a frame that exists.',
            }
          }

          const issues = Array.isArray(args.issues) ? args.issues : []
          const { record, file } = bindVerification({
            projectDir: project.projectDir,
            frame,
            issues: /** @type {any} */ (issues),
            ...(Array.isArray(args.assertions) ? { assertions: args.assertions } : {}),
            ...(typeof args.note === 'string' ? { note: args.note } : {}),
          })

          return {
            success: record.verdict === 'pass',
            action: 'record',
            frame,
            verdict: record.verdict,
            unified: record.issues,
            recordFile: relative(project.projectDir, file).replace(/\\/g, '/'),
            message: `${record.verdict} · ${record.issues.length} issue(s) bound to ${frame.hash.slice(0, 19)}…`,
          }
        }

        if (args.action === 'audit_args') {
          // Static, no editor: SLATE_ARGUMENT leaves its member uninitialised, so a missed entry in the
          // constructor's initialiser list reads stack garbage.
          if (typeof args.file !== 'string' || args.file.length === 0) {
            return { success: false, action: 'audit_args', message: 'audit_args needs file: a widget header or source path relative to the project.' }
          }
          const sourcePath = join(project.projectDir, args.file)
          if (!existsSync(sourcePath)) {
            return { success: false, action: 'audit_args', message: `${args.file} does not exist under the project.` }
          }
          const findings = auditSlateArguments(readFileSync(sourcePath, 'utf8'), args.file)
          const risky = findings.filter((finding) => finding.risky === true)
          return {
            success: true,
            action: 'audit_args',
            file: args.file,
            findings,
            riskyCount: risky.length,
            message: risky.length === 0
              ? `no uninitialised SLATE_ARGUMENT of a risky type in ${args.file}`
              : `${risky.length} risky SLATE_ARGUMENT(s) left uninitialised in ${args.file}: `
                + risky.map((finding) => `${finding.widget}._${finding.arg}`).join(', '),
          }
        }

        if (args.action === 'audit') {
          const records = auditRecords({
            projectDir: project.projectDir,
            ...(typeof args.frameHash === 'string' ? { frameHash: args.frameHash } : {}),
          })
          return {
            success: true,
            action: 'audit',
            records: records.map((record) => ({
              recordedAt: String(record.recordedAt ?? ''),
              verdict: String(record.verdict ?? 'unknown'),
              ...(record.frame?.hash === undefined ? {} : { frameHash: String(record.frame.hash) }),
              ...(record.frame?.png === undefined ? {} : { png: String(record.frame.png) }),
              issueCount: Array.isArray(record.issues) ? record.issues.length : 0,
            })),
            message: records.length === 0
              ? 'No verification records. A verdict without a bound frame is not auditable.'
              : `${records.length} record(s), newest first.`,
          }
        }

        if (args.action === 'compare') {
          const before = Array.isArray(args.before) ? args.before : []
          const after = Array.isArray(args.after) ? args.after : []
          const result = compareRuns({ before: /** @type {any} */ (before), after: /** @type {any} */ (after) })
          return {
            success: result.introduced.length === 0,
            action: 'compare',
            fixed: result.fixed,
            introduced: result.introduced,
            unchanged: result.unchanged,
            verdict: result.verdict,
          }
        }

        // evaluate
        /** @type {any} */
        let snapshot = args.snapshot
        if (snapshot === undefined) {
          if (typeof args.snapshotPath !== 'string' || args.snapshotPath.length === 0) {
            return { success: false, action: 'evaluate', message: 'evaluate needs snapshotPath or snapshot.' }
          }
          const absolute = join(project.projectDir, args.snapshotPath)
          if (!existsSync(absolute)) {
            return { success: false, action: 'evaluate', message: `${args.snapshotPath} does not exist.` }
          }
          try {
            snapshot = JSON.parse(readTextFile(absolute).text.replace(/^\uFEFF/, ''))
          } catch (error) {
            return {
              success: false,
              action: 'evaluate',
              message: `${args.snapshotPath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
            }
          }
        }

        // The spec writes `{ nodes: [...] }`; accept the bare array and the object alike.
        const tree = Array.isArray(snapshot) ? snapshot : snapshot?.nodes ?? snapshot?.root
        if (tree === undefined) {
          return {
            success: false,
            action: 'evaluate',
            message: 'the snapshot has no nodes: expected an array, or an object with `nodes`.',
          }
        }

        const result = evaluateSnapshot({
          snapshot: tree,
          ...(Array.isArray(args.assertions) ? { assertions: args.assertions } : {}),
        })
        const errors = result.issues.filter((issue) => issue.severity === 'error')

        return {
          success: errors.length === 0,
          action: 'evaluate',
          checked: result.checked,
          nodes: result.nodes,
          issues: result.issues,
          // The same findings in the one shape every check of any kind returns.
          unified: result.issues.map((issue) => normalizeIssue(issue)),
          errorCount: errors.length,
          warningCount: result.issues.length - errors.length,
          message: result.issues.length === 0
            ? `${result.checked} assertion(s) over ${result.nodes} node(s): clean.`
            : `${result.issues.length} issue(s) over ${result.nodes} node(s): ${errors.length} error, ${result.issues.length - errors.length} warning.`,
        }
      } catch (error) {
        return { success: false, action: args.action, message: error instanceof Error ? error.message : String(error) }
      }
    },
  }))
}

/**
 * @param {any} value
 * @returns {string}
 */
function renderSlateVerify(value) {
  if (value.success !== true && value.issues === undefined && value.verdict === undefined) {
    return `ue_slate_verify ${value.action}: ${value.message ?? 'failed'}`
  }

  if (value.action === 'presets') {
    const lines = ['assertions:']
    for (const preset of value.presets ?? []) lines.push(`  ${preset.name} — ${preset.description}`)
    return lines.join('\n')
  }

  if (value.action === 'generate_spec' || value.action === 'capture_spec') {
    return value.message ?? 'spec generated'
  }

  if (value.action === 'record') {
    const lines = [value.message ?? '']
    if (value.frame !== undefined) lines.push(`  frame: ${value.frame.png} (${value.frame.bytes} B)`)
    for (const issue of value.unified ?? []) {
      lines.push(`  ${issue.severity} ${issue.rule} · ${issue.widgetHint}`)
      lines.push(`      ${issue.observation}`)
      if (issue.suggestedFix.length > 0) lines.push(`      fix: ${issue.suggestedFix}`)
    }
    return lines.join('\n')
  }

  if (value.action === 'audit') {
    const lines = [value.message ?? '']
    for (const record of value.records ?? []) {
      lines.push(`  ${record.recordedAt} · ${record.verdict} · ${record.issueCount} issue(s) `
        + `${record.frameHash === undefined ? '(no frame)' : record.frameHash.slice(0, 19) + '…'}`)
    }
    return lines.join('\n')
  }

  if (value.action === 'compare') {
    const lines = [value.verdict ?? '']
    for (const issue of value.fixed ?? []) lines.push(`  fixed      ${issue.widgetPath} · ${issue.property}`)
    for (const issue of value.introduced ?? []) lines.push(`  introduced ${issue.widgetPath} · ${issue.property}`)
    for (const issue of value.unchanged ?? []) lines.push(`  unchanged  ${issue.widgetPath} · ${issue.property}`)
    return lines.join('\n')
  }

  const lines = [value.message ?? '']
  for (const issue of value.issues ?? []) {
    lines.push(`  ${issue.severity} ${issue.rule} · ${issue.widgetPath}`)
    lines.push(`      ${issue.property}: expected ${String(issue.expected)}, actual ${String(issue.actual)}`)
    if (issue.suggestion !== undefined) lines.push(`      ${issue.suggestion}`)
  }
  return lines.join('\n')
}