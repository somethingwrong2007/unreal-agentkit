/**
 * Offline asset reading through `uasset_read`.
 *
 * The wasm runtime decodes DataTables only, and the editor sees every reflected property but costs a
 * session to start. `uasset_read` reads a package directly: zero runtime dependencies, pure Python,
 * a structured JSON document per package.
 *
 * ## What it reads, and the one thing it does not
 *
 * It reads the properties **serialised into the package** — the values that differ from the class
 * default. The editor also lists properties that were never overridden, so the two disagree by
 * design: a 7-property editor dump and a 4-property offline dump are both correct, and the difference
 * *is* the information (an unset property is holding its class default).
 *
 * Packages are expected to be editor-saved, not cooked: a cooked package has its graph and property
 * data stripped, and the parser says so rather than producing an empty document.
 *
 * @module unreal-agentkit/lib/uasset-offline
 */

// @ts-check

import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
/** Vendored inside the plugin: installing this plugin must not require anyone to pip install anything. */
export const VENDOR_DIR = join(HERE, '..', '..', 'vendor', 'uasset_read')

/**
 * Whether the vendored parser is present.
 *
 * It is vendored rather than installed, deliberately: a plugin that demanded `pip install` and a
 * pinned Python version would be unusable on a machine that has neither, and the parser has no
 * runtime dependencies so it costs nothing to carry.
 *
 * Licence and provenance are in `vendor/uasset_read/NOTICE.md`.
 *
 * @returns {{ available: boolean, pythonPath: string, message?: string }}
 */
export function parserAvailable() {
  const pythonPath = VENDOR_DIR
  if (!existsSync(join(pythonPath, 'uasset_read', '__init__.py'))) {
    return {
      available: false,
      pythonPath,
      message: 'the vendored parser is missing (vendor/uasset_read); reinstall the plugin bundle',
    }
  }
  return { available: true, pythonPath }
}

/**
 * Find a Python to run the vendored parser with.
 *
 * Installing this plugin must not require anyone to install Python, so the search starts with the
 * interpreter the Host already ships. Order, first hit wins:
 *
 * 1. `DSH_PYTHON` — an explicit override.
 * 2. The Host's bundled runtime: `<data>/dsh-runtimes/<runtime>/dependencies/python/…`.
 * 3. `python` / `python3` on PATH.
 *
 * The result is cached: a process launch per call would be wasted work, and the answer cannot change
 * within a session.
 *
 * @returns {{ path: string, source: 'env'|'bundled'|'path' } | { path: null, reason: string }}
 */
let pythonPromise
export function resolvePython() {
  if (pythonPromise !== undefined) return pythonPromise

  pythonPromise = (async () => {
    const fromEnv = process.env.DSH_PYTHON
    if (typeof fromEnv === 'string' && fromEnv.length > 0 && existsSync(fromEnv)) {
      return { path: fromEnv, source: 'env' }
    }

    // The Host's own runtimes live under the DSH data directory, one folder per runtime.
    const candidates = []
    for (const dataDir of [join(homedir(), '.dsh'), join(homedir(), '.config', 'dsh')]) {
      const runtimes = join(dataDir, 'dsh-runtimes')
      if (!existsSync(runtimes)) continue
      try {
        for (const entry of readdirSync(runtimes, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          candidates.push(join(runtimes, entry.name, 'dependencies', 'python', 'python.exe'))
          candidates.push(join(runtimes, entry.name, 'dependencies', 'python', 'bin', 'python3'))
          candidates.push(join(runtimes, entry.name, 'dependencies', 'python', 'python3'))
        }
      } catch {
        // An unreadable runtime directory simply contributes no candidate.
      }
    }
    for (const candidate of candidates) {
      if (existsSync(candidate)) return { path: candidate, source: 'bundled' }
    }

    for (const name of ['python', 'python3']) {
      if (await onPath(name)) return { path: name, source: 'path' }
    }

    return {
      path: null,
      reason: 'no Python found: none is bundled with the Host and none is on PATH. Set DSH_PYTHON to an '
        + 'interpreter, or use the editor-based dump, which needs no Python.',
    }
  })()

  return pythonPromise
}

/**
 * @param {string} command
 * @returns {Promise<boolean>}
 */
function onPath(command) {
  return new Promise((resolve) => {
    execFile(command, ['--version'], { timeout: 10000, windowsHide: true }, (error) => resolve(error === null))
  })
}

/**
 * Parse one package offline.
 *
 * @param {object} options
 * @param {string} options.file Absolute path to the .uasset.
 * @param {number} [options.timeoutMs]
 * @returns {Promise<
 *   { kind: 'ok', document: any } |
 *   { kind: 'unavailable', message: string } |
 *   { kind: 'failed', message: string }
 * >}
 */
export async function parsePackageOffline(options) {
  const probe = parserAvailable()
  if (!probe.available) {
    return { kind: 'unavailable', message: probe.message ?? 'the vendored parser is missing' }
  }

  const workDir = mkdtempSync(join(tmpdir(), 'ue-uasset-offline-'))
  const outFile = join(workDir, 'package.json')
  try {
    const python = await resolvePython()
    if (python.path === null) {
      return { kind: 'unavailable', message: python.reason }
    }

    const run = await runPython(
      python.path,
      ['-m', 'uasset_read', options.file, '-o', outFile],
      { PYTHONPATH: probe.pythonPath, PYTHONIOENCODING: 'utf-8' },
      options.timeoutMs ?? 60000,
    )
    if (!existsSync(outFile)) {
      if (run.missing === true) {
        return {
          kind: 'unavailable',
          message: 'no `python` on PATH. The offline reader is Python; the editor-based dump works without it.',
        }
      }
      return {
        kind: 'failed',
        message: `the parser wrote no output${run.detail.length === 0 ? '' : `: ${run.detail}`}`,
      }
    }
    /** @type {any} */
    let document
    try {
      document = JSON.parse(readFileSync(outFile, 'utf8'))
    } catch (error) {
      return { kind: 'failed', message: `the parser output is not JSON: ${error instanceof Error ? error.message : String(error)}` }
    }
    return { kind: 'ok', document }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

/**
 * The primary object of a parsed package, with its properties normalised.
 *
 * @param {any} document
 * @returns {{ className: string, objectName: string, properties: { name: string, typeName: string, value: string, raw: unknown }[] } | null}
 */
export function primaryObjectOf(document) {
  const objects = Array.isArray(document?.objects) ? document.objects : []
  if (objects.length === 0) return null

  // A package holds several objects, and `objects[0]` is not always the interesting one: a Blueprint
  // package starts with the Blueprint asset (whose properties are its own internals — ParentClass,
  // UbergraphPages), and the values a user set live on the class-default object named `Default__*`.
  // A component-heavy package can even start with a component.
  const cdo = objects.find((entry) => typeof entry?.name === 'string' && entry.name.startsWith('Default__'))
  const blueprint = objects.find((entry) => entry?.class === 'Blueprint')
  const primary = cdo ?? blueprint ?? objects[0]
  const properties = (Array.isArray(primary.properties) ? primary.properties : []).map((property) => ({
    name: String(property?.name ?? ''),
    typeName: String(property?.type ?? property?.type_name ?? ''),
    value: renderPropertyValue(property?.value),
    raw: property?.value,
  }))
  // For a Blueprint the object's own class is "Blueprint", which says nothing about what it is. The
  // parent class is the useful answer, and the parser already resolves it to a name.
  const parentClass = blueprint === undefined
    ? undefined
    : referenceName((blueprint.properties ?? []).find((property) => property?.name === 'ParentClass')?.value)

  return {
    className: parentClass ?? String(primary?.class ?? primary?.class_name ?? ''),
    assetKind: String(primary?.class ?? primary?.class_name ?? ''),
    objectName: String(primary?.name ?? ''),
    isBlueprint: blueprint !== undefined,
    properties,
  }
}

/**
 * Render one property value from the parser's document.
 *
 * The shape is `{ kind: 'value', type: 'SoftObjectProperty', value: … }` at the top, with the payload
 * varying by type. Anything unrecognised is summarised as JSON rather than dropped: a translator can
 * still read it, and an empty cell would look like "no value".
 *
 * @param {any} value
 * @param {number} [depth]
 * @returns {string}
 */
export function renderPropertyValue(value, depth = 0) {
  if (value === null || value === undefined) return 'None'
  if (depth > 6) return '…'

  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)

  if (Array.isArray(value)) {
    const items = value.map((entry) => renderPropertyValue(entry, depth + 1))
    const shown = items.slice(0, 8).join(', ')
    return `[${shown}${items.length > 8 ? `, … ${items.length - 8} more` : ''}]`
  }

  const kind = value.kind
  if (kind === 'value' || kind === 'property') {
    // An object reference the parser could not name arrives as a bare import index. Rendering it as
    // `46` reads like a number; `#46` says "a reference, unresolved", which is the truth.
    if (typeof value.value === 'number' && typeof value.type === 'string' && /Property$/.test(value.type)
      && /Object|Class|Interface/.test(value.type)) {
      return `#${value.value} (unresolved ${value.type})`
    }
    return renderPropertyValue(value.value, depth + 1)
  }

  // An object reference, as the parser resolves it: the import is already looked up, so the name is
  // available without reading the import table. Printing the raw fields object instead would bury a
  // class name inside thirty characters of JSON.
  const reference = referenceName(value)
  if (reference !== undefined) return reference
  if (kind === 'map') {
    // An empty map is a real value: a C++ map that was cleared in this package.
    const entries = Object.entries(value.value ?? {})
    if (entries.length === 0) return '{ }'
    const shown = entries.slice(0, 6)
      .map(([key, item]) => `${key} => ${renderPropertyValue(item, depth + 1)}`)
      .join(', ')
    return `{ ${shown}${entries.length > 6 ? `, … ${entries.length - 6} more` : ''} }`
  }
  if (typeof value.asset_path === 'string') return value.asset_path
  if (typeof value.object_path === 'string') return value.object_path
  if (typeof value.text === 'string') return value.text
  if (typeof value.name === 'string') return value.name

  // A struct or an opaque payload: show its name and a bounded JSON body.
  const label = typeof value.type === 'string' ? `${value.type} ` : ''
  try {
    return `${label}${JSON.stringify(value).slice(0, 200)}`
  } catch {
    return `${label}(unreadable)`
  }
}

/**
 * @param {string[]} args
 * @param {Record<string, string>} env
 * @param {number} timeoutMs
 * @returns {Promise<{ code: number, detail: string, missing?: boolean }>}
 */
export function runPython(executable, args, env, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      executable,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, ...env } },
      (error, stdout, stderr) => {
        const detail = `${String(stdout ?? '')}\n${String(stderr ?? '')}`
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
          .slice(-3)
          .join(' | ')
        if (error !== null) {
          resolve({ code: typeof error.code === 'number' ? error.code : -1, detail })
          return
        }
        resolve({ code: 0, detail })
      },
    )
  })
}

/**
 * Whether a package looks cooked, from the parser's own diagnostics.
 *
 * A cooked package has its editor data stripped; the parser reports that explicitly, and saying
 * "cooked" is more useful than "no properties".
 *
 * @param {any} document
 * @returns {string|null}
 */
export function cookedWarning(document) {
  const diagnostics = Array.isArray(document?.diagnostics) ? document.diagnostics : []
  for (const entry of diagnostics) {
    const text = `${entry?.code ?? ''} ${entry?.message ?? ''}`
    if (/cook/i.test(text)) return text.trim().slice(0, 200)
  }
  return null
}

/**
 * Write a document to a file, for callers that want the raw package JSON.
 * @param {string} path
 * @param {any} document
 */
export function writeDocument(path, document) {
  writeFileSync(path, JSON.stringify(document, null, 2), 'utf8')
}

/**
 * The resolved name inside an object-reference value.
 *
 * The parser emits `{ kind: 'struct', fields: { object_name, class_name, outer_name, import_index } }`
 * for a reference, with `object_name` already resolved through the import map.
 *
 * @param {any} value
 * @returns {string|undefined}
 */
function referenceName(value) {
  const fields = value?.fields ?? value?.value?.fields
  if (fields === undefined || fields === null || typeof fields !== 'object') return undefined
  const name = fields.object_name
  if (typeof name !== 'string' || name.length === 0 || name === 'None') return undefined
  const className = typeof fields.class_name === 'string' ? fields.class_name : ''
  // `Pawn_ParentDrone_C`, and the class only when it adds something the name does not.
  return className.length > 0 && !name.endsWith(`_${className}`) && className !== 'Class'
    ? `${name} (${className})`
    : name
}
