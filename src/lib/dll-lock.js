/**
 * DLL lock and Live Coding contention handling.
 *
 * On Windows an editor that is still running, or Live Coding holding the patchable
 * DLLs, makes the linker fail with LNK1104 on a `.dll`/`.pdb`, or with the message
 * "being used by another process". That is not a source error: retrying after the
 * holder releases usually succeeds, so the build is retried with backoff and the
 * real cause is reported instead of a bare link error.
 *
 * Live Coding is disabled by default because it keeps the editor's copy of the
 * module DLLs open and patches them, which is exactly what blocks a headless build.
 *
 * @module unreal-agentkit/lib/dll-lock
 */

// @ts-check

/**
 * Signatures of output-file contention rather than a compile or link problem.
 * Each pattern is anchored on words the toolchain actually prints.
 */
const LOCK_SIGNATURES = [
  /LNK1104[:\s].*(cannot open|unable to open)/i,
  /cannot open file.*\.(?:dll|pdb|lib|exp)/i,
  /(?:dll|pdb|lib|exp).*being used by another process/i,
  /The process cannot access the file because it is being used by another process/i,
  /error LNK1104/i,
]

/**
 * Live Coding specific contention wording.
 */
const LIVE_CODING_SIGNATURE = /live\s*coding|LiveCodingConsole/i

/**
 * Whether build output shows output-file contention.
 * @param {string} text
 * @returns {boolean}
 */
export function looksLikeDllLock(text) {
  return LOCK_SIGNATURES.some((re) => re.test(text))
}

/**
 * Whether build output names Live Coding as the holder.
 * @param {string} text
 * @returns {boolean}
 */
export function mentionsLiveCoding(text) {
  return LIVE_CODING_SIGNATURE.test(text)
}

/**
 * Extract the concrete file named in a lock failure, so the agent can see what is
 * held and by which path.
 * @param {string} text
 * @returns {string|undefined}
 */
export function lockedFileFrom(text) {
  const match = /(?:cannot open file|unable to open|file)\s*['"]?([^\s'"]+\.(?:dll|pdb|lib|exp))['"]?/i.exec(text)
  return match?.[1]
}

/**
 * Human-readable cause and next action for a DLL lock.
 * @param {object} input
 * @param {string|undefined} input.file
 * @param {boolean} input.liveCoding
 * @returns {{ reason: string, hint: string }}
 */
export function describeLock(input) {
  const file = input.file === undefined ? 'an output binary' : input.file
  if (input.liveCoding) {
    return {
      reason: `DLL lock (Live Coding): ${file} is held by a running editor's Live Coding session`,
      hint: 'Stop Live Coding in the editor (Ctrl+Alt+F11) or close the editor, then retry. This plugin already passes -NoLiveCoding for future builds.',
    }
  }
  return {
    reason: `DLL lock: ${file} is held by a running process`,
    hint: 'Close the Unreal editor or any process holding the module DLLs, then retry.',
  }
}

/**
 * Delay schedule for lock retries. Editor shutdown releases DLLs within a few
 * seconds; a long backoff would waste the caller's deadline.
 * @param {number} attempt 1-based attempt index.
 * @returns {number} milliseconds to wait.
 */
export function retryDelayMs(attempt) {
  return Math.min(1000 * 2 ** (attempt - 1), 8000)
}

/**
 * Whether retrying can plausibly help. A lock caused by the caller's own live
 * editor or an unrelated process may need many retries, so the bound is small and
 * the caller reports the cause rather than spinning.
 * @param {number} attempt
 * @param {number} maxAttempts
 * @returns {boolean}
 */
export function shouldRetry(attempt, maxAttempts) {
  return attempt < maxAttempts
}
