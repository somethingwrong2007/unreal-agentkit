/**
 * Headless `.uasset` blueprint parsing.
 *
 * The whole point of this path is that it never starts an editor: the package
 * bytes go into a WASM module and a projection comes out. That makes a blueprint
 * export a sub-second, side-effect-free operation instead of a minute-long
 * editor launch, which is what makes an agent loop over many assets practical.
 *
 * The dependency is loaded lazily. A plugin whose parser fails to load should
 * still register its tools and report the failure clearly, rather than take the
 * whole plugin fiber down at import time.
 *
 * @module unreal-agentkit/src/bp/wasm-parser
 */

// @ts-check

import { readFileSync, statSync } from 'node:fs'

/** Largest package this tool will read, in bytes. A Content asset above this is abnormal. */
const MAX_INPUT_BYTES = 256 * 1024 * 1024

/** Largest serialized projection we accept back from the module. */
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024

/**
 * @typedef {object} ParseOutcome
 * @property {'ok'|'partial'} status
 * @property {import('./types.js').BlueprintProjection|null} projection
 * @property {string} failure `''` on success, otherwise one of
 *   `module_unavailable` | `not_found` | `too_large` | `unsupported_version` |
 *   `parse_error` | `internal`.
 * @property {string} message Model-readable explanation.
 */

/** @type {((options: { maxInputBytes: number, maxOutputBytes: number }) => any)|null} */
let cachedCreateNodeRuntime = null
/** @type {any|null} */
let cachedRuntime = null
/** @type {string|null} */
let loadFailure = null

/**
 * Load and memoize the WASM runtime.
 *
 * One runtime parses many packages in sequence; reusing it avoids paying the
 * module instantiation cost per asset, which matters when an agent exports forty
 * blueprints in a row.
 *
 * @returns {Promise<{ runtime: any|null, failure: string }>}
 */
async function getRuntime() {
  if (cachedRuntime !== null) return { runtime: cachedRuntime, failure: '' }
  if (loadFailure !== null) return { runtime: null, failure: loadFailure }

  try {
    // Kept dynamic so the plugin still loads where the optional peer is absent.
    const module = await import('@ue-shed/uasset-inspection-wasm')
    const create = module.createNodeRuntime ?? module.default?.createNodeRuntime
    if (typeof create !== 'function') {
      loadFailure = 'the @ue-shed/uasset-inspection-wasm module exposes no createNodeRuntime export'
      return { runtime: null, failure: loadFailure }
    }
    cachedCreateNodeRuntime = create
    cachedRuntime = create({ maxInputBytes: MAX_INPUT_BYTES, maxOutputBytes: MAX_OUTPUT_BYTES })
    return { runtime: cachedRuntime, failure: '' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    loadFailure = `cannot load @ue-shed/uasset-inspection-wasm: ${message}`
    return { runtime: null, failure: loadFailure }
  }
}

/**
 * Whether the parser depends on data the caller does not have to provide.
 * @returns {boolean}
 */
export function isParserAvailable() {
  return cachedRuntime !== null
}

/**
 * Parse one `.uasset` into its blueprint projection.
 *
 * @param {string} uassetPath Absolute path to the package.
 * @returns {Promise<ParseOutcome>}
 */
export async function parseBlueprintFile(uassetPath) {
  const { runtime, failure } = await getRuntime()
  if (runtime === null) {
    return {
      status: 'partial',
      projection: null,
      failure: 'module_unavailable',
      message: failure,
    }
  }

  let bytes
  try {
    const stat = statSync(uassetPath)
    if (!stat.isFile()) {
      return { status: 'partial', projection: null, failure: 'not_found', message: `${uassetPath} is not a file` }
    }
    if (stat.size > MAX_INPUT_BYTES) {
      return {
        status: 'partial',
        projection: null,
        failure: 'too_large',
        message: `${uassetPath} is ${(stat.size / 1048576).toFixed(1)} MiB, above the ${MAX_INPUT_BYTES / 1048576} MiB parse ceiling`,
      }
    }
    bytes = new Uint8Array(readFileSync(uassetPath))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { status: 'partial', projection: null, failure: 'not_found', message: `cannot read ${uassetPath}: ${message}` }
  }

  try {
    const result = runtime.extractBlueprints(uassetPath, bytes)
    if (result === null || typeof result !== 'object') {
      return {
        status: 'partial',
        projection: null,
        failure: 'internal',
        message: 'the parser returned no result',
      }
    }
    if (result.status === 'error') {
      const kind = typeof result.kind === 'string' ? result.kind : 'internal'
      const message = typeof result.message === 'string' ? result.message : 'the parser rejected this package'
      // `unsupported_version` is the one failure a caller can act on: resave the
      // asset with the current engine and parse again.
      return {
        status: 'partial',
        projection: null,
        failure: kind === 'unsupported_version' ? 'unsupported_version' : 'parse_error',
        message,
      }
    }
    return {
      status: result.status === 'partial' ? 'partial' : 'ok',
      projection: /** @type {import('./types.js').BlueprintProjection} */ (result),
      failure: '',
      message: '',
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { status: 'partial', projection: null, failure: 'parse_error', message }
  }
}

/**
 * Count the nodes a projection actually carries, so the caller can decide
 * whether the export is substantive.
 * @param {import('./types.js').BlueprintProjection|null} projection
 * @returns {number}
 */
export function countProjectionNodes(projection) {
  if (projection === null) return 0
  let total = 0
  for (const record of projection.blueprints ?? []) {
    for (const graph of record.graphs ?? []) {
      total += (graph.nodes ?? []).length
    }
  }
  return total
}

/**
 * Release the memoized runtime. Called on plugin teardown; safe to call twice.
 */
export function disposeParser() {
  if (cachedRuntime !== null && typeof cachedRuntime.free === 'function') {
    try {
      cachedRuntime.free()
    } catch {
      // A failed teardown must not mask the caller's own work.
    }
  }
  cachedRuntime = null
  cachedCreateNodeRuntime = null
  loadFailure = null
}
