/**
 * `ue_material_audit` — read a material's parameters and the node chains that decide how it looks.
 *
 * This is the one area a package reader cannot reach: a material graph is not stored in the .uasset in
 * any form a text reader can follow. Node classes, wiring and instance overrides only exist once the
 * material is loaded, so this runs through a headless editor session like the other editor-side tools.
 *
 * Two questions it answers that are hard to answer any other way:
 *
 * - **Does this material inherit behaviour from somewhere else?** A `MaterialFunctionCall` anywhere in
 *   a tracked property chain means yes. A material that was supposed to be self-contained but calls a
 *   function still carries that function's behaviour — including behaviour added later, by someone else.
 * - **What does this instance actually override?** An instance whose values silently diverge from its
 *   parent is a common source of "it looks wrong in game but right in the editor".
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineTool } from '../lib/tool-kit.js'
import { inspectUproject } from '../lib/engine.js'

// The path and the contents are separate values: the path is what the existence check tests, the
// contents are what gets written into the temporary session directory.
const SCRIPT_PATH = fileURLToPath(new URL('./material-audit.py', import.meta.url))
const SCRIPT = readFileSync(SCRIPT_PATH, 'utf8')

/** The properties whose chains are followed, for the tool's own description. */
const TRACKED = ['opacity', 'opacity_mask', 'emissive_color', 'base_color', 'metallic', 'roughness', 'specular', 'normal']

/**
 * @param {any} ctx
 * @param {{ runEditorSession: (options: any) => Promise<any> }} deps
 */
export function registerMaterialAuditTool(ctx, deps) {
  ctx.tools.register(defineTool({
  name: 'ue_material_audit',
  title: 'Audit a material or material instance',
  description: 'Read a material\'s declared parameters, blend and shading mode, and the node chains that '
    + `decide ${TRACKED.join(', ')}. Reports whether a MaterialFunctionCall appears in any chain, which means `
    + 'the material inherits behaviour from a function that someone can change later. For a material instance it '
    + 'reports the parent and every overridden parameter value, so an instance that has silently diverged from '
    + 'its parent is visible. Needs a headless editor session, because a material graph cannot be read from the '
    + 'package file.',
  parameters: {
    uprojectPath: {
      type: 'string',
      required: true,
      description: 'Absolute path to the .uproject file.',
    },
    assetPath: {
      type: 'string',
      description: 'One material or material instance to audit, for example /Game/UI/Materials/M_Nameplate.',
    },
    assetPaths: {
      type: 'array',
      items: { type: 'string' },
      description: 'Several materials to audit in one editor session.',
    },
    timeoutSeconds: {
      type: 'number',
      description: 'Editor session deadline in seconds. Defaults to 600.',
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
        materials: { type: 'array', items: { type: 'object', additionalProperties: true } },
        instances: { type: 'array', items: { type: 'object', additionalProperties: true } },
        inheritedBehaviour: { type: 'array', items: { type: 'object', additionalProperties: true } },
        errors: { type: 'array', items: { type: 'string' } },
        materialCount: { type: 'number' },
        instanceCount: { type: 'number' },
        message: { type: 'string' },
        reason: { type: 'string' },
        error: { type: 'string' },
        hint: { type: 'string' },
      },
    },
    render: (_args, value) => [{ type: 'text', text: renderMaterialAudit(value) }],
  },
  async execute(args, ctx) {
    // inspectUproject throws on a path it cannot read, which is the failure a caller can act on; it has
    // no `ok` flag to test.
    let project
    try {
      project = inspectUproject(args.uprojectPath)
    } catch (error) {
      return {
        success: false, action: 'audit', reason: 'bad-uproject',
        error: error instanceof Error ? error.message : String(error),
        materials: [], instances: [],
      }
    }

    /** @type {string[]} */
    const paths = []
    if (typeof args.assetPath === 'string' && args.assetPath.length > 0) paths.push(args.assetPath)
    if (Array.isArray(args.assetPaths)) {
      for (const entry of args.assetPaths) if (typeof entry === 'string' && entry.length > 0) paths.push(entry)
    }
    if (paths.length === 0) {
      return {
        success: false, action: 'audit', reason: 'no-asset',
        error: 'Give assetPath or assetPaths: a material cannot be guessed from the project.',
        materials: [], instances: [],
      }
    }

    // Checked before the session starts: UE silently skips a missing -ExecutePythonScript and exits 0,
    // so a typo would otherwise look like a successful run with no output.
    if (!existsSync(SCRIPT_PATH)) {
      return { success: false, action: 'audit', reason: 'missing-script', error: 'the audit script is missing from the bundle', materials: [], instances: [] }
    }

    const workDir = mkdtempSync(join(tmpdir(), 'ue-material-audit-'))
    const scriptPath = join(workDir, 'material_audit.py')
    const requestPath = join(workDir, 'request.json')
    const resultPath = join(workDir, 'result.json')
    writeFileSync(scriptPath, SCRIPT, 'utf8')
    writeFileSync(requestPath, JSON.stringify({ assetPaths: paths, resultPath }), 'utf8')

    const timeoutSeconds = typeof args.timeoutSeconds === 'number' ? args.timeoutSeconds : 600
    const session = await deps.runEditorSession({
      uprojectPath: project.absolute,
      pythonScript: scriptPath,
      timeoutSeconds,
      // -ExecutePythonScript does not pass extra argv tokens, so the request travels in the environment.
      env: { UE_CODE_PIPELINE_REQUEST: requestPath },
    })

    if (!existsSync(resultPath)) {
      const detail = String(session.stderrTail ?? '').trim().split('\n').filter(Boolean).slice(-3).join(' | ')
      return {
        success: false,
        action: 'audit',
        reason: session.busy !== undefined ? 'engine-busy' : 'editor-failed',
        error: `the editor session ended without writing its result file${detail.length === 0 ? '' : `: ${detail.slice(0, 400)}`}`,
        hint: 'Run ue_editor_session with this uprojectPath to see why the editor cannot start.',
        materials: [],
        instances: [],
      }
    }

    /** @type {any} */
    let result
    try {
      result = JSON.parse(readFileSync(resultPath, 'utf8'))
    } catch (error) {
      return {
        success: false, action: 'audit', reason: 'unreadable-result',
        error: `the result file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        materials: [], instances: [],
      }
    }

    const materials = Array.isArray(result.materials) ? result.materials : []
    const instances = Array.isArray(result.instances) ? result.instances : []
    const errors = Array.isArray(result.errors) ? result.errors.map(String) : []

    // A material that calls a function is the finding worth surfacing: it means the look is decided
    // partly by code the caller does not own.
    const inherited = materials
      .filter((material) => Object.values(material.chains ?? {}).some((chain) => chain?.has_function_call === true))
      .map((material) => ({
        material: material.path,
        chains: Object.entries(material.chains ?? {})
          .filter(([, chain]) => chain?.has_function_call === true)
          .map(([label]) => label),
      }))

    const failed = materials.length === 0 && instances.length === 0 && errors.length > 0
    return {
      success: !failed,
      action: 'audit',
      source: 'editor',
      materials,
      instances,
      inheritedBehaviour: inherited,
      errors,
      materialCount: materials.length,
      instanceCount: instances.length,
      ...(inherited.length === 0 ? {} : {
        message: `${inherited.length} material(s) call a MaterialFunctionCall in a tracked chain: `
          + inherited.map((entry) => `${entry.material} (${entry.chains.join(', ')})`).join('; '),
      }),
    }
  },
  }))
}

/**
 * The report as text.
 *
 * Ordered by what a reader needs first: what was read, what it does, and only then the finding that
 * matters — a material that inherits behaviour from a function someone else can change.
 *
 * @param {any} value
 * @returns {string}
 */
function renderMaterialAudit(value) {
  if (value.success !== true) {
    return `ue_material_audit: ${value.error ?? value.message ?? 'failed'}`
  }

  const lines = []
  for (const material of value.materials ?? []) {
    lines.push(material.path)
    lines.push(`  ${material.shading_model} / ${material.blend_mode}${material.two_sided === 'True' ? ' / two-sided' : ''}`)
    const declared = []
    for (const kind of ['scalar', 'vector', 'texture', 'static_switch']) {
      const names = material.parameters?.[kind] ?? []
      if (names.length > 0) declared.push(`${kind}: ${names.join(', ')}`)
    }
    lines.push(`  parameters — ${declared.length === 0 ? 'none' : declared.join(' | ')}`)
    for (const [label, chain] of Object.entries(material.chains ?? {})) {
      const flag = chain.has_function_call === true ? ' [calls a material function]' : ''
      lines.push(`  ${label} — ${chain.node_count} node(s) from ${chain.root?.class ?? '?'}${flag}`)
    }
    for (const warning of material.warnings ?? []) lines.push(`  ! ${warning}`)
  }

  for (const instance of value.instances ?? []) {
    lines.push(instance.path)
    lines.push(`  parent — ${instance.parent ?? 'none'}`)
    for (const [kind, values] of Object.entries(instance.overrides ?? {})) {
      const entries = Object.entries(values ?? {})
      if (entries.length === 0) continue
      lines.push(`  overrides (${kind}) — ${entries.map(([name, entry]) => `${name}=${JSON.stringify(entry)}`).join(', ')}`)
    }
    for (const warning of instance.warnings ?? []) lines.push(`  ! ${warning}`)
  }

  for (const error of value.errors ?? []) lines.push(`! ${error}`)
  if (value.message !== undefined) lines.push(value.message)
  return lines.join('\n')
}
