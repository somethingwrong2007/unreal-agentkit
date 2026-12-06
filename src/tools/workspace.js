/**
 * `ue_workspace` — give an agent a legitimate place to work, and audit the mess.
 *
 * Agents write scripts, probes and dumps. Without a designated destination they
 * land in the project root or `Content/` and accumulate, which is what makes a UE
 * project unreadable after a few sessions. This tool creates two destinations with
 * different git semantics and can report or repair the accumulated damage.
 *
 * Cleaning moves files into a quarantine directory beside the project; it never
 * deletes. An entry this module cannot confidently classify is reported and left
 * alone.
 *
 * @module unreal-agentkit/src/tools/workspace
 */

// @ts-check

import { defineTool } from '../lib/tool-kit.js'
import { inspectUproject } from '../lib/engine.js'
import {
  auditProject,
  ensureWorkspace,
  executeCleanup,
  planCleanup,
  planIgnoreHardening,
  applyIgnoreHardening,
  probeGitIgnored,
  workspacePaths,
} from '../lib/workspace.js'
import { takeSnapshot, diffSnapshot, rollbackSnapshot, listSnapshots } from '../lib/snapshot.js'
import {
  readClaims, claimPaths, releaseClaims, claimsOf, sessionIdOf, normalizeClaimPath,
} from '../lib/claims.js'
import {
  readEditorConfig, detectEncoding, detectStyle, applyStyle, encodeText, readTextFile,
} from '../lib/encoding.js'
import { discoverFiles } from '../lib/cpp-index.js'
import { writeFileSync, readFileSync } from 'node:fs'

const DESCRIPTION = 'Manage where agent work lives in an Unreal project. '
  + 'audit reports stray entries, Content pollution and ignore gaps; init creates Saved/AgentScratch (ignored) '
  + 'and Tools/ (tracked); clean moves stray scratch into a quarantine directory outside the project (dry run by default); '
  + 'harden adds the missing .gitignore rules.'

/**
 * @param {any} ctx
 */
export function registerWorkspaceTool(ctx) {
  ctx.tools.register(defineTool({
    name: 'ue_workspace',
    description: DESCRIPTION,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['audit', 'init', 'clean', 'harden', 'snapshot', 'rollback', 'snapshots', 'claim', 'release', 'claims',
          'editorconfig', 'normalize_encoding'],
        description: 'audit: report stray entries and ignore gaps. init: create the agent scratch and tools directories. '
          + 'clean: move stray scratch to quarantine (dry run unless apply is true). harden: add missing .gitignore rules. '
          + 'snapshot: record the current state of the given roots so this round can be undone. '
          + 'rollback: restore files changed since a snapshot and quarantine files added since (dry run unless apply). '
          + 'snapshots: list recorded snapshots. '
          + 'claim: declare that this session owns the given paths, so build errors can be attributed to you. '
          + 'release: drop your claims. claims: list who owns what. '
          + 'editorconfig: report or write the project .editorconfig that pins charset, line endings and indentation. '
          + 'normalize_encoding: convert source files to the declared charset (dry run by default).',
      },
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file whose project directory is managed.',
      },
      apply: {
        type: 'boolean',
        description: 'For clean, harden and rollback: actually perform the change. Defaults to false, which only '
          + 'reports the plan.',
      },
      roots: {
        type: 'array',
        description: 'For snapshot: project-relative paths to track, for example ["Source","Config"]. '
          + 'Defaults to ["Source"]. Nothing outside these roots is read or written.',
        items: { type: 'string' },
      },
      label: {
        type: 'string',
        description: 'For snapshot: a short label to recognise it later, for example the task name.',
      },
      snapshotId: {
        type: 'string',
        description: 'For rollback: the id returned by snapshot.',
      },
      paths: {
        type: 'array',
        description: 'For claim and release: project-relative files or directory prefixes, '
          + 'for example ["Source/Game/Combat/"]. A directory claim covers everything under it.',
        items: { type: 'string' },
      },
      note: {
        type: 'string',
        description: 'For claim: why this session owns these paths, for a later reader.',
      },
      charset: {
        type: 'string',
        description: 'For editorconfig: the charset to declare, e.g. utf-8-bom or utf-8. '
          + 'Omit to report what is declared and what the files actually are.',
      },
      endOfLine: {
        type: 'string',
        description: 'For editorconfig: crlf or lf.',
      },
      indentStyle: {
        type: 'string',
        description: 'For editorconfig: tab or space.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          projectDir: { type: 'string' },
          scratchDir: { type: 'string' },
          toolsDir: { type: 'string' },
          quarantineDir: { type: 'string' },
          applied: { type: 'boolean' },
          totals: {
            type: 'object',
            additionalProperties: false,
            properties: {
              entries: { type: 'integer', required: true },
              scratchBytes: { type: 'integer', required: true },
              scratchFiles: { type: 'integer', required: true },
              trackedRisky: { type: 'integer', required: true },
            },
          },
          entries: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                reason: { type: 'string', required: true },
                safeToMove: { type: 'boolean', required: true },
                sizeBytes: { type: 'integer', required: true },
                fileCount: { type: 'integer', required: true },
                ignored: { type: 'boolean', required: true },
              },
            },
          },
          contentPollution: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true },
                ext: { type: 'string', required: true },
              },
            },
          },
          missingIgnores: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                pattern: { type: 'string', required: true },
                why: { type: 'string', required: true },
              },
            },
          },
          moved: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                to: { type: 'string', required: true },
                sizeBytes: { type: 'integer', required: true },
              },
            },
          },
          skipped: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                reason: { type: 'string', required: true },
              },
            },
          },
          written: { type: 'array', items: { type: 'string' } },
          backup: { type: 'string' },
          created: { type: 'array', items: { type: 'string' } },
          snapshotId: { type: 'string' },
          snapshotFiles: { type: 'integer' },
          snapshotBytes: { type: 'integer' },
          session: { type: 'string' },
          editorconfig: {
            type: 'object',
            additionalProperties: false,
            properties: {
              file: { type: 'string' },
              exists: { type: 'boolean', required: true },
              charset: { type: 'string' },
              endOfLine: { type: 'string' },
              indentStyle: { type: 'string' },
              indentSize: { type: 'integer' },
            },
          },
          encodingSurvey: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                encoding: { type: 'string', required: true },
                files: { type: 'integer', required: true },
                samples: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          converted: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                file: { type: 'string', required: true },
                from: { type: 'string', required: true },
                to: { type: 'string', required: true },
              },
            },
          },
          claimed: { type: 'array', items: { type: 'string' } },
          released: { type: 'array', items: { type: 'string' } },
          takenOver: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true },
                from: { type: 'string', required: true },
              },
            },
          },
          overlaps: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true },
                from: { type: 'string', required: true },
              },
            },
          },
          owners: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true },
                session: { type: 'string', required: true },
                note: { type: 'string' },
                ageSeconds: { type: 'integer' },
              },
            },
          },
          skippedTooLarge: { type: 'array', items: { type: 'string' } },
          restored: { type: 'array', items: { type: 'string' } },
          quarantined: { type: 'array', items: { type: 'string' } },
          modified: { type: 'array', items: { type: 'string' } },
          added: { type: 'array', items: { type: 'string' } },
          removed: { type: 'array', items: { type: 'string' } },
          snapshots: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                createdAt: { type: 'string', required: true },
                files: { type: 'integer', required: true },
                label: { type: 'string' },
              },
            },
          },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderWorkspace(value) }],
    },
    async execute(args, exec) {
      try {
        const project = inspectUproject(args.uprojectPath)
        const projectDir = project.projectDir
        const paths = workspacePaths(projectDir)

        if (args.action === 'init') {
          const made = ensureWorkspace(projectDir)
          return {
            success: true,
            action: 'init',
            projectDir,
            scratchDir: made.scratch,
            toolsDir: made.tools,
            quarantineDir: paths.quarantine,
            created: made.created,
            message: made.created.length === 0
              ? 'Workspace already present.'
              : `Created ${made.created.join(', ')}. Write throwaway files to the scratch directory and kept scripts to the tools directory.`,
          }
        }

        if (args.action === 'harden') {
          const plan = planIgnoreHardening(projectDir)
          if (!args.apply) {
            return {
              success: true,
              action: 'harden',
              projectDir,
              applied: false,
              missingIgnores: plan.missing,
              message: plan.missing.length === 0
                ? 'All required ignore rules are present.'
                : `${plan.missing.length} rule(s) missing. Re-run with apply:true to append them (a .bak backup is kept).`,
            }
          }
          const result = applyIgnoreHardening(projectDir, plan.missing)
          return {
            success: true,
            action: 'harden',
            projectDir,
            applied: true,
            written: result.written,
            ...(result.backup === undefined ? {} : { backup: result.backup }),
            message: result.written.length === 0 ? 'Nothing to add.' : `Added ${result.written.length} ignore rule(s).`,
          }
        }

        if (args.action === 'editorconfig') {
          return handleEditorConfig(args, projectDir)
        }

        if (args.action === 'normalize_encoding') {
          return handleNormalizeEncoding(args, projectDir)
        }

        const session = sessionIdOf(exec)

        if (args.action === 'claim') {
          const paths = Array.isArray(args.paths) ? args.paths : []
          if (paths.length === 0) {
            return { success: false, action: 'claim', message: 'paths is required for claim.' }
          }
          const result = claimPaths({
            projectDir,
            session,
            paths,
            ...(args.note === undefined ? {} : { note: args.note }),
          })
          return {
            success: true,
            action: 'claim',
            projectDir,
            session,
            claimed: result.claimed,
            takenOver: result.takenOver,
            overlaps: result.overlaps,
            message: `Claimed ${result.claimed.length} path(s) for ${session}.`
              + (result.takenOver.length === 0
                ? ''
                : ` Took over ${result.takenOver.length} exact-path claim(s) from `
                  + `${[...new Set(result.takenOver.map((entry) => entry.from))].join(', ')}; if that session is still `
                  + 'working, tell it before you change those files.')
              + (result.overlaps.length === 0
                ? ''
                : ` ${result.overlaps.length} claim(s) overlap with another session; the most specific claim owns a `
                  + 'file, so no ownership changed for files only they claimed.'),
          }
        }

        if (args.action === 'release') {
          const paths = Array.isArray(args.paths) ? args.paths : []
          const result = releaseClaims({ projectDir, session, ...(paths.length === 0 ? {} : { paths }) })
          return {
            success: true,
            action: 'release',
            projectDir,
            session,
            released: result.released,
            message: result.released.length === 0
              ? 'This session held no matching claims.'
              : `Released ${result.released.length} claim(s).`,
          }
        }

        if (args.action === 'claims') {
          const table = readClaims(projectDir)
          const now = Date.now()
          return {
            success: true,
            action: 'claims',
            projectDir,
            session,
            owners: table.claims.map((claim) => ({
              path: normalizeClaimPath(claim.path),
              session: claim.session,
              ...(claim.note === undefined ? {} : { note: claim.note }),
              ageSeconds: Math.max(0, Math.round((now - claim.at) / 1000)),
            })),
            message: table.claims.length === 0
              ? 'No claims recorded. Build errors will be attributed to nobody until a session claims its paths.'
              : `${table.claims.length} claim(s); this session holds ${claimsOf(table, session).length}.`,
          }
        }

        if (args.action === 'snapshot') {
          const roots = Array.isArray(args.roots) && args.roots.length > 0 ? args.roots : ['Source']
          const result = takeSnapshot({
            projectDir,
            roots,
            ...(args.label === undefined ? {} : { label: args.label }),
          })
          return {
            success: true,
            action: 'snapshot',
            projectDir,
            snapshotId: result.id,
            snapshotFiles: result.files,
            snapshotBytes: result.bytes,
            skippedTooLarge: result.skippedTooLarge,
            message: `Recorded ${result.files} file(s), ${formatBytes(result.bytes)} from ${roots.join(', ')}. `
              + `Roll back with snapshotId "${result.id}".`
              + (result.skippedTooLarge.length > 0
                ? ` ${result.skippedTooLarge.length} file(s) exceeded the size cap and were recorded by path only; `
                  + 'they cannot be restored.'
                : ''),
          }
        }

        if (args.action === 'snapshots') {
          const snapshots = listSnapshots(projectDir)
          return {
            success: true,
            action: 'snapshots',
            projectDir,
            snapshots,
            message: snapshots.length === 0 ? 'No snapshots recorded.' : `${snapshots.length} snapshot(s).`,
          }
        }

        if (args.action === 'rollback') {
          if (typeof args.snapshotId !== 'string' || args.snapshotId.length === 0) {
            return { success: false, action: 'rollback', applied: false, message: 'snapshotId is required for rollback.' }
          }
          const diff = diffSnapshot({ projectDir, id: args.snapshotId })
          if (diff === null) {
            return {
              success: false,
              action: 'rollback',
              applied: false,
              message: `No snapshot named "${args.snapshotId}".`,
            }
          }
          const result = rollbackSnapshot({
            projectDir,
            id: args.snapshotId,
            apply: args.apply === true,
          })
          if (result === null) {
            return { success: false, action: 'rollback', applied: false, message: 'snapshot manifest could not be read.' }
          }
          return {
            success: true,
            action: 'rollback',
            projectDir,
            applied: result.applied,
            modified: diff.modified,
            added: diff.added,
            removed: diff.removed,
            restored: result.restored,
            quarantined: result.quarantined,
            skippedTooLarge: result.skipped,
            message: result.applied
              ? `Restored ${result.restored.length} file(s); moved ${result.quarantined.length} added file(s) to `
                + `${result.quarantineDir}. Nothing was deleted.`
              : `Dry run: ${diff.modified.length} modified, ${diff.added.length} added, ${diff.removed.length} removed. `
                + 'Re-run with apply:true to restore.',
          }
        }

        // audit and clean share the classification pass.
        const audit = await auditProject({
          projectDir,
          isIgnored: (names) => probeGitIgnored(projectDir, names),
        })
        const ignorePlan = planIgnoreHardening(projectDir)

        if (args.action === 'audit') {
          return {
            success: true,
            action: 'audit',
            projectDir,
            scratchDir: paths.scratch,
            toolsDir: paths.tools,
            quarantineDir: paths.quarantine,
            totals: audit.totals,
            entries: audit.entries,
            contentPollution: audit.contentPollution,
            missingIgnores: ignorePlan.missing,
            message: describeAudit(audit),
          }
        }

        // clean
        const plan = planCleanup({ projectDir, entries: audit.entries })
        if (!args.apply) {
          return {
            success: true,
            action: 'clean',
            projectDir,
            quarantineDir: paths.quarantine,
            applied: false,
            moved: plan.moves.map((move) => ({ name: move.name, to: move.to, sizeBytes: move.sizeBytes })),
            skipped: plan.skipped,
            message: plan.moves.length === 0
              ? 'Nothing to move.'
              : `Dry run: ${plan.moves.length} entr(y/ies) would move to ${paths.quarantine}. Re-run with apply:true to move them.`,
          }
        }

        const executed = executeCleanup(plan, paths.quarantine)
        return {
          success: true,
          action: 'clean',
          projectDir,
          quarantineDir: paths.quarantine,
          applied: true,
          moved: executed.moved,
          skipped: plan.skipped,
          message: executed.moved.length === 0
            ? 'Nothing to move.'
            : `Moved ${executed.moved.length} entr(y/ies) to ${paths.quarantine}. Nothing was deleted; move them back to restore.`,
        }
      } catch (error) {
        return {
          success: false,
          action: args.action,
          applied: false,
          message: error instanceof Error ? error.message : String(error),
        }
      }
    },
  }))
}

/**
 * @param {any} audit
 * @returns {string}
 */
function describeAudit(audit) {
  const scratch = audit.entries.filter((/** @type {any} */ entry) => entry.kind === 'agent-scratch')
  const risky = audit.entries.filter((/** @type {any} */ entry) =>
    entry.kind !== 'project-standard' && entry.kind !== 'build-output' && !entry.ignored)
  const parts = [
    `${audit.totals.entries} top-level entries`,
    `${scratch.length} scratch (${formatBytes(audit.totals.scratchBytes)}, ${audit.totals.scratchFiles} files)`,
    `${audit.contentPollution.length} non-asset file(s) under Content`,
  ]
  if (risky.length > 0) {
    parts.push(`${risky.length} NOT ignored by git — these can enter the repository`)
  }
  return parts.join(' · ')
}

/**
 * Report or write `.editorconfig`.
 *
 * The declaration is what makes encoding a project decision instead of a per-write accident:
 * without it, an agent has no source of truth for charset, line endings or indentation.
 *
 * @param {any} args
 * @param {string} projectDir
 * @returns {any}
 */
function handleEditorConfig(args, projectDir) {
  const file = join(projectDir, '.editorconfig')
  const existing = readEditorConfig(projectDir)

  if (typeof args.charset !== 'string') {
    return {
      success: true,
      action: 'editorconfig',
      projectDir,
      editorconfig: {
        file: '.editorconfig',
        exists: existsSync(file),
        ...(existing.charset === undefined ? {} : { charset: existing.charset }),
        ...(existing.endOfLine === undefined ? {} : { endOfLine: existing.endOfLine }),
        ...(existing.indentStyle === undefined ? {} : { indentStyle: existing.indentStyle }),
        ...(existing.indentSize === undefined ? {} : { indentSize: existing.indentSize }),
      },
      message: existsSync(file)
        ? 'Reported the current declaration. Pass charset to rewrite it.'
        : 'No .editorconfig. Without one, nothing states the project encoding, and each agent decides for itself.',
    }
  }

  const eol = args.endOfLine === 'lf' ? 'lf' : 'crlf'
  const indent = args.indentStyle === 'space' ? 'space' : 'tab'
  const content = [
    '# Pins the conventions every editor and agent must follow.',
    '# Generated by ue-code-pipeline; edit freely.',
    'root = true',
    '',
    '[*]',
    `charset = ${args.charset}`,
    `end_of_line = ${eol}`,
    `indent_style = ${indent}`,
    'indent_size = 4',
    'insert_final_newline = true',
    'trim_trailing_whitespace = false',
    '',
    '[*.{cpp,h,hpp,inl}]',
    'indent_style = tab',
    '',
  ].join('\n')

  if (args.apply !== true) {
    return {
      success: true,
      action: 'editorconfig',
      projectDir,
      editorconfig: { file: '.editorconfig', exists: existsSync(file), charset: args.charset, endOfLine: eol, indentStyle: indent },
      preview: content,
      message: `Dry run: would declare charset ${args.charset}, ${eol}, ${indent}. Re-run with apply:true to write it.`,
    }
  }

  writeFileSync(file, content, 'utf8')
  return {
    success: true,
    action: 'editorconfig',
    projectDir,
    applied: true,
    editorconfig: { file: '.editorconfig', exists: true, charset: args.charset, endOfLine: eol, indentStyle: indent },
    preview: content,
    message: `Declared charset ${args.charset}, ${eol}, ${indent} in .editorconfig.`,
  }
}

/**
 * Survey the project's encodings, and convert them to the declared charset.
 *
 * Conversion is the explicit act the guard insists on: a GBK file cannot be edited safely until
 * it becomes the encoding the project declares.
 *
 * @param {any} args
 * @param {string} projectDir
 * @returns {any}
 */
function handleNormalizeEncoding(args, projectDir) {
  const config = readEditorConfig(projectDir)
  const target = typeof args.charset === 'string' ? args.charset : config.charset
  const files = discoverFiles(projectDir).filter((file) => /\.(cpp|h|hpp|inl)$/i.test(file.absolute))

  /** @type {Map<string, { files: number, samples: string[], paths: string[] }>} */
  const survey = new Map()
  for (const file of files) {
    let encoding
    try {
      encoding = detectEncoding(readFileSync(file.absolute))
    } catch {
      continue
    }
    const entry = survey.get(encoding.label) ?? { files: 0, samples: [], paths: [] }
    entry.files += 1
    if (entry.samples.length < 3) entry.samples.push(file.relative)
    entry.paths.push(file.relative)
    survey.set(encoding.label, entry)
  }

  const surveyList = [...survey.entries()].map(([encoding, entry]) => ({
    encoding,
    files: entry.files,
    samples: entry.samples,
  }))

  if (target === undefined) {
    return {
      success: true,
      action: 'normalize_encoding',
      projectDir,
      encodingSurvey: surveyList,
      message: 'No charset is declared. Write .editorconfig first (action:editorconfig charset:utf-8-bom), '
        + 'then normalize to it.',
    }
  }

  // Only convert files that do not already match: a pointless rewrite produces a large diff.
  const wanted = target.toLowerCase() === 'utf-8-bom' ? 'utf8-bom' : 'utf8'
  /** @type {{ file: string, from: string, to: string }[]} */
  const plan = []
  for (const [encoding, entry] of survey) {
    if (encoding === wanted) continue
    // A BOM difference alone is still a real difference under a BOM declaration.
    for (const path of entry.paths) plan.push({ file: path, from: encoding, to: wanted })
  }

  if (args.apply !== true) {
    return {
      success: true,
      action: 'normalize_encoding',
      projectDir,
      applied: false,
      encodingSurvey: surveyList,
      converted: plan.map((entry) => ({ file: entry.file, from: entry.from, to: entry.to })),
      message: plan.length === 0
        ? `Every source file already matches ${target}.`
        : `Dry run: ${plan.length} file(s) would be converted to ${target}. Re-run with apply:true.`,
    }
  }

  /** @type {{ file: string, from: string, to: string }[]} */
  const converted = []
  for (const entry of plan) {
    const absolute = join(projectDir, entry.file)
    try {
      const source = readTextFile(absolute)
      const style = detectStyle(source.text)
      // Re-encode to the target, keeping the text and style untouched.
      const encoded = wanted === 'utf8-bom'
        ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(source.text, 'utf8')])
        : Buffer.from(source.text, 'utf8')
      void style
      writeFileSync(absolute, encoded)
      converted.push({ file: entry.file, from: entry.from, to: entry.to })
    } catch {
      // A file that cannot be converted is reported by its absence from the list.
    }
  }

  return {
    success: true,
    action: 'normalize_encoding',
    projectDir,
    applied: true,
    encodingSurvey: surveyList,
    converted,
    message: converted.length === 0
      ? 'Nothing needed converting.'
      : `Converted ${converted.length} file(s) to ${target}. Review the diff before committing: every byte of those files changed.`,
  }
}

/**
 * @param {any} value
 * @returns {string}
 */
function renderWorkspace(value) {
  const lines = []
  if (!value.success) {
    lines.push(`ue_workspace ${value.action} failed: ${value.message ?? 'unknown error'}`)
    return lines.join('\n')
  }

  if (value.action === 'editorconfig' || value.action === 'normalize_encoding') {
    lines.push(value.message ?? '')
    if (value.editorconfig !== undefined) {
      const c = value.editorconfig
      lines.push(`  .editorconfig ${c.exists ? 'present' : 'absent'}`
        + `${c.charset === undefined ? '' : ` · charset ${c.charset}`}`
        + `${c.endOfLine === undefined ? '' : ` · ${c.endOfLine}`}`
        + `${c.indentStyle === undefined ? '' : ` · ${c.indentStyle}`}`)
    }
    for (const entry of value.encodingSurvey ?? []) {
      lines.push(`  ${entry.encoding} · ${entry.files} file(s)${entry.samples.length > 0 ? ` — ${entry.samples.join(', ')}` : ''}`)
    }
    for (const entry of (value.converted ?? []).slice(0, 12)) {
      lines.push(`  ${entry.file}: ${entry.from} → ${entry.to}`)
    }
    if ((value.converted ?? []).length > 12) lines.push(`  … ${value.converted.length - 12} more`)
    if (typeof value.preview === 'string' && value.preview.length > 0) {
      lines.push('')
      for (const line of value.preview.split('\n').slice(0, 14)) lines.push(`  ${line}`)
    }
    return lines.join('\n')
  }

  if (value.action === 'claim' || value.action === 'release' || value.action === 'claims') {
    lines.push(value.message ?? '')
    for (const path of value.claimed ?? []) lines.push(`  + ${path}`)
    for (const entry of value.takenOver ?? []) lines.push(`  ! took ${entry.path} from ${entry.from}`)
    for (const entry of value.overlaps ?? []) lines.push(`  ~ overlaps ${entry.path} (${entry.from}); specificity decides`)
    for (const path of value.released ?? []) lines.push(`  - ${path}`)
    for (const owner of value.owners ?? []) {
      lines.push(`  ${owner.path} — ${owner.session}${owner.note === undefined ? '' : ` (${owner.note})`} · ${owner.ageSeconds}s`)
    }
    return lines.join('\n')
  }

  if (value.action === 'init') {
    lines.push(value.message ?? 'Workspace ready.')
    lines.push(`  scratch (ignored): ${value.scratchDir}`)
    lines.push(`  tools   (tracked): ${value.toolsDir}`)
    return lines.join('\n')
  }

  if (value.action === 'harden') {
    lines.push(value.message ?? '')
    if ((value.written ?? []).length > 0) for (const rule of value.written) lines.push(`  + ${rule}`)
    if (value.backup !== undefined) lines.push(`  backup: ${value.backup}`)
    if ((value.missingIgnores ?? []).length > 0 && !value.applied) {
      for (const rule of value.missingIgnores) lines.push(`  missing ${rule.pattern} — ${rule.why}`)
    }
    return lines.join('\n')
  }

  if (value.action === 'clean') {
    lines.push(value.message ?? '')
    for (const move of value.moved ?? []) lines.push(`  → ${move.name} (${formatBytes(move.sizeBytes)})`)
    if ((value.skipped ?? []).length > 0) {
      lines.push('  left alone:')
      for (const skip of value.skipped) lines.push(`    ${skip.name} — ${skip.reason}`)
    }
    return lines.join('\n')
  }

  // audit
  lines.push(`${value.projectDir}`)
  lines.push(value.message ?? '')
  lines.push('')
  const interesting = (value.entries ?? []).filter((/** @type {any} */ e) =>
    e.kind !== 'project-standard' && e.kind !== 'build-output')
  for (const entry of interesting.slice(0, 40)) {
    const flag = entry.ignored ? 'ignored' : 'NOT-IGNORED'
    lines.push(`  ${entry.name} · ${entry.kind} · ${formatBytes(entry.sizeBytes)}/${entry.fileCount}f · ${flag}`)
    if (!entry.safeToMove) lines.push(`      ${entry.reason}`)
  }
  if (interesting.length > 40) lines.push(`  … ${interesting.length - 40} more`)

  if ((value.contentPollution ?? []).length > 0) {
    lines.push('')
    lines.push(`Content pollution (${value.contentPollution.length}):`)
    for (const item of value.contentPollution.slice(0, 10)) lines.push(`  ${item.path}`)
  }
  if ((value.missingIgnores ?? []).length > 0) {
    lines.push('')
    lines.push('Missing .gitignore rules:')
    for (const rule of value.missingIgnores) lines.push(`  ${rule.pattern} — ${rule.why}`)
  }
  return lines.join('\n')
}

/**
 * @param {number} bytes
 * @returns {string}
 */
function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}
