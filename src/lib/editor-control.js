/**
 * Graceful shutdown of a running Unreal Editor.
 *
 * The existing `terminateTree` helper uses `taskkill /F`: correct for a headless session this plugin
 * started and must clean up, but wrong for an editor the user opened. A forced kill of a live editor
 * loses unsaved work and can leave stale DLL locks and lock files behind — the exact mess a build
 * agent is trying to avoid.
 *
 * So closing goes through `CloseMainWindow()` (WM_CLOSE): the editor saves what it can, releases its
 * DLLs and exits on its own terms. We then *wait and verify* the PID is gone before reporting success.
 * A forced kill exists only behind an explicit `force` flag, and is reported separately so the caller
 * never mistakes it for a clean shutdown.
 */
import { execFile } from 'node:child_process'

/**
 * Ask a process to close its main window, then wait for it to exit.
 *
 * @param {number} pid
 * @param {{ timeoutMs?: number, force?: boolean }} [options]
 * @returns {Promise<{ closed: boolean, forced: boolean, waitedMs: number, note?: string }>}
 */
export async function closeEditorGracefully(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { closed: false, forced: false, waitedMs: 0, note: 'invalid pid' }
  }
  if (process.platform !== 'win32') {
    return { closed: false, forced: false, waitedMs: 0, note: 'graceful close is implemented for Windows only' }
  }

  const timeoutMs = options.timeoutMs ?? 15000
  const started = Date.now()

  // CloseMainWindow returns false when there is no window (a -Cmd process) or the process refuses.
  const signalled = await sendCloseMainWindow(pid)
  if (!signalled) {
    return {
      closed: false,
      forced: false,
      waitedMs: Date.now() - started,
      note: 'no main window to close (a commandlet has none), or the process refused WM_CLOSE',
    }
  }

  const exited = await waitForExit(pid, timeoutMs)
  if (exited) {
    return { closed: true, forced: false, waitedMs: Date.now() - started }
  }

  if (options.force !== true) {
    return {
      closed: false,
      forced: false,
      waitedMs: Date.now() - started,
      note: `the editor did not exit within ${timeoutMs} ms after WM_CLOSE; pass force:true to kill it (unsaved work will be lost)`,
    }
  }

  // Explicitly requested. Kill the tree, then verify rather than assuming success.
  await runKill('taskkill', ['/PID', String(pid), '/T', '/F'])
  const killed = await waitForExit(pid, 5000)
  return {
    closed: killed,
    forced: true,
    waitedMs: Date.now() - started,
    ...(killed ? {} : { note: 'force kill was issued but the process is still present' }),
  }
}

/**
 * Send WM_CLOSE via PowerShell's CloseMainWindow().
 *
 * @param {number} pid
 * @returns {Promise<boolean>}
 */
function sendCloseMainWindow(pid) {
  const script = `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p -and $p.CloseMainWindow()) { 'SENT' } else { 'NO' }`
  return runPowerShell(script).then((out) => out?.trim() === 'SENT')
}

/**
 * Poll for a PID to disappear.
 *
 * @param {number} pid
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
export async function waitForExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!(await processAlive(pid))) return true
    await sleep(250)
  }
  return !(await processAlive(pid))
}

/**
 * @param {number} pid
 * @returns {Promise<boolean>}
 */
function processAlive(pid) {
  return runPowerShell(`if (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { 'YES' } else { 'NO' }`)
    .then((out) => out?.trim() === 'YES')
}

/**
 * @param {string} file
 * @param {string[]} args
 */
function runKill(file, args) {
  return new Promise((resolveKill) => {
    const child = execFile(file, args, { windowsHide: true, timeout: 15000 }, () => resolveKill(undefined))
    child.once('error', () => resolveKill(undefined))
  })
}

/**
 * @param {string} script
 * @returns {Promise<string|undefined>}
 */
function runPowerShell(script) {
  return new Promise((resolve) => {
    execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout: 10000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout) => resolve(error === null ? stdout : undefined),
    )
  })
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}
