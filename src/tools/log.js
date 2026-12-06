/**
 * `ue_log` — read Unreal logs in real time and after the fact.
 *
 * Reading the log file directly, instead of only the stdout a spawned process
 * captured, gives an agent two things the session tail cannot: it can follow an
 * editor while it is still running, and it can read a session that already ended
 * (including crash-time logs). Repetition is collapsed by default so a per-frame
 * warning cannot bury the line that matters.
 *
 * @module unreal-agentkit/src/tools/log
 */

// @ts-check

import { defineTool } from '../lib/tool-kit.js'
import { inspectUproject } from '../lib/engine.js'
import { listLogFiles, readLog, summarizeLog, liveLogPath } from '../lib/log-read.js'
import { existsSync, statSync } from 'node:fs'
import { resolve, join } from 'node:path'

const DESCRIPTION = 'Read Unreal editor logs: list the log files this project has written, read a slice with a '
  + 'resumable byte cursor, or follow the live log. Repeated messages are collapsed by default so a noisy '
  + 'log stays readable. Works while the editor is running and on logs from earlier sessions.'

/**
 * @param {any} ctx
 */
export function registerLogTool(ctx) {
  ctx.tools.register(defineTool({
    name: 'ue_log',
    description: DESCRIPTION,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'read', 'tail', 'summary'],
        description: 'list the project log files, read a chosen file from a cursor, follow the newest log, or summarize which messages repeat most.',
      },
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file; its Saved/Logs and Saved/Crashes are searched.',
      },
      file: {
        type: 'string',
        description: 'For read: a log file name from list (or an absolute path). Defaults to the live log.',
      },
      fromByte: {
        type: 'number',
        description: 'Byte cursor from a previous call (its nextByte). Omit to start at the beginning for read, or at the tail window for tail.',
      },
      maxLines: {
        type: 'number',
        description: 'Maximum lines to return. Defaults to 200, maximum 2000.',
      },
      maxBytes: {
        type: 'number',
        description: 'Maximum bytes to scan per call. Defaults to 2 MiB, maximum 16 MiB.',
      },
      dedupe: {
        type: 'boolean',
        description: 'Collapse repeated messages and report their count. Defaults to true.',
      },
      aggregate: {
        type: 'boolean',
        description: 'With dedupe: sum repeats across the whole slice instead of only consecutive runs.',
      },
      severity: {
        type: 'string',
        enum: ['all', 'error', 'warning', 'display', 'log'],
        description: 'Keep only lines of this severity. Defaults to all.',
      },
      contains: {
        type: 'string',
        description: 'Keep only lines containing this text, case-insensitive.',
      },
      regex: {
        type: 'string',
        description: 'Keep only lines matching this regular expression.',
      },
      top: {
        type: 'number',
        description: 'For summary: how many distinct messages to return, most frequent first. Defaults to 20.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          file: { type: 'string' },
          fileSize: { type: 'integer' },
          lines: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                n: { type: 'integer', required: true },
                text: { type: 'string', required: true },
                count: { type: 'integer', required: true },
              },
            },
          },
          nextByte: { type: 'integer' },
          eof: { type: 'boolean' },
          truncated: { type: 'boolean' },
          staleCursor: { type: 'boolean' },
          partialLinePending: { type: 'boolean' },
          stats: {
            type: 'object',
            additionalProperties: false,
            properties: {
              scanned: { type: 'integer', required: true },
              returned: { type: 'integer', required: true },
              filtered: { type: 'integer', required: true },
              collapsed: { type: 'integer', required: true },
            },
          },
          files: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                size: { type: 'integer', required: true },
                modified: { type: 'string', required: true },
                isLive: { type: 'boolean', required: true },
              },
            },
          },
          message: { type: 'string' },
          entries: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                count: { type: 'integer', required: true },
                text: { type: 'string', required: true },
                firstLine: { type: 'integer', required: true },
              },
            },
          },
          distinct: { type: 'integer' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderLog(value) }],
    },
    async execute(args) {
      try {
        const project = inspectUproject(args.uprojectPath)

        if (args.action === 'list') {
          const files = listLogFiles(project.projectDir)
          const live = liveLogPath(project.projectDir, project.projectName)
          return {
            success: true,
            action: 'list',
            files: files.map((entry) => ({
              name: entry.name,
              kind: entry.kind,
              size: entry.size,
              modified: new Date(entry.mtimeMs).toISOString(),
              isLive: entry.path === live,
            })),
            ...(files.length === 0
              ? { message: 'No logs yet. Run the editor once (ue_editor_session) to produce Saved/Logs.' }
              : {}),
          }
        }

        const target = resolveTargetPath(project.projectDir, project.projectName, args.file)

        if (args.action === 'summary') {
          const summary = summarizeLog({
            path: target,
            fromByte: args.fromByte,
            maxBytes: args.maxBytes,
            top: args.top,
            severity: args.severity,
            contains: args.contains,
            regex: args.regex,
          })
          return {
            success: true,
            action: 'summary',
            file: target,
            fileSize: summary.fileSize,
            lines: [],
            entries: summary.entries,
            distinct: summary.distinct,
            nextByte: summary.nextByte,
            eof: summary.nextByte >= summary.fileSize,
            truncated: false,
            staleCursor: false,
            partialLinePending: false,
            stats: { scanned: summary.scanned, returned: summary.entries.length, filtered: 0, collapsed: summary.scanned - summary.entries.length },
          }
        }
        // `tail` without a cursor starts a bounded window from the end, so following a
        // live log does not re-read the whole file on the first poll.
        let fromByte = args.fromByte
        if (fromByte === undefined && args.action === 'tail') {
          const size = fileSizeOf(target)
          const window = Math.min(args.maxBytes ?? 2 * 1024 * 1024, 512 * 1024)
          fromByte = Math.max(0, size - window)
        }
        const result = readLog({
          path: target,
          fromByte,
          maxBytes: args.maxBytes,
          maxLines: args.maxLines,
          dedupe: args.dedupe,
          aggregate: args.aggregate,
          severity: args.severity,
          contains: args.contains,
          regex: args.regex,
        })

        return {
          success: true,
          action: args.action,
          file: target,
          fileSize: result.fileSize,
          lines: result.lines,
          nextByte: result.nextByte,
          eof: result.eof,
          truncated: result.truncated,
          staleCursor: result.staleCursor,
          partialLinePending: result.partialLinePending,
          stats: result.stats,
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        /** @type {string|undefined} */
        const code = error instanceof Error && 'code' in error ? String(error.code) : undefined
        return {
          success: false,
          action: args.action,
          lines: [],
          message: code === undefined ? message : `${code}: ${message}`,
        }
      }
    },
  }))
}

/**
 * Resolve which log file a read/tail targets.
 *
 * `tail` with no cursor starts a bounded window from the current end so the caller
 * sees recent activity without re-reading a multi-megabyte file; a caller that
 * passes `fromByte` gets exactly the new bytes since its last call.
 *
 * @param {string} projectDir
 * @param {string} projectName
 * @param {string|undefined} file
 * @returns {string}
 */
function resolveTargetPath(projectDir, projectName, file) {
  if (file !== undefined && file.length > 0) {
    if (/^[A-Za-z]:[\\/]/.test(file) || file.startsWith('/')) return resolve(file)
    const direct = join(projectDir, 'Saved', 'Logs', file)
    if (existsSync(direct)) return direct
    // A crash-folder name is relative to Saved/Crashes.
    const crash = join(projectDir, 'Saved', 'Crashes', file)
    if (existsSync(crash)) return crash
    return direct
  }
  return liveLogPath(projectDir, projectName)
}

/**
 * @param {string} p
 * @returns {number}
 */
function fileSizeOf(p) {
  try {
    return statSync(p).size
  } catch {
    return 0
  }
}

/**
 * @param {any} value
 * @returns {string}
 */
function renderLog(value) {
  const lines = []
  if (!value.success) {
    lines.push(`ue_log ${value.action} failed: ${value.message ?? 'unknown error'}`)
    return lines.join('\n')
  }

  if (value.action === 'list') {
    if ((value.files ?? []).length === 0) return value.message ?? 'No logs found.'
    lines.push(`${value.files.length} log file(s):`)
    for (const entry of value.files) {
      lines.push(`  ${entry.isLive ? '*' : ' '} ${entry.name} · ${entry.kind} · ${formatBytes(entry.size)} · ${entry.modified}`)
    }
    return lines.join('\n')
  }

  if (value.action === 'summary') {
    lines.push(`${value.file}`)
    lines.push(`${value.stats?.scanned ?? 0} line(s) · ${value.distinct ?? 0} distinct message(s) · top ${value.entries.length}:`)
    lines.push('')
    for (const entry of value.entries) {
      lines.push(`  ×${String(entry.count).padStart(5)}  ${entry.text.slice(0, 160)}`)
    }
    return lines.join('\n')
  }

  const s = value.stats
  lines.push(`${value.file}`)
  lines.push(`${s.returned} line(s) from ${s.scanned} scanned · ${s.filtered} filtered · ${s.collapsed} repeats collapsed`
    + `${value.eof ? ' · end of file' : ` · nextByte ${value.nextByte}`}${value.truncated ? ' · truncated' : ''}`)
  // A rotated log makes the previous cursor meaningless; say so instead of letting the
  // caller keep polling a cursor that now points at a different file.
  if (value.staleCursor === true) {
    lines.push('note: the cursor was past the end of this file, so the log rotated or was truncated.')
    lines.push('      Re-run action:list to pick the current log, then start from its nextByte.')
  }
  if (value.partialLinePending === true) {
    lines.push('note: the last line is incomplete and was withheld; it appears on the next read.')
  }

  if (value.lines.length === 0) {
    lines.push('(no lines matched)')
    return lines.join('\n')
  }
  lines.push('')
  for (const line of value.lines) {
    const count = line.count > 1 ? ` ×${line.count}` : ''
    lines.push(`${String(line.n).padStart(6)} ${line.text}${count}`)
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
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
