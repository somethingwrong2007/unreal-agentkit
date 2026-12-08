/**
 * `ue_umg_export` — get a Widget Blueprint's hierarchy, layout and (optionally) a rendered image.
 *
 * Two paths, chosen automatically:
 *
 * - **Offline** (default): reads the `WidgetTree` from the package. No editor, sub-second. Gives the
 *   widget list, classes and authored properties. It cannot give screen bounds or a picture: those
 *   live in a Slate instance, not in the .uasset.
 * - **Editor** (`withGeometry` / `withImage`): starts a headless editor, reads live geometry through
 *   `GetCachedWidget()->GetTickSpaceGeometry()`, and renders the widget to PNG. Accurate but slow.
 *
 * The design follows UE-UMG-MCP (MIT): return a compact tree and let the caller ask for specific
 * properties, rather than dumping the whole widget state. That project deliberately hides its full
 * `export_umg_to_json` command because an agent mistakes a snapshot for a replaceable document.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineTool } from '../lib/tool-kit.js'
import { inspectUproject } from '../lib/engine.js'
import { readWidgetTreeOffline } from '../lib/umg-offline.js'

const SCRIPT_PATH = fileURLToPath(new URL('./umg-export.py', import.meta.url))
const SCRIPT = readFileSync(SCRIPT_PATH, 'utf8')

/** The only properties reported unless the caller asks for more. Keeps the answer small. */
const DEFAULT_PROPERTIES = ['Text', 'RenderOpacity', 'Visibility', 'IsEnabled']

/**
 * @param {any} ctx
 * @param {{ runEditorSession: (options: any) => Promise<any>, defaultTimeoutSeconds?: number }} deps
 */
export function registerUmgExportTool(ctx, deps) {
  ctx.tools.register(defineTool({
    name: 'ue_umg_export',
    description: 'Export a Widget Blueprint as a compact hierarchy JSON for an AI agent. By default this '
      + 'is offline and sub-second: it reads the authored widget tree, classes and properties from the '
      + '.uasset. With withGeometry/withImage it starts a headless editor to read live Slate screen bounds '
      + 'and render the widget to PNG — those require a Slate instance and cannot be read from a package. '
      + 'Returns a widget list rather than a full snapshot, so a caller does not mistake it for a '
      + 'replaceable document.',
    parameters: {
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file the widget belongs to.',
      },
      assetPath: {
        type: 'string',
        required: true,
        description: 'Widget Blueprint path, for example /Game/UI/WBP_MainMenu.',
      },
      withGeometry: {
        type: 'boolean',
        description: 'Read live screen bounds through the editor. Offline packages do not contain Slate geometry.',
      },
      withImage: {
        type: 'boolean',
        description: 'Render the widget to PNG. Starts a headless editor; implies withGeometry.',
      },
      width: {
        type: 'number',
        description: 'Render width in pixels. Defaults to 1920.',
      },
      height: {
        type: 'number',
        description: 'Render height in pixels. Defaults to 1080.',
      },
      properties: {
        type: 'array',
        items: { type: 'string' },
        description: 'Extra widget properties to read, e.g. ["Text", "Brush", "Justification"]. Defaults to Text, RenderOpacity, Visibility, IsEnabled.',
      },
      imagePath: {
        type: 'string',
        description: 'Where to write the PNG. Defaults to Saved/AgentScratch/umg-export/<widget>.png under the project.',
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
          source: { type: 'string' },
          assetPath: { type: 'string' },
          className: { type: 'string' },
          tree: { type: 'object', additionalProperties: true },
          widgets: { type: 'array', items: { type: 'object', additionalProperties: true } },
          widgetCount: { type: 'integer' },
          image: { type: 'object', additionalProperties: true },
          warnings: { type: 'array', items: { type: 'string' } },
          errors: { type: 'array', items: { type: 'string' } },
          reason: { type: 'string' },
          error: { type: 'string' },
          hint: { type: 'string' },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderUmgExport(value) }],
    },
    async execute(args, ctx) {
      if (typeof args.assetPath !== 'string' || args.assetPath.length === 0) {
        return { success: false, action: 'export', reason: 'no-asset', error: 'assetPath is required.', widgets: [], warnings: [] }
      }

      let project
      try {
        project = inspectUproject(args.uprojectPath)
      } catch (error) {
        return {
          success: false, action: 'export', reason: 'bad-uproject',
          error: error instanceof Error ? error.message : String(error), widgets: [], warnings: [],
        }
      }

      const needsEditor = args.withGeometry === true || args.withImage === true
      const properties = Array.isArray(args.properties) && args.properties.length > 0
        ? args.properties.filter((entry) => typeof entry === 'string')
        : DEFAULT_PROPERTIES

      if (!needsEditor) {
        const uassetPath = assetPathToUasset(project.projectDir, args.assetPath)
        if (uassetPath === null || !existsSync(uassetPath)) {
          return {
            success: false, action: 'export', source: 'offline', reason: 'asset-not-found',
            error: `the package for ${args.assetPath} was not found at ${uassetPath ?? '?'}.`,
            assetPath: args.assetPath, widgets: [], warnings: [],
          }
        }
        const offline = await readWidgetTreeOffline({ file: uassetPath })
        if (!offline.success) {
          return {
            success: false, action: 'export', source: 'offline', reason: offline.reason,
            error: offline.error, assetPath: args.assetPath,
            widgets: [], warnings: offline.warnings ?? [],
          }
        }
        // The offline reader returns a compact tree, not the requested property selection; report it
        // as-is and say where geometry can be obtained.
        return {
          success: true, action: 'export', source: 'offline',
          assetPath: args.assetPath, className: offline.className,
          tree: offline.tree, widgetCount: offline.tree?.widgetCount ?? 0,
          widgets: offline.tree?.widgets ?? [],
          warnings: offline.warnings ?? [],
          message: `offline hierarchy: ${offline.tree?.widgetCount ?? 0} widget(s). `
            + 'Set withGeometry or withImage for screen bounds and a rendered image.',
        }
      }

      // Editor path.
      if (!existsSync(SCRIPT_PATH)) {
        return {
          success: false, action: 'export', reason: 'missing-script',
          error: 'the export script is missing from the bundle', widgets: [], warnings: [],
        }
      }
      const workDir = mkdtempSync(join(tmpdir(), 'ue-umg-export-'))
      const scriptPath = join(workDir, 'umg_export.py')
      const requestPath = join(workDir, 'request.json')
      const resultPath = join(workDir, 'result.json')
      const imagePath = typeof args.imagePath === 'string' && args.imagePath.length > 0
        ? args.imagePath
        : join(project.projectDir, 'Saved', 'AgentScratch', 'umg-export',
          `${args.assetPath.split('/').pop()}.png`)

      writeFileSync(scriptPath, SCRIPT, 'utf8')
      writeFileSync(requestPath, JSON.stringify({
        assetPath: args.assetPath,
        resultPath,
        imagePath,
        properties,
        width: typeof args.width === 'number' ? args.width : 1920,
        height: typeof args.height === 'number' ? args.height : 1080,
        withImage: args.withImage === true,
      }), 'utf8')

      const session = await deps.runEditorSession({
        uprojectPath: project.absolute,
        pythonScript: scriptPath,
        timeoutSeconds: typeof args.timeoutSeconds === 'number' ? args.timeoutSeconds : 600,
        env: { UE_CODE_PIPELINE_REQUEST: requestPath },
      })

      if (!existsSync(resultPath)) {
        const detail = String(session.stderrTail ?? '').trim().split('\n').filter(Boolean).slice(-3).join(' | ')
        return {
          success: false, action: 'export', source: 'editor',
          reason: session.busy !== undefined ? 'engine-busy' : 'editor-failed',
          error: `the editor session ended without writing its result file${detail.length === 0 ? '' : `: ${detail.slice(0, 400)}`}`,
          hint: 'Run ue_editor_session with this uprojectPath to see why the editor cannot start.',
          assetPath: args.assetPath, widgets: [], warnings: [],
        }
      }

      /** @type {any} */
      let result
      try {
        result = JSON.parse(readFileSync(resultPath, 'utf8'))
      } catch (error) {
        return {
          success: false, action: 'export', source: 'editor', reason: 'unreadable-result',
          error: `the result file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
          assetPath: args.assetPath, widgets: [], warnings: [],
        }
      }

      const widgets = Array.isArray(result.widgets) ? result.widgets : []
      const errors = Array.isArray(result.errors) ? result.errors.map(String) : []
      const warnings = Array.isArray(result.warnings) ? result.warnings.map(String) : []
      const failed = widgets.length === 0 && errors.length > 0
      return {
        success: !failed, action: 'export', source: 'editor', assetPath: args.assetPath,
        widgets, widgetCount: widgets.length,
        ...(result.image !== undefined ? { image: result.image } : {}),
        warnings, errors,
        ...(failed ? { reason: 'export-failed', error: errors.join('; ') } : {}),
        message: `${widgets.length} widget(s) from the editor`
          + `${result.image !== undefined ? `, image at ${result.image.path}` : ''}.`,
      }
    },
  }))
}

/**
 * Map a /Game/... asset path to its .uasset file.
 *
 * @param {string} projectDir
 * @param {string} assetPath
 * @returns {string|null}
 */
function assetPathToUasset(projectDir, assetPath) {
  const match = /^\/Game\/(.+)$/.exec(assetPath)
  if (match === null) return null
  return join(projectDir, 'Content', ...match[1].split('/')) + '.uasset'
}

/**
 * @param {any} value
 * @returns {string}
 */
function renderUmgExport(value) {
  if (value.success !== true) return `ue_umg_export: ${value.error ?? value.message ?? 'failed'}`
  const lines = [`${value.assetPath ?? '(asset)'} — ${value.source ?? '?'} (${value.widgetCount ?? 0} widgets)`]
  for (const widget of value.widgets ?? []) {
    const geometry = widget.geometry
    const bounds = geometry
      ? ` @ ${Math.round(geometry.left)},${Math.round(geometry.top)} ${Math.round(geometry.width)}x${Math.round(geometry.height)}`
      : ''
    const props = Object.entries(widget.properties ?? {})
      .filter(([, v]) => v !== null && v !== undefined && v !== '')
      .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
      .join(' ')
    lines.push(`  ${widget.name} (${widget.class})${bounds}${props.length > 0 ? ' — ' + props : ''}`)
  }
  if (value.image !== undefined) lines.push(`image: ${value.image.path} (${value.image.bytes} bytes)`)
  for (const warning of value.warnings ?? []) lines.push(`! ${warning}`)
  if (value.message !== undefined && (value.widgets?.length ?? 0) === 0) lines.push(value.message)
  return lines.join('\n')
}
