/**
 * `ue_data_export` — read a data asset's contents, not its graphs.
 *
 * A DataTable has no event graph, so `ue_blueprint_export` can only report that there is nothing to
 * export. Its content is rows of typed fields, which the inspection runtime exposes as an authoring
 * table. This tool reads that.
 *
 * When the asset is not a table, the answer names the class it actually is — `Material`,
 * `UserDefinedEnum`, `StaticMesh` — because that is the fact the caller needs to pick the right tool,
 * and "not a blueprint" does not say it.
 *
 * @module unreal-agentkit/src/tools/data-export
 */

// @ts-check

import { defineTool } from '../lib/tool-kit.js'
import { inspectUproject } from '../lib/engine.js'
import { parseAssetReference, resolveAssetFile } from '../bp/asset-path.js'
import { normalizeAuthoringTable, renderTableMarkdown, describeInspectedAsset, sanitizeForWire, cleanFieldNames } from '../lib/data-export.js'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { parsePackageOffline, primaryObjectOf, cookedWarning } from '../lib/uasset-offline.js'
import { parseBlueprintFile } from '../bp/wasm-parser.js'
import { normalizeBlueprint } from '../bp/normalize.js'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
// The editor's Python API is the only generic property reader available: the wasm runtime decodes
// DataTable rows, but a DataAsset that stores its data in the package is opaque to it.
const SCRIPT = readFileSync(join(HERE, 'data-export.py'), 'utf8')

const DESCRIPTION = 'Read a data asset WITHOUT launching the editor: a DataTable\'s rows, any asset\'s stored '
  + 'properties, and the class a package actually is. Sub-second, runs on the Host\'s bundled Python. '
  + 'The editor-based reader is a separate tool, ue_data_export_editor.'

/**
 * @param {any} ctx
 * @param {{ runEditorSession: (args: any) => Promise<any>, defaultTimeoutSeconds?: number }} deps
 */
export function registerDataExportTool(ctx, deps) {
  ctx.tools.register(defineTool({
    name: 'ue_data_export',
    description: DESCRIPTION,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['export', 'inspect', 'dump'],
        description: 'export: read a DataTable as rows and fields (headless). inspect: report what kind of asset '
          + 'this is, headless. dump: read any asset\'s reflected properties through a headless editor — the '
          + 'only path that sees a DataAsset\'s stored values.',
      },
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file the asset belongs to.',
      },
      assetPath: {
        type: 'string',
        required: true,
        description: 'Asset reference, for example /Game/Data/DT_Weapons. Also accepts the editor\'s Copy Reference form.',
      },
      format: {
        type: 'string',
        enum: ['n2c_json', 'markdown'],
        description: 'Output format. Defaults to n2c_json.',
      },
      maxRows: {
        type: 'number',
        description: 'For markdown: how many rows to render. Defaults to 200.',
      },
      timeoutSeconds: {
        type: 'number',
        description: 'For dump: the editor session deadline. Defaults to 600.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          format: { type: 'string' },
          source: { type: 'string' },
          reason: { type: 'string' },
          error: { type: 'string' },
          hint: { type: 'string' },
          assetClass: { type: 'array', items: { type: 'string' } },
          rowStruct: { type: 'string' },
          enumEntries: { type: 'integer' },
          table: {
            type: 'object',
            additionalProperties: true,
            description: 'The normalized table: kind, rowStruct, parentTables, rows with typed fields.',
          },
          data: { type: 'string' },
          rowCount: { type: 'integer' },
          fieldCount: { type: 'integer' },
          tokenEstimate: { type: 'integer' },
          completeness: { type: 'string' },
          className: { type: 'string' },
          assetKind: { type: 'string', description: 'The object class in the package: Blueprint, AircraftPartRegistry, Material.' },
          isBlueprint: { type: 'boolean', description: 'True when the package holds a Blueprint; className is then its parent class.' },
          classPath: { type: 'string' },
          rowNames: { type: 'array', items: { type: 'string' } },
          properties: {
            type: 'array',
            items: { type: 'object', additionalProperties: true },
          },
          logPath: { type: 'string' },
          note: { type: 'string' },
          diagnostics: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                code: { type: 'string', required: true },
                message: { type: 'string', required: true },
                path: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderDataExport(value) }],
    },
    async execute(args) {
      try {
        const project = inspectUproject(args.uprojectPath)
        const format = args.format === 'markdown' ? 'markdown' : 'n2c_json'

        /** @type {import('../bp/asset-path.js').AssetReference} */
        let reference
        try {
          reference = parseAssetReference(args.assetPath)
        } catch (error) {
          return failure(args.action, format, 'asset-path-invalid', error instanceof Error ? error.message : String(error))
        }

        const resolved = resolveAssetFile({ uprojectPath: project.absolute, reference })
        if (resolved.uassetPath === null || resolved.uassetPath === undefined) {
          return failure(args.action, format, 'asset-not-found',
            `no .uasset exists for package ${reference.packagePath} under ${project.projectDir}\\Content. `
            + 'Confirm the asset path (Content Browser: right-click > Copy Reference).')
        }

        if (args.action === 'dump') {
          // Every path goes through the sanitiser: a parser result can hold an unset float or an
          // undecodable field, and one such value rejects the entire result at the registry.
          // Field names carry a generated GUID that changes on every Blueprint recompile, so they are
          // cleaned before the result leaves the tool: an external consumer must not index by a name
          // that a recompile will invalidate.
          return sanitizeForWire(cleanFieldNames(await dumpOffline(args, resolved.uassetPath)))
        }

        if (args.action === 'inspect') {
          const described = await inspectAsset(resolved.uassetPath)
          const classes = described.classes.length === 0 ? ['(class not reported)'] : described.classes
          return {
            success: true,
            action: 'inspect',
            format,
            source: 'uasset',
            assetClass: classes,
            ...(described.rowStruct === null ? {} : { rowStruct: described.rowStruct }),
            enumEntries: described.enumEntries,
            diagnostics: [],
          }
        }

        // export
        const outcome = await extractTable(resolved.uassetPath)
        if (outcome.kind === 'not-a-table') {
          const named = outcome.classes.length === 0
            ? outcome.message
            : `${outcome.message}; the package's primary asset is ${outcome.classes[0]}`
          return failure(args.action, format, 'not-a-data-table', named, {
            assetClass: outcome.classes,
            ...(outcome.rowStruct === null ? {} : { rowStruct: outcome.rowStruct }),
            ...(outcome.enumEntries > 0 ? { enumEntries: outcome.enumEntries } : {}),
          })
        }
        if (outcome.kind === 'failed') {
          return failure(args.action, format, 'parse-failed', outcome.message)
        }

        const table = normalizeAuthoringTable(outcome.snapshot)
        const data = format === 'markdown'
          ? renderTableMarkdown(table, { maxRows: args.maxRows })
          : JSON.stringify(table, null, 2)
        const fieldCount = table.rows.reduce((sum, row) => sum + row.fields.length, 0)

        return {
          success: true,
          action: 'export',
          format,
          source: 'uasset',
          ...(table.rowStruct.length === 0 ? {} : { rowStruct: table.rowStruct }),
          table,
          data,
          rowCount: table.rows.length,
          fieldCount,
          tokenEstimate: Math.ceil(data.length / 4),
          completeness: table.completeness,
          diagnostics: table.diagnostics,
        }
      } catch (error) {
        return failure(args.action, args.format === 'markdown' ? 'markdown' : 'n2c_json', 'export-failed',
          error instanceof Error ? error.message : String(error))
      }
    },
  }))
}

/**
 * Report what kind of asset a package is.
 *
 * `inspect` returns `kind: 'UObject'` for almost everything, so the class path is the discriminator:
 * `/Script/Engine.Material`, `/Script/Engine.DataTable`, `/Script/Engine.UserDefinedEnum`.
 *
 * @param {string} file
 * @returns {Promise<{ classes: string[], rowStruct: string|null, enumEntries: number }>}
 */
async function inspectAsset(file) {
  const runtime = await getRuntime()
  if (runtime.kind === 'unavailable') return { classes: [], rowStruct: null, enumEntries: 0 }
  try {
    const bytes = new Uint8Array(readFileSync(file))
    return describeInspectedAsset(runtime.rt.inspect(file, bytes))
  } catch {
    return { classes: [], rowStruct: null, enumEntries: 0 }
  }
}

/**
 * Run the authoring-table extraction through the shared wasm runtime.
 *
 * @param {string} file
 * @returns {Promise<
 *   { kind: 'ok', snapshot: any } |
 *   { kind: 'not-a-table', message: string, classes: string[], rowStruct: string|null, enumEntries: number } |
 *   { kind: 'failed', message: string }
 * >}
 */
async function extractTable(file) {
  const runtime = await getRuntime()
  if (runtime.kind === 'unavailable') return { kind: 'failed', message: runtime.message }

  const bytes = readFileSync(file)
  /** @type {any} */
  let result
  try {
    result = runtime.rt.extractAuthoringTable(file, new Uint8Array(bytes))
  } catch (error) {
    return { kind: 'failed', message: error instanceof Error ? error.message : String(error) }
  }

  if (result !== null && typeof result === 'object' && result.snapshot !== undefined) {
    return { kind: 'ok', snapshot: result.snapshot }
  }

  // Not a table. Ask the inspector what it actually is, so the refusal names the class.
  const message = typeof result?.message === 'string' ? result.message : 'the package is not an authoring table'
  let described = { classes: /** @type {string[]} */ ([]), rowStruct: null, enumEntries: 0 }
  try {
    described = describeInspectedAsset(runtime.rt.inspect(file, new Uint8Array(bytes)))
  } catch {
    // A second failure does not change the answer; it only loses the class hint.
  }
  return { kind: 'not-a-table', message, classes: described.classes, rowStruct: described.rowStruct, enumEntries: described.enumEntries }
}

/** One shared runtime: the wasm module is expensive to instantiate. */
let runtimePromise

/**
 * @returns {Promise<{ kind: 'ok', rt: any } | { kind: 'unavailable', message: string }>}
 */
async function getRuntime() {
  if (runtimePromise === undefined) {
    runtimePromise = (async () => {
      try {
        const module = await import('@ue-shed/uasset-inspection-wasm')
        const create = module.createNodeRuntime ?? module.default?.createNodeRuntime
        if (typeof create !== 'function') {
          return { kind: 'unavailable', message: 'the inspection module exposes no createNodeRuntime export' }
        }
        const rt = await create()
        if (typeof rt?.extractAuthoringTable !== 'function') {
          return { kind: 'unavailable', message: 'this inspection runtime has no extractAuthoringTable' }
        }
        return { kind: 'ok', rt }
      } catch (error) {
        return { kind: 'unavailable', message: error instanceof Error ? error.message : String(error) }
      }
    })()
  }
  return runtimePromise
}

/**
 * @param {string} action
 * @param {string} format
 * @param {string} reason
 * @param {string} message
 * @param {object} [extra]
 * @returns {any}
 */
function failure(action, format, reason, message, extra = {}) {
  const hints = {
    'asset-not-found': 'Confirm the reference with Content Browser > right-click > Copy Reference.',
    'not-a-data-table': 'Only DataTables are readable as rows. A project DataAsset keeps its shape in its '
      + 'C++ class: read that with ue_symbols <ClassName> (the class name is reported above). A Blueprint\'s '
      + 'graphs are exported with ue_blueprint_export; C++ is read with ue_navigate.',
    'parse-failed': 'The package could not be read by the headless parser. ue_blueprint_export uses the same '
      + 'runtime, so its ladder notes apply.',
    'asset-path-invalid': 'Pass a package path such as /Game/Data/DT_Weapons.',
    'export-failed': 'Re-run with action:inspect to see what kind of asset this is.',
  }
  return {
    success: false,
    action,
    format,
    source: 'uasset',
    reason,
    error: message,
    ...(hints[reason] === undefined ? {} : { hint: hints[reason] }),
    diagnostics: [],
    ...extra,
  }
}

/**
 * `ue_data_export_editor` — the same question, answered by loading the asset in a headless editor.
 *
 * It costs a session to start, and it is worth it in one case the offline reader cannot cover: the
 * editor lists every reflected property, including the ones that were never overridden and therefore
 * are not in the package at all.
 *
 * @param {any} ctx
 * @param {{ runEditorSession: (args: any) => Promise<any>, defaultTimeoutSeconds?: number }} deps
 */
export function registerDataExportEditorTool(ctx, deps) {
  ctx.tools.register(defineTool({
    name: 'ue_data_export_editor',
    description: 'Read any asset\'s reflected properties by loading it in a headless editor. Slower than '
      + 'ue_data_export (which needs no editor) and the only path that also lists properties left at their '
      + 'class default. Use it when the offline reader cannot read the package, or when you need the '
      + 'unset properties too.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['dump'],
        description: 'dump: every reflected property of the asset, as the editor sees it.',
      },
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file the asset belongs to.',
      },
      assetPath: {
        type: 'string',
        required: true,
        description: 'Asset reference, for example /Game/Data/DA_Parts.',
      },
      timeoutSeconds: {
        type: 'number',
        description: 'Editor session deadline. Defaults to 600.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          format: { type: 'string' },
          source: { type: 'string' },
          reason: { type: 'string' },
          error: { type: 'string' },
          hint: { type: 'string' },
          className: { type: 'string' },
          assetKind: { type: 'string', description: 'The object class in the package: Blueprint, AircraftPartRegistry, Material.' },
          isBlueprint: { type: 'boolean', description: 'True when the package holds a Blueprint; className is then its parent class.' },
          classPath: { type: 'string' },
          rowStruct: { type: 'string' },
          rowNames: { type: 'array', items: { type: 'string' } },
          properties: { type: 'array', items: { type: 'object', additionalProperties: true } },
          data: { type: 'string' },
          fieldCount: { type: 'integer' },
          diagnostics: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                code: { type: 'string', required: true },
                message: { type: 'string', required: true },
                path: { type: 'string' },
              },
            },
          },
          logPath: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderDataExport(value) }],
    },
    async execute(args) {
      try {
        const project = inspectUproject(args.uprojectPath)

        // Resolve first: a wrong path must fail in a millisecond, not after a minute of editor
        // startup that was never going to find the asset.
        /** @type {import('../bp/asset-path.js').AssetReference} */
        let reference
        try {
          reference = parseAssetReference(args.assetPath)
        } catch (error) {
          return {
            success: false, action: 'dump', format: 'n2c_json', source: 'editor',
            reason: 'asset-path-invalid',
            error: error instanceof Error ? error.message : String(error),
            hint: 'Pass a package path such as /Game/Data/DA_Parts.',
            diagnostics: [],
          }
        }
        const resolved = resolveAssetFile({ uprojectPath: project.absolute, reference })
        if (resolved.uassetPath === null || resolved.uassetPath === undefined) {
          return {
            success: false, action: 'dump', format: 'n2c_json', source: 'editor',
            reason: 'asset-not-found',
            error: `no .uasset exists for package ${reference.packagePath} under ${project.projectDir}\\Content.`,
            hint: 'Confirm the reference with Content Browser > right-click > Copy Reference.',
            diagnostics: [],
          }
        }

        // A Blueprint-class asset stores its fields as Blueprint variables, which the editor's
        // dir()-based walk cannot see. Their names live in the class package, so read them first and
        // let the editor resolve each by reflection.
        const names = await blueprintsVariableNames(resolved.uassetPath)
        return sanitizeForWire(cleanFieldNames(await dumpThroughEditor(args, project, deps, names)))
      } catch (error) {
        return {
          success: false,
          action: 'dump',
          format: 'n2c_json',
          source: 'editor',
          reason: 'export-failed',
          error: error instanceof Error ? error.message : String(error),
          hint: 'Run ue_editor_session with this uprojectPath to see why the editor cannot start.',
          diagnostics: [],
        }
      }
    },
  }))
}

/**
 * @param {any} value
 * @returns {string}
 */
function renderDataExport(value) {
  if (value.success !== true) {
    const lines = [`ue_data_export ${value.action} failed · ${value.reason ?? 'unknown'}: ${String(value.error ?? '').slice(0, 300)}`]
    if ((value.assetClass ?? []).length > 0) lines.push(`  asset class: ${value.assetClass.join(', ')}`)
    if (value.rowStruct !== undefined) lines.push(`  row struct: ${value.rowStruct}`)
    if (value.enumEntries !== undefined && value.enumEntries > 0) lines.push(`  enum entries: ${value.enumEntries}`)
    if (value.hint !== undefined) lines.push(`  hint: ${value.hint}`)
    return lines.join('\n')
  }

  if (value.action === 'dump') {
    const lines = [
      `${value.className ?? value.classPath ?? 'asset'}`
        + `${value.isBlueprint === true ? ' (Blueprint)' : ''}`
        + ` · ${(value.properties ?? []).length} propert(y/ies)`
        + `${(value.rowNames ?? []).length === 0 ? '' : ` · ${value.rowNames.length} row name(s)`}`,
    ]
    if (value.rowStruct !== undefined) lines.push(`  row struct: ${value.rowStruct}`)
    for (const property of (value.properties ?? []).slice(0, 40)) {
      const described = property.value ?? {}
      const shown = described.kind === 'none' ? 'None' : JSON.stringify(described).slice(0, 160)
      lines.push(`  ${property.name} = ${shown}`)
    }
    if ((value.properties ?? []).length > 40) lines.push(`  … ${value.properties.length - 40} more`)
    return lines.join('\n')
  }

  if (value.action === 'inspect') {
    return [
      `asset class: ${(value.assetClass ?? []).join(', ')}`,
      ...(value.rowStruct === undefined ? [] : [`row struct: ${value.rowStruct}`]),
      ...(value.enumEntries === undefined || value.enumEntries === 0 ? [] : [`enum entries: ${value.enumEntries}`]),
    ].join('\n')
  }

  const header = `DataTable ${value.rowStruct ?? ''} · ${value.rowCount} row(s) · ${value.fieldCount} field(s)`
    + `${value.completeness === 'partial' ? ' · partial' : ''} · ${value.format}`
  if (value.format === 'markdown') return `${header}\n\n${value.data}`
  return `${header}\n\n${String(value.data).slice(0, 4000)}${String(value.data).length > 4000 ? '\n… (truncated; n2c_json carries the full table)' : ''}`
}

/**
 * Read an asset's stored properties, offline.
 *
 * Never launches an editor. When the offline reader cannot produce a document, the answer names the
 * editor tool rather than silently starting one: a call that takes 150 ms must not sometimes take a
 * minute because of a hidden fallback.
 *
 * @param {any} args
 * @param {string} file
 * @returns {Promise<any>}
 */
async function dumpOffline(args, file) {
  const offline = await parsePackageOffline({ file })

  if (offline.kind !== 'ok') {
    return {
      success: false,
      action: 'dump',
      format: 'n2c_json',
      source: 'uasset',
      reason: offline.kind === 'unavailable' ? 'offline-unavailable' : 'parse-failed',
      error: offline.message,
      hint: 'ue_data_export_editor reads the same asset through a headless editor (slower, and it also '
        + 'lists properties that were never overridden).',
      diagnostics: [],
    }
  }

  const primary = primaryObjectOf(offline.document)
  if (primary === null) {
    return {
      success: false,
      action: 'dump',
      format: 'n2c_json',
      source: 'uasset',
      reason: 'no-primary-object',
      error: 'the package contains no readable object; it may be cooked, or not an asset package',
      hint: 'ue_data_export_editor can load it in an editor to inspect what is there.',
      diagnostics: [],
    }
  }

  const cooked = cookedWarning(offline.document)
  // Cleaned before `data` is built: the string is what an external consumer saves to disk, so it must
  // not carry a name that a Blueprint recompile will invalidate.
  const properties = cleanFieldNames(primary.properties)
  return {
    success: true,
    action: 'dump',
    format: 'n2c_json',
    source: 'uasset',
    className: primary.className,
    assetKind: primary.assetKind,
    isBlueprint: primary.isBlueprint,
    properties,
    data: JSON.stringify({
      className: primary.className,
      assetKind: primary.assetKind,
      isBlueprint: primary.isBlueprint,
      properties,
    }, null, 2),
    fieldCount: primary.properties.length,
    diagnostics: cooked === null ? [] : [{ code: 'cooked', message: cooked, path: '' }],
    ...(cooked === null
      ? {}
      : {
        hint: 'This package looks cooked: its editor data is stripped, so only what survived is listed. '
          + 'Read the source project, not the packaged build.',
      }),
  }
}

/**
 * Read an asset's reflected properties through a headless editor.
 *
 * This is the only path that sees a DataAsset's stored values: they live in the package, not in the
 * C++ class, so neither the wasm runtime nor `ue_symbols` can produce them.
 *
 * @param {any} args
 * @param {any} project
 * @param {{ runEditorSession: (args: any) => Promise<any>, defaultTimeoutSeconds?: number }} deps
 * @returns {Promise<any>}
 */
async function dumpThroughEditor(args, project, deps, names = []) {
  const timeoutSeconds = args.timeoutSeconds ?? deps.defaultTimeoutSeconds ?? 600
  const workDir = mkdtempSync(join(tmpdir(), 'ue-data-export-'))
  try {
    const scriptPath = join(workDir, 'data_export.py')
    const requestPath = join(workDir, 'request.json')
    const resultPath = join(workDir, 'result.json')
    writeFileSync(scriptPath, SCRIPT, 'utf8')
    writeFileSync(requestPath, JSON.stringify({
      action: 'dump',
      assetPath: args.assetPath ?? '',
      resultPath,
      names,
    }), 'utf8')

    const session = await deps.runEditorSession({
      uprojectPath: project.absolute,
      pythonScript: scriptPath,
      timeoutSeconds,
      // sys.argv does not carry extra tokens through -ExecutePythonScript, so the request travels in
      // the environment, the same way the other editor-side tools do it.
      env: { UE_CODE_PIPELINE_REQUEST: requestPath },
    })

    if (!existsSync(resultPath)) {
      const detail = String(session.stderrTail ?? '').trim().split('\n').filter(Boolean).slice(-3).join(' | ')
      return {
        success: false,
        action: 'dump',
        format: 'n2c_json',
        source: 'editor',
        reason: session.busy !== undefined ? 'engine-busy' : 'editor-failed',
        error: `the editor session ended without writing its result file${detail.length === 0 ? '' : `: ${detail.slice(0, 400)}`}`,
        hint: 'Run ue_editor_session with this uprojectPath to see why the editor cannot start.',
        diagnostics: [],
        ...(session.logPath === undefined ? {} : { logPath: session.logPath }),
      }
    }

    /** @type {any} */
    let result
    try {
      result = JSON.parse(readFileSync(resultPath, 'utf8'))
    } catch (error) {
      return {
        success: false, action: 'dump', format: 'n2c_json', source: 'editor',
        reason: 'dump-unreadable',
        error: `the result file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        diagnostics: [],
      }
    }

    const properties = cleanFieldNames(Array.isArray(result.properties) ? result.properties : [])
    const warnings = Array.isArray(result.warnings) ? result.warnings : []
    const failed = Array.isArray(result.errors) && result.errors.length > 0 && properties.length === 0
    return {
      success: !failed,
      action: 'dump',
      format: 'n2c_json',
      source: 'editor',
      ...(typeof result.className === 'string' ? { className: result.className } : {}),
      ...(typeof result.classPath === 'string' ? { classPath: result.classPath } : {}),
      ...(typeof result.rowStruct === 'string' ? { rowStruct: result.rowStruct } : {}),
      ...(Array.isArray(result.rowNames) ? { rowNames: result.rowNames } : {}),
      properties,
      data: JSON.stringify({ className: result.className ?? null, properties }, null, 2),
      fieldCount: properties.length,
      diagnostics: (result.errors ?? []).map((message) => ({ code: 'python', message: String(message), path: '' })),
      ...(failed ? { reason: 'editor-failed', error: String(result.errors[0]).slice(0, 300) } : {}),
      // A zero-property success on a Blueprint-class asset is not "no data": it is a property walk
      // that cannot see Blueprint variables. Pass the reason through instead of an empty result.
      ...(properties.length === 0 && warnings.length > 0
        ? { hint: String(warnings[warnings.length - 1]).slice(0, 400) }
        : {}),
      ...(session.logPath === undefined ? {} : { logPath: session.logPath }),
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

/**
 * The Blueprint variable names of an asset whose class came from a Blueprint.
 *
 * A DataAsset built from a Blueprint keeps its fields as Blueprint variables, and UE's Python wrapper
 * exposes only C++-reflected properties as attributes — so the editor's `dir()` walk finds none of
 * them while `get_editor_property(name)` reads them fine. The names therefore have to come from
 * somewhere else, and the class package already has them: this reads that package offline.
 *
 * The class package is looked for beside the asset first (`PDA_X.uasset` next to `DA_X.uasset`), which
 * is where Unreal's own conventions put it, and only then by a bounded search of `Content`.
 *
 * @param {string} uassetPath
 * @returns {Promise<string[]>}
 */
async function blueprintsVariableNames(uassetPath) {
  try {
    const parsed = await parsePackageOffline({ file: uassetPath })
    if (parsed.kind !== 'ok') return []
    const primary = primaryObjectOf(parsed.document)
    if (primary === null || !primary.className.endsWith('_C')) return []

    const classPath = await findClassPackage(uassetPath, primary.className.slice(0, -2))
    if (classPath === null) return []

    const record = await parseBlueprintFile(classPath)
    const first = record.projection?.blueprints?.[0]
    if (first === undefined) return []
    const { document } = normalizeBlueprint({
      record: first,
      assetPath: classPath,
      includeInherited: true,
      source: 'uasset',
    })
    return (document.variables ?? []).map((variable) => String(variable.name ?? '')).filter((name) => name.length > 0)
  } catch {
    // Names are an optimisation for reading values; failing to find them must not fail the dump.
    return []
  }
}

/**
 * @param {string} uassetPath
 * @param {string} className
 * @returns {Promise<string|null>}
 */
async function findClassPackage(uassetPath, className) {
  const directory = dirname(uassetPath)
  const beside = join(directory, `${className}.uasset`)
  if (existsSync(beside)) return beside

  // Bounded fallback: the class may live in another folder. Content trees are large, so this walks
  // with a depth and hit budget rather than searching the whole project.
  let budget = 4000
  const walk = (current, depth) => {
    if (budget <= 0 || depth > 8) return null
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return null
    }
    for (const entry of entries) {
      if (budget <= 0) return null
      if (entry.isDirectory()) {
        const found = walk(join(current, entry.name), depth + 1)
        if (found !== null) return found
        continue
      }
      budget -= 1
      if (entry.name === `${className}.uasset`) return join(current, entry.name)
    }
    return null
  }
  const contentRoot = uassetPath.replace(/[\\/]Content[\\/].*$/, (match) => match.slice(0, match.indexOf('Content') + 'Content'.length))
  return existsSync(contentRoot) ? walk(contentRoot, 0) : null
}
