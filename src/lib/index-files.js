/**
 * Enumerate the header files an index would read, so a cache fingerprint covers
 * exactly the inputs of that index.
 *
 * @module unreal-agentkit/lib/index-files
 */

// @ts-check

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * @param {string} projectDir
 * @returns {string[]}
 */
export function walkProjectHeaders(projectDir) {
  /** @type {string[]} */
  const out = []
  for (const root of [join(projectDir, 'Source'), join(projectDir, 'Plugins')]) {
    if (!existsSync(root)) continue
    collect(root, out, 0)
  }
  return out
}

/**
 * @param {string} dir
 * @param {string[]} out
 * @param {number} depth
 */
function collect(dir, out, depth) {
  if (depth > 14) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.name === 'Intermediate' || entry.name === 'Binaries' || entry.name === 'Saved') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      collect(full, out, depth + 1)
      continue
    }
    if (entry.name.endsWith('.h') && !entry.name.endsWith('.generated.h')) out.push(full)
  }
}
