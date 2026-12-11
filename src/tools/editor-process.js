/**
 * `ue_editor_process` — see which Unreal Editors are running, and close one safely.
 *
 * A build can fail at link because some *other* editor holds the project's module DLLs. Before this
 * tool an agent could detect that condition (`ue_compile` does) but had no safe way to resolve it:
 * the only lever was `taskkill /F`, which loses unsaved work and can leave stale DLL locks.
 *
 * `list` is read-only and shows every editor with the project it has open. `close` sends WM_CLOSE and
 * waits for a clean exit. Force-killing is available but opt-in and reported distinctly, so it can
 * never be mistaken for a graceful shutdown.
 */
import { defineTool } from '../lib/tool-kit.js'
import { listUnrealEditors } from '../lib/editor-processes.js'
import { closeEditorGracefully } from '../lib/editor-control.js'

const DESCRIPTION = 'List the Unreal Editor processes currently running (there may be several) and which '
  + 'project each has open, or close one safely. `list` is read-only. `close` sends a graceful WM_CLOSE, '
  + 'waits for the process to exit and verifies it is gone; force:true escalates to taskkill /F and is '
  + 'reported as forced (unsaved work is lost). Use this to resolve a build blocked by an editor holding '
  + 'the project DLLs. trusted:true is a caller assertion that it started the editor itself and may '
  + 'close it without the pid-ownership gate; graceful close then needs no further confirmation.'

/**
 * @param {any} ctx
 */
export function registerEditorProcessTool(ctx) {
  ctx.tools.register(defineTool({
    name: 'ue_editor_process',
    description: DESCRIPTION,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'close'],
        description: 'list: every running Unreal Editor with its pid, command line and project. '
          + 'close: gracefully close an editor by pid.',
      },
      pid: {
        type: 'integer',
        description: 'For close: the process id to close. Take it from a prior list.',
      },
      force: {
        type: 'boolean',
        description: 'For close: after a graceful close fails, force kill with taskkill /F. Unsaved work is lost.',
      },
      trusted: {
        type: 'boolean',
        description: 'For close: assert that this caller started the editor (e.g. via bash) and may close it '
          + 'without the ownership check. Only skips the pid check; force:true is still required to kill.',
      },
      timeoutSeconds: {
        type: 'number',
        description: 'For close: how long to wait for a graceful exit. Defaults to 15 seconds.',
      },
      projectPath: {
        type: 'string',
        description: 'Optional .uproject path to restrict list to editors holding that project.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          available: { type: 'boolean' },
          editors: { type: 'array', items: { type: 'object', additionalProperties: true } },
          editorCount: { type: 'integer' },
          closed: { type: 'boolean' },
          forced: { type: 'boolean' },
          pid: { type: 'integer' },
          waitedMs: { type: 'integer' },
          note: { type: 'string' },
          reason: { type: 'string' },
          error: { type: 'string' },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderEditorProcess(value) }],
    },
    async execute(args, ctx) {
      const action = args.action === 'close' ? 'close' : 'list'

      if (action === 'list') {
        const listed = await listUnrealEditors()
        let editors = listed.editors
        if (typeof args.projectPath === 'string' && args.projectPath.length > 0) {
          const wanted = normalize(args.projectPath)
          editors = editors.filter((editor) => editor.projectDir !== undefined
            && normalize(editor.projectDir) === wanted)
        }
        return {
          success: true,
          action: 'list',
          available: listed.available,
          editors,
          editorCount: editors.length,
          ...(listed.note === undefined ? {} : { note: listed.note }),
          message: listed.available
            ? `${editors.length} Unreal Editor process(es) running.`
            : `the process query was unavailable: ${listed.note ?? 'unknown reason'}`,
        }
      }

      // close
      if (!Number.isInteger(args.pid) || args.pid <= 0) {
        return {
          success: false, action: 'close', reason: 'no-pid',
          error: 'close needs a pid. Run action:list first and take a pid from its result.',
          editors: [], editorCount: 0,
        }
      }

      // Confirm the pid is actually an Unreal editor before touching it: a stale or recycled pid
      // must never be closed just because the caller supplied a number. trusted:true is the caller's
      // assertion that it owns the process — a GUI editor the agent launched via bash can then be
      // closed without proving ownership again. Force still needs its own flag.
      const trusted = args.trusted === true
      if (!trusted) {
        const listed = await listUnrealEditors()
        if (listed.available) {
          const target = listed.editors.find((editor) => editor.pid === args.pid)
          if (target === undefined) {
            return {
              success: false, action: 'close', reason: 'not-an-editor',
              error: `pid ${args.pid} is not a running Unreal Editor. Run action:list and use a pid from it, or pass trusted:true if this caller started it.`,
              editors: [], editorCount: listed.editors.length, pid: args.pid,
            }
          }
        } else {
          return {
            success: false, action: 'close', reason: 'query-unavailable',
            error: `cannot verify that pid ${args.pid} is an editor: ${listed.note ?? 'process query failed'}. No process was touched. Pass trusted:true if this caller started it.`,
            editors: [], editorCount: 0, pid: args.pid,
          }
        }
      }

      const timeoutMs = typeof args.timeoutSeconds === 'number' && args.timeoutSeconds > 0
        ? Math.min(args.timeoutSeconds * 1000, 120000)
        : 15000
      const result = await closeEditorGracefully(args.pid, { timeoutMs, force: args.force === true })

      return {
        success: result.closed,
        action: 'close',
        pid: args.pid,
        closed: result.closed,
        forced: result.forced,
        trusted,
        waitedMs: result.waitedMs,
        ...(result.note === undefined ? {} : { note: result.note }),
        editors: [], editorCount: 0,
        message: result.closed
          ? result.forced
            ? `pid ${args.pid} was force-killed after a graceful close failed. Unsaved work may be lost.`
            : `pid ${args.pid} exited cleanly after WM_CLOSE.`
          : `pid ${args.pid} could not be closed. ${result.note ?? ''}`,
      }
    },
  }))
}

/** @param {string} value */
function normalize(value) {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * @param {any} value
 * @returns {string}
 */
function renderEditorProcess(value) {
  if (value.action === 'list') {
    if (value.available === false) return `ue_editor_process: process query unavailable — ${value.note ?? 'unknown'}`
    const lines = [`${value.editorCount ?? 0} Unreal Editor process(es) running`]
    for (const editor of value.editors ?? []) {
      const project = editor.projectFile ?? '(no project in command line)'
      lines.push(`  pid ${editor.pid} [${editor.exe}] — ${project}`)
    }
    return lines.join('\n')
  }
  if (value.success !== true) {
    return `ue_editor_process: ${value.error ?? value.message ?? 'failed'}`
  }
  return `pid ${value.pid}: ${value.message ?? (value.forced === true ? 'force-killed' : 'closed cleanly')}`
}
