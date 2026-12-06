/**
 * Detect an Unreal Editor that is already running on a project.
 *
 * The engine lease only knows about sessions *this plugin started*. An editor the user launched
 * from Explorer — or from the Unreal AgentLink bridge — is invisible to it, holds the project's
 * `UnrealEditor-<Name>.dll`, and makes a build of that same project fail at link with LNK1104 after
 * however long the compile takes.
 *
 * Detecting it up front turns a late linker error into an immediate, actionable refusal.
 *
 * ## How, and what it costs
 *
 * Windows `tasklist` reports image names and PIDs but **not** command lines, so it cannot tell which
 * project an editor has open. `wmic` is gone from current Windows 11 builds. What remains without a
 * dependency is PowerShell's CIM query, which costs a few hundred milliseconds — cheap next to a
 * build, and skipped entirely for tools that do not need it.
 *
 * Detection is best-effort by design: if the query fails, the caller is told `available: false` and
 * the build proceeds. Refusing a build because a process query broke would be worse than the LNK1104
 * it was trying to prevent.
 *
 * @module unreal-agentkit/lib/editor-processes
 */

// @ts-check

import { execFile } from 'node:child_process'
import { dirname } from 'node:path'

/** Image names that hold a project's module DLLs. */
const EDITOR_IMAGES = ['UnrealEditor.exe', 'UnrealEditor-Cmd.exe', 'UnrealEditor-Win64-Debug.exe']

/**
 * @typedef {object} EditorProcess
 * @property {number} pid
 * @property {string} exe
 * @property {string} command
 * @property {string} [projectFile] The `.uproject` the process was started with.
 * @property {string} [projectDir]
 */

/**
 * Enumerate running Unreal editors with their command lines.
 *
 * @param {object} [options]
 * @param {number} [options.timeoutMs]
 * @returns {Promise<{ available: boolean, editors: EditorProcess[], note?: string }>}
 */
export async function listUnrealEditors(options = {}) {
  if (process.platform !== 'win32') {
    // ps(1) is available elsewhere, but this detection was written for the Windows image names
    // above; saying so is better than pretending the check ran.
    return { available: false, editors: [], note: 'editor detection is implemented for Windows only' }
  }

  const filter = EDITOR_IMAGES.map((name) => `name='${name}'`).join(' or ')
  const script = `Get-CimInstance Win32_Process -Filter "${filter}" | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress`

  const raw = await runPowerShell(script, options.timeoutMs ?? 8000)
  if (raw === undefined) {
    return { available: false, editors: [], note: 'the process query did not return' }
  }

  const text = raw.trim()
  if (text.length === 0) return { available: true, editors: [] }

  /** @type {any} */
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { available: false, editors: [], note: 'the process query returned something that is not JSON' }
  }

  // A single match serialises as an object rather than a one-element array.
  const rows = Array.isArray(parsed) ? parsed : [parsed]
  /** @type {EditorProcess[]} */
  const editors = []
  for (const row of rows) {
    const pid = Number(row?.ProcessId)
    if (!Number.isFinite(pid)) continue
    const command = typeof row?.CommandLine === 'string' ? row.CommandLine : ''
    const projectFile = projectFromCommandLine(command)
    editors.push({
      pid,
      exe: typeof row?.Name === 'string' ? row.Name : '',
      command,
      ...(projectFile === undefined ? {} : { projectFile, projectDir: dirname(projectFile) }),
    })
  }
  return { available: true, editors }
}

/**
 * Editors that hold a specific project's DLLs.
 *
 * Comparison is on the normalised project directory: the same project spelled with a different
 * separator, case, or trailing slash is the same project.
 *
 * @param {object} options
 * @param {string} options.projectDir
 * @param {number} [options.timeoutMs]
 * @returns {Promise<{ available: boolean, matches: EditorProcess[], note?: string }>}
 */
export async function findEditorsOnProject(options) {
  const listed = await listUnrealEditors({ timeoutMs: options.timeoutMs })
  if (!listed.available) return { available: false, matches: [], ...(listed.note === undefined ? {} : { note: listed.note }) }

  const wanted = normalizePath(options.projectDir)
  const matches = listed.editors.filter((editor) => editor.projectDir !== undefined && normalizePath(editor.projectDir) === wanted)
  return { available: true, matches }
}

/**
 * The `.uproject` a command line was started with, if any.
 *
 * Argument shapes seen in practice: `"C:\Proj\P.uproject"`, `-project="C:\Proj\P.uproject"`, and a
 * bare path with no quoting. Taking the first token that ends in `.uproject` covers all three.
 *
 * @param {string} command
 * @returns {string|undefined}
 */
export function projectFromCommandLine(command) {
  // Quoted first: a path with spaces is the normal case on Windows.
  const quoted = /"([^"]+\.uproject)"/i.exec(command)
  if (quoted !== null) return quoted[1]
  const bare = /(?:^|\s)([A-Za-z]:\\[^\s"]*\.uproject)/i.exec(command)
  if (bare !== null) return bare[1]
  return undefined
}

/**
 * @param {string} value
 * @returns {string}
 */
function normalizePath(value) {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * Run a PowerShell script and resolve to its stdout, or undefined when it fails.
 *
 * The failure is deliberately indistinguishable from "no output": both mean "do not act on this".
 *
 * @param {string} script
 * @param {number} timeoutMs
 * @returns {Promise<string|undefined>}
 */
function runPowerShell(script, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error !== null) {
          resolve(undefined)
          return
        }
        resolve(stdout)
      },
    )
  })
}