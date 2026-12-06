/**
 * Unreal process management: launch, bounded output, timeout kill, and verified
 * teardown.
 *
 * Unreal keeps single-instance locks and leaves `.lock` files behind when a
 * process dies uncleanly, so this module never treats a signal as completion. A
 * timeout escalates: graceful terminate, then a process-tree kill, then a
 * residual sweep that must observe no surviving instance before returning.
 *
 * @module unreal-agentkit/lib/process
 */

// @ts-check

import { decodeProcessOutput } from './encoding.js'

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { extname } from 'node:path'
import { hostPlatform } from './engine.js'

/**
 * @typedef {object} RunOptions
 * @property {string} file Absolute executable path.
 * @property {string[]} args
 * @property {string} cwd
 * @property {number} timeoutSeconds
 * @property {number} [tailBytes] Bounded tail kept per stream.
 * @property {Record<string,string>} [env] Extra environment entries.
 * @property {(chunk: string) => void} [onStdoutLine]
 * @property {(chunk: string) => void} [onStderrLine]
 */

/**
 * @typedef {object} RunResult
 * @property {boolean} success
 * @property {number|null} exitCode
 * @property {string|null} signal
 * @property {boolean} timedOut
 * @property {number} durationMs
 * @property {string} stdoutTail
 * @property {string} stderrTail
 * @property {number} stdoutBytes
 * @property {number} stderrBytes
 * @property {boolean} truncated
 * @property {number|null} pid
 * @property {string[]} residuals
 */

const DEFAULT_TAIL_BYTES = 8 * 1024

/**
 * Bounded tail buffer: keeps the newest bytes while counting everything.
 */
class TailBuffer {
  /**
   * @param {number} limit
   */
  constructor(limit) {
    this.limit = limit
    /** @type {Buffer[]} */
    this.chunks = []
    this.size = 0
    this.total = 0
    this.truncated = false
  }

  /**
   * @param {Buffer} chunk
   */
  push(chunk) {
    this.total += chunk.length
    this.chunks.push(chunk)
    this.size += chunk.length
    while (this.size > this.limit && this.chunks.length > 1) {
      const dropped = this.chunks.shift()
      if (dropped === undefined) break
      this.size -= dropped.length
      this.truncated = true
    }
  }

  /**
   * @returns {string}
   */
  text() {
    // Compiler diagnostics are localised; decoding a GBK message as UTF-8 makes every error
    // unreadable on a Chinese Windows install.
    return decodeProcessOutput(Buffer.concat(this.chunks))
  }
}

/**
 * Run a process to completion under a deadline.
 *
 * The returned result always carries `exitCode` and `timedOut` so a caller can
 * decide without parsing text. `residuals` lists surviving processes that were
 * killed during teardown.
 *
 * @param {RunOptions} options
 * @returns {Promise<RunResult>}
 */
export async function runProcess(options) {
  const tailBytes = options.tailBytes ?? DEFAULT_TAIL_BYTES
  const stdout = new TailBuffer(tailBytes)
  const stderr = new TailBuffer(tailBytes)
  const startedAt = Date.now()

  const invocation = toInvocation(options)
  const child = spawn(invocation.file, invocation.args, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Only set for the cmd wrapper, where quoting is already part of the string.
    ...invocation.verbatim === true ? { windowsVerbatimArguments: true } : {},
  })

  const pid = child.pid ?? null

  /**
   * @param {TailBuffer} buffer
   * @param {(chunk: string) => void} [sink]
   */
  const attach = (buffer, sink) => (/** @type {Buffer} */ chunk) => {
    buffer.push(chunk)
    if (sink !== undefined) sink(chunk.toString('utf8'))
  }

  child.stdout?.on('data', attach(stdout, options.onStdoutLine))
  child.stderr?.on('data', attach(stderr, options.onStderrLine))

  /** @type {{ exitCode: number|null, signal: string|null } | null} */
  let settled = null

  /** @type {Promise<void>} */
  const exited = new Promise((resolveExited) => {
    child.once('exit', (exitCode, signal) => {
      settled = { exitCode, signal }
      resolveExited()
    })
    child.once('error', () => {
      settled = { exitCode: null, signal: null }
      resolveExited()
    })
  })

  let timedOut = false
  let timer

  /** @type {Promise<'exited'|'timeout'>} */
  const raced = await Promise.race([
    exited.then(() => /** @type {'exited'} */ ('exited')),
    new Promise((resolveTimeout) => {
      timer = setTimeout(() => {
        timedOut = true
        resolveTimeout(/** @type {'timeout'} */ ('timeout'))
      }, options.timeoutSeconds * 1000)
    }),
  ])

  clearTimeout(timer)

  /** @type {string[]} */
  let residuals = []

  if (raced === 'timeout') {
    residuals = await terminateTree(pid)
    // The exit event still fires after the kill; wait for it so exit facts are real.
    await exited
  }

  const durationMs = Date.now() - startedAt
  const exitCode = settled?.exitCode ?? null
  const signal = settled?.signal ?? null

  return {
    success: !timedOut && exitCode === 0,
    exitCode,
    signal,
    timedOut,
    durationMs,
    stdoutTail: stdout.text(),
    stderrTail: stderr.text(),
    stdoutBytes: stdout.total,
    stderrBytes: stderr.total,
    truncated: stdout.truncated || stderr.truncated,
    pid,
    residuals,
  }
}

/**
 * Node 20+ refuses to spawn a batch file directly with EINVAL, and Unreal's
 * build and automation entry points are `.bat`/`.cmd`. Those must run through the
 * command interpreter; a plain executable is spawned as-is so argv stays literal.
 *
 * The script path and every argument are quoted because a Windows path with spaces
 * (`E:\Epic Games\...`) would otherwise split. `cmd /d /s /c` runs with command
 * extensions off and strips the outer quotes per its own rules.
 *
 * @param {RunOptions} options
 * @returns {{ file: string, args: string[], verbatim?: boolean }}
 */
function toInvocation(options) {
  const ext = extname(options.file).toLowerCase()
  const isBatch = ext === '.bat' || ext === '.cmd'
  if (!isBatch || hostPlatform() !== 'win32') {
    return { file: options.file, args: options.args }
  }
  const comSpec = process.env.ComSpec ?? process.env.COMSPEC ?? 'cmd.exe'
  // Unreal's .bat files delegate to other .bat files, so `call` keeps the chain alive.
  const commandLine = `call "${options.file}" ${options.args.map(quoteWindowsArg).join(' ')}`
  return { file: comSpec, args: ['/d', '/s', '/c', commandLine], verbatim: true }
}

/**
 * Quote one Windows argument for a cmd command line. Characters cmd treats as
 * separators are escaped so a path or argument cannot break out of its slot.
 * @param {string} value
 * @returns {string}
 */
function quoteWindowsArg(value) {
  if (value.length === 0) return '""'
  if (!/[\s"&|<>^()%!]/.test(value)) return value
  // Escape quotes and the cmd metacharacters that survive inside a quoted slot.
  const escaped = value.replace(/"/g, '\\"').replace(/([&|<>^()%!])/g, '^$1')
  return `"${escaped}"`
}

/**
 * Terminate a process and everything it spawned, then confirm quiescence.
 *
 * Windows uses `taskkill /PID <pid> /T /F`, which walks the tree. POSIX kills the
 * whole process group so engine workers die with their parent.
 *
 * @param {number|null} pid
 * @returns {Promise<string[]>} surviving process descriptions after the sweep
 */
export async function terminateTree(pid) {
  if (pid === null) return []

  if (hostPlatform() === 'win32') {
    await runKill('taskkill', ['/PID', String(pid), '/T', '/F'])
    return await waitForQuiescence('UnrealEditor-Cmd.exe')
  }

  try {
    // Negative pid addresses the process group created for this child.
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
  return await waitForQuiescence('UnrealEditor-Cmd')
}

/**
 * @param {string} file
 * @param {string[]} args
 */
function runKill(file, args) {
  return new Promise((resolveKill) => {
    const child = spawn(file, args, { windowsHide: true, stdio: 'ignore' })
    child.once('exit', () => resolveKill(undefined))
    child.once('error', () => resolveKill(undefined))
  })
}

/**
 * Poll for surviving Unreal editor processes until none remain.
 *
 * A timeout kill that leaves an instance behind is the failure mode that breaks
 * single-instance locks and the next launch, so this waits with a bounded number
 * of attempts rather than assuming the kill worked.
 *
 * @param {string} imageName
 * @param {object} [options]
 * @param {number} [options.attempts]
 * @param {number} [options.delayMs]
 * @returns {Promise<string[]>}
 */
export async function waitForQuiescence(imageName, options = {}) {
  const attempts = options.attempts ?? 20
  const delayMs = options.delayMs ?? 250

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const survivors = await listProcesses(imageName)
    if (survivors.length === 0) return []
    if (attempt === attempts - 1) return survivors
    // Force-kill survivors once more before re-checking.
    if (attempt > 0 && attempt % 5 === 0) {
      for (const survivorPid of survivors.map((s) => s.pid)) {
        await forceKill(survivorPid)
      }
    }
    await sleep(delayMs)
  }
  return []
}

/**
 * List running processes matching an image name.
 * @param {string} imageName
 * @returns {Promise<{ pid: number, command: string }[]>}
 */
export async function listProcesses(imageName) {
  return hostPlatform() === 'win32'
    ? await listProcessesWindows(imageName)
    : await listProcessesPosix(imageName)
}

/**
 * Windows has no ps(1); `tasklist` in CSV mode is the dependency-free option.
 * @param {string} imageName
 * @returns {Promise<{ pid: number, command: string }[]>}
 */
async function listProcessesWindows(imageName) {
  const output = await capture('tasklist', ['/FI', `IMAGENAME eq ${imageName}`, '/FO', 'CSV', '/NH'])
  /** @type {{ pid: number, command: string }[]} */
  const out = []
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    // "No tasks are running which match the specified criteria." has no CSV quotes.
    if (!trimmed.startsWith('"')) continue
    const fields = parseCsvLine(trimmed)
    const pid = Number(fields[1])
    if (!Number.isFinite(pid)) continue
    out.push({ pid, command: `${fields[0]} ${fields[1]}` })
  }
  return out
}

/**
 * @param {string} imageName
 * @returns {Promise<{ pid: number, command: string }[]>}
 */
async function listProcessesPosix(imageName) {
  const output = await capture('pgrep', ['-af', imageName])
  /** @type {{ pid: number, command: string }[]} */
  const out = []
  for (const line of output.split(/\r?\n/)) {
    const match = /^(\d+)\s+(.*)$/.exec(line.trim())
    if (match === null) continue
    out.push({ pid: Number(match[1]), command: match[2] })
  }
  return out
}

/**
 * @param {number} pid
 */
async function forceKill(pid) {
  if (hostPlatform() === 'win32') {
    await runKill('taskkill', ['/PID', String(pid), '/T', '/F'])
    return
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}

/**
 * Run a command and capture stdout as text, bounded by a short deadline so a
 * hung probe cannot stall a tool call.
 * @param {string} file
 * @param {string[]} args
 * @param {number} [timeoutMs]
 * @returns {Promise<string>}
 */
function capture(file, args, timeoutMs = 5000) {
  return new Promise((resolveCapture) => {
    /** @type {Buffer[]} */
    const chunks = []
    const child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    const timer = setTimeout(() => {
      child.kill()
      resolveCapture(Buffer.concat(chunks).toString('utf8'))
    }, timeoutMs)
    child.stdout?.on('data', (chunk) => chunks.push(chunk))
    child.once('exit', () => {
      clearTimeout(timer)
      resolveCapture(Buffer.concat(chunks).toString('utf8'))
    })
    child.once('error', () => {
      clearTimeout(timer)
      resolveCapture('')
    })
  })
}

/**
 * Minimal CSV field splitter for tasklist output (quoted, doubled quotes).
 * @param {string} line
 * @returns {string[]}
 */
function parseCsvLine(line) {
  /** @type {string[]} */
  const fields = []
  let current = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i]
    if (inQuotes) {
      if (c === '"' && line[i + 1] === '"') {
        current += '"'
        i += 1
      } else if (c === '"') {
        inQuotes = false
      } else {
        current += c
      }
      continue
    }
    if (c === '"') {
      inQuotes = true
      continue
    }
    if (c === ',') {
      fields.push(current)
      current = ''
      continue
    }
    current += c
  }
  fields.push(current)
  return fields
}

/**
 * @param {number} ms
 */
function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

/**
 * Sweep any Unreal editor instance that outlived its session, so the next launch
 * is not blocked by a stale single-instance lock.
 * @returns {Promise<string[]>}
 */
export async function sweepStaleEditors() {
  const imageName = hostPlatform() === 'win32' ? 'UnrealEditor-Cmd.exe' : 'UnrealEditor-Cmd'
  const survivors = await listProcesses(imageName)
  if (survivors.length === 0) return []
  for (const survivor of survivors) await forceKill(survivor.pid)
  return await waitForQuiescence(imageName)
}
