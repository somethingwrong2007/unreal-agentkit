/**
 * UI metadata for tool results.
 *
 * A tool's rendered text is written for the model: it is prose it can act on. A chat card needs
 * something different — a status, a count, an owner, a file:line. Parsing the rendered text back
 * into that would be brittle and would break every time the wording changes.
 *
 * So the tool returns a `meta` object beside its value. The Host records it on the tool/result
 * event, `ToolResultNode.meta` hands it to the view, and the card reads it directly.
 *
 * `meta` is bounded on purpose: it is stored in the session log, so it carries counts, the first
 * few diagnostics, and never a log dump.
 *
 * @module unreal-agentkit/lib/ui-meta
 */

// @ts-check

/** Diagnostics kept in `meta`; the full list stays in the tool result. */
const MAX_META_ERRORS = 12

/**
 * The four visual states a settled tool call can be in.
 *
 * They exist because "red" for everything makes users numb to it. A build that recovered on a
 * retry, a failure that belongs to another session, and a timeout that needs a decision are not
 * the same problem and do not need the same reaction.
 *
 * @typedef {'ok' | 'recovered' | 'recovering' | 'others' | 'needs-action'} UiStatus
 */

/**
 * Build the meta for a `ue_compile` call.
 *
 * @param {object} input
 * @param {boolean} input.success
 * @param {number} input.exitCode
 * @param {boolean} input.timedOut
 * @param {number} input.durationMs
 * @param {number} input.attempts
 * @param {string} [input.target]
 * @param {{ mine: any[], others: any[], unowned: any[] }} [input.attribution]
 * @param {{ file?: string, line?: number, severity: string, message: string }[]} [input.errors]
 * @param {number} [input.warningCount]
 * @param {number} [input.changedOutside]
 * @param {string} [input.session]
 * @returns {object}
 */
export function compileMeta(input) {
  const errors = input.errors ?? []
  const attribution = input.attribution ?? { mine: [], others: [], unowned: [] }

  /** @type {Record<string, number>} */
  const othersByOwner = {}
  for (const entry of attribution.others) {
    const owner = typeof entry.owner === 'string' ? entry.owner : 'unknown'
    othersByOwner[owner] = (othersByOwner[owner] ?? 0) + 1
  }

  const status = classifyCompile({
    success: input.success,
    timedOut: input.timedOut,
    attempts: input.attempts,
    mine: attribution.mine.length,
    others: attribution.others.length,
    unowned: attribution.unowned.length,
  })

  return {
    kind: 'ue-compile',
    status,
    success: input.success,
    exitCode: input.exitCode,
    timedOut: input.timedOut,
    durationMs: input.durationMs,
    attempts: input.attempts,
    ...(input.target === undefined ? {} : { target: input.target }),
    errorCount: errors.filter((entry) => entry.severity === 'error').length,
    warningCount: input.warningCount ?? errors.filter((entry) => entry.severity === 'warning').length,
    attribution: {
      mine: attribution.mine.length,
      others: attribution.others.length,
      unowned: attribution.unowned.length,
      owners: Object.entries(othersByOwner).map(([owner, count]) => ({ owner, count })),
    },
    // Bounded: enough to act on without turning the log into a diagnostics store.
    errors: errors.slice(0, MAX_META_ERRORS).map((entry) => ({
      ...(entry.file === undefined ? {} : { file: entry.file }),
      ...(entry.line === undefined ? {} : { line: entry.line }),
      severity: entry.severity,
      message: entry.message.slice(0, 200),
    })),
    errorTotal: errors.length,
    ...(input.changedOutside === undefined || input.changedOutside === 0
      ? {}
      : { changedOutside: input.changedOutside }),
    ...(input.session === undefined ? {} : { session: input.session }),
  }
}

/**
 * @param {object} input
 * @param {boolean} input.success
 * @param {boolean} input.timedOut
 * @param {number} input.attempts
 * @param {number} input.mine
 * @param {number} input.others
 * @param {number} input.unowned
 * @returns {UiStatus}
 */
export function classifyCompile(input) {
  if (input.success) {
    // A build that needed a retry because a DLL was locked is a success with a cost worth showing.
    return input.attempts > 1 ? 'recovered' : 'ok'
  }
  if (input.timedOut) return 'needs-action'
  // Nothing of mine and something of theirs: the default action is to wait, not to fix.
  if (input.others > 0 && input.mine === 0 && input.unowned === 0) return 'others'
  return 'needs-action'
}

/**
 * Build the meta for a `ue_editor_session` call.
 *
 * `timedOut` and a crash are deliberately separate statuses: one means the deadline was too
 * short, the other means the editor is unstable, and the user's next move differs completely.
 *
 * @param {object} input
 * @param {boolean} input.success
 * @param {number} input.exitCode
 * @param {boolean} input.timedOut
 * @param {number} input.durationMs
 * @param {{ kind?: string, severity?: string, message?: string, dumpPath?: string }} [input.crash]
 * @param {number} [input.residuals]
 * @param {string} [input.commandlet]
 * @returns {object}
 */
export function editorSessionMeta(input) {
  const crash = input.crash
  // An `ensure` is a handled assertion, not a crash; treating it as one would cry wolf.
  const fatalCrash = crash !== undefined && crash.severity !== 'ensure'

  /** @type {UiStatus} */
  let status
  if (input.timedOut) status = 'needs-action'
  else if (fatalCrash) status = 'needs-action'
  else if (input.success) status = 'ok'
  else status = 'needs-action'

  return {
    kind: 'ue-editor-session',
    status,
    success: input.success,
    exitCode: input.exitCode,
    timedOut: input.timedOut,
    durationMs: input.durationMs,
    ...(input.commandlet === undefined ? {} : { commandlet: input.commandlet }),
    ...(crash === undefined
      ? {}
      : {
        crash: {
          severity: crash.severity === 'ensure' ? 'ensure' : 'fatal',
          ...(crash.kind === undefined ? {} : { kind: crash.kind }),
          ...(crash.message === undefined ? {} : { message: crash.message.slice(0, 200) }),
          ...(crash.dumpPath === undefined ? {} : { hasReport: true }),
        },
      }),
    ...(input.residuals === undefined || input.residuals === 0 ? {} : { residuals: input.residuals }),
  }
}

/**
 * What the user can do about a status. The card shows this as the next action rather than
 * leaving the user to infer it.
 *
 * @param {string} kind
 * @param {any} meta
 * @returns {string}
 */
export function nextAction(kind, meta) {
  if (meta === undefined || meta === null) return ''

  if (kind === 'ue-compile') {
    if (meta.status === 'ok') return ''
    if (meta.status === 'recovered') return ''
    if (meta.timedOut) return 'The deadline expired. Raise timeoutSeconds, or narrow the target.'
    if ((meta.attribution?.others ?? 0) > 0 && (meta.attribution?.mine ?? 0) === 0) {
      const owner = meta.attribution?.owners?.[0]?.owner
      return owner === undefined
        ? 'These errors belong to another session. Wait for it, or claim the file to take it over.'
        : `These errors come from ${owner}. Wait for it, or claim the file to take it over.`
    }
    if ((meta.attribution?.mine ?? 0) > 0) return 'Fix the errors in files you claimed, then build again.'
    return 'Review the diagnostics; no session has claimed the failing files.'
  }

  if (kind === 'ue-editor-session') {
    if (meta.status === 'ok') return ''
    if (meta.timedOut) return 'The deadline expired and the process tree was killed. Raise timeoutSeconds if the work needs longer.'
    if (meta.crash?.severity === 'fatal') {
      return 'The engine crashed. Read the crash report with ue_log before retrying the same command.'
    }
    return 'The session exited non-zero. Read the log with ue_log for the engine-side reason.'
  }

  return ''
}