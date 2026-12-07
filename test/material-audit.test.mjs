/**
 * `ue_material_audit` — the reporting logic, without a real editor.
 *
 * The tool's value is in what it does with the editor's answer: deciding which materials inherit
 * behaviour from a MaterialFunctionCall, and not pretending a run that produced nothing succeeded. A
 * fake session runner supplies the editor's half, so those decisions are testable.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerMaterialAuditTool } from '../src/tools/material-audit.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const UPROJECT = 'E:/Epic Games/FPVSkyline/FPVSkyline.uproject'

/** Collect the registered tool, with a session runner that writes `payload` as the result. */
function toolWith(payload) {
  /** @type {Record<string, any>} */
  const tools = {}
  registerMaterialAuditTool(
    { tools: { register: (tool) => { tools[tool.name] = tool } } },
    {
      runEditorSession: async (options) => {
        // The tool tells the script where to write through the request file it just created.
        const request = JSON.parse(
          (await import('node:fs')).readFileSync(options.env.UE_CODE_PIPELINE_REQUEST, 'utf8'),
        )
        writeFileSync(request.resultPath, JSON.stringify(payload), 'utf8')
        return { exitCode: 0 }
      },
    },
  )
  return tools.ue_material_audit
}

const material = (overrides = {}) => ({
  path: '/Game/UI/Materials/M_Nameplate_Fade',
  class: 'Material',
  shading_model: 'MSM_UNLIT',
  blend_mode: 'BLEND_TRANSLUCENT',
  two_sided: false,
  parameters: { scalar: ['NameplateOpacity'], vector: ['TintColorAndOpacity'], texture: [] },
  chains: {
    opacity: { root: { class: 'MaterialExpressionMultiply' }, nodes: [], node_count: 3, has_function_call: false },
  },
  warnings: [],
  ...overrides,
})

const instance = (overrides = {}) => ({
  path: '/Game/UI/Materials/MI_Nameplate_Fade',
  class: 'MaterialInstanceConstant',
  parent: '/Game/UI/Materials/M_Nameplate_Fade.M_Nameplate_Fade',
  overrides: { scalar: { NameplateOpacity: 1 }, vector: { TintColorAndOpacity: { r: 1, g: 1, b: 1, a: 1 } } },
  warnings: [],
  ...overrides,
})

// 1) a self-contained material is not reported as inheriting anything
{
  const result = await toolWith({ materials: [material()], instances: [], errors: [] })
    .execute({ uprojectPath: UPROJECT, assetPath: '/Game/UI/Materials/M_Nameplate_Fade' }, {})
  assert.equal(result.success, true)
  assert.equal(result.materialCount, 1)
  assert.deepEqual(result.inheritedBehaviour, [])
  assert.equal(result.message, undefined, 'nothing to report means no message')
  ok('a material with no function call reports no inherited behaviour')
}

// 2) a function call in a chain is surfaced, naming the chains
{
  const withCall = material({
    chains: {
      opacity: { root: { class: 'MaterialExpressionMaterialFunctionCall' }, nodes: [], node_count: 1, has_function_call: true },
      emissive_color: { root: { class: 'MaterialExpressionConstant3Vector' }, nodes: [], node_count: 1, has_function_call: false },
    },
  })
  const result = await toolWith({ materials: [withCall], instances: [], errors: [] })
    .execute({ uprojectPath: UPROJECT, assetPath: '/Game/UI/Materials/M_Fade' }, {})
  assert.equal(result.inheritedBehaviour.length, 1)
  assert.deepEqual(result.inheritedBehaviour[0].chains, ['opacity'], 'only the affected chain is named')
  assert.match(result.message, /MaterialFunctionCall/)
  ok('a function call inside one chain is reported against that chain')
}

// 3) an instance reports its parent and overrides
{
  const result = await toolWith({ materials: [], instances: [instance()], errors: [] })
    .execute({ uprojectPath: UPROJECT, assetPath: '/Game/UI/Materials/MI_Nameplate_Fade' }, {})
  assert.equal(result.instanceCount, 1)
  assert.equal(result.instances[0].parent, '/Game/UI/Materials/M_Nameplate_Fade.M_Nameplate_Fade')
  assert.equal(result.instances[0].overrides.scalar.NameplateOpacity, 1)
  assert.equal(result.instances[0].overrides.vector.TintColorAndOpacity.r, 1)
  ok('an instance reports its parent and its overridden values')
}

// 4) a run that produced nothing is a failure, not an empty success
{
  const result = await toolWith({ materials: [], instances: [], errors: ['/Game/Nope not found'] })
    .execute({ uprojectPath: UPROJECT, assetPath: '/Game/Nope' }, {})
  assert.equal(result.success, false, 'nothing read plus an error is a failure')
  assert.deepEqual(result.errors, ['/Game/Nope not found'])
  ok('an asset that could not be read fails instead of returning empty lists')
}

// 5) no asset path is refused before a session is started
{
  let started = false
  /** @type {Record<string, any>} */
  const tools = {}
  registerMaterialAuditTool(
    { tools: { register: (tool) => { tools[tool.name] = tool } } },
    { runEditorSession: async () => { started = true; return { exitCode: 0 } } },
  )
  const result = await tools.ue_material_audit.execute({ uprojectPath: UPROJECT }, {})
  assert.equal(result.success, false)
  assert.equal(result.reason, 'no-asset')
  assert.equal(started, false, 'a missing path must not pay for an editor start')
  ok('a request with no asset path is refused without starting the editor')
}

// 6) both assetPath and assetPaths are accepted, and all of them reach the request
{
  /** @type {string[]} */
  let requested = []
  /** @type {Record<string, any>} */
  const tools = {}
  registerMaterialAuditTool(
    { tools: { register: (tool) => { tools[tool.name] = tool } } },
    {
      runEditorSession: async (options) => {
        const fs = await import('node:fs')
        const request = JSON.parse(fs.readFileSync(options.env.UE_CODE_PIPELINE_REQUEST, 'utf8'))
        requested = request.assetPaths
        fs.writeFileSync(request.resultPath, JSON.stringify({ materials: [], instances: [], errors: [] }), 'utf8')
        return { exitCode: 0 }
      },
    },
  )
  await tools.ue_material_audit.execute({
    uprojectPath: UPROJECT,
    assetPath: '/Game/A',
    assetPaths: ['/Game/B', '/Game/C'],
  }, {})
  assert.deepEqual(requested, ['/Game/A', '/Game/B', '/Game/C'])
  ok('assetPath and assetPaths are merged into one request')
}

// 7) a session that writes no result is an editor failure with a hint
{
  /** @type {Record<string, any>} */
  const tools = {}
  registerMaterialAuditTool(
    { tools: { register: (tool) => { tools[tool.name] = tool } } },
    { runEditorSession: async () => ({ exitCode: 1, stderrTail: 'LogInit: Error: no editor' }) },
  )
  const result = await tools.ue_material_audit.execute({ uprojectPath: UPROJECT, assetPath: '/Game/A' }, {})
  assert.equal(result.success, false)
  assert.equal(result.reason, 'editor-failed')
  assert.match(result.error, /no editor/, 'the editor stderr is carried through')
  assert.match(result.hint, /ue_editor_session/)
  ok('a session that writes nothing reports the editor stderr and a next step')
}

// 8) every registered tool carries a render function
{
  // The host refuses a tool whose output has a schema but no render, and it refuses the whole plugin
  // with it: `tool "X" must declare output { schema, render, presentationMeta? }`. Registering is not
  // the same as being loadable, so the requirement is asserted here rather than discovered at runtime.
  /** @type {Record<string, any>} */
  const tools = {}
  registerMaterialAuditTool(
    { tools: { register: (tool) => { tools[tool.name] = tool } } },
    { runEditorSession: async () => ({ exitCode: 0 }) },
  )
  assert.equal(typeof tools.ue_material_audit.output?.render, 'function', 'the host requires output.render')
  const rendered = tools.ue_material_audit.output.render({}, {
    success: true,
    materials: [material()],
    instances: [],
    errors: [],
  })
  assert.ok(Array.isArray(rendered) && rendered.length > 0)
  assert.match(rendered[0].text, /NameplateOpacity/, 'the report names the parameters it found')
  ok('the tool declares a render function, which the host requires')
}

// 9) the rendered report leads with the inherited-behaviour finding
{
  /** @type {Record<string, any>} */
  const tools = {}
  registerMaterialAuditTool(
    { tools: { register: (tool) => { tools[tool.name] = tool } } },
    { runEditorSession: async () => ({ exitCode: 0 }) },
  )
  const withCall = material({
    chains: { opacity: { root: { class: 'MaterialExpressionMaterialFunctionCall' }, node_count: 2, has_function_call: true } },
  })
  const text = tools.ue_material_audit.output.render({}, {
    success: true,
    materials: [withCall],
    instances: [],
    errors: [],
    message: '1 material(s) call a MaterialFunctionCall',
  })[0].text
  assert.match(text, /calls a material function/)
  assert.match(text, /MaterialFunctionCall/)
  ok('the rendered report marks a chain that calls a material function')
}

// 10) a failed run renders its error rather than an empty report
{
  /** @type {Record<string, any>} */
  const tools = {}
  registerMaterialAuditTool(
    { tools: { register: (tool) => { tools[tool.name] = tool } } },
    { runEditorSession: async () => ({ exitCode: 0 }) },
  )
  const text = tools.ue_material_audit.output.render({}, {
    success: false, action: 'audit', reason: 'editor-failed', error: 'the editor never started',
  })[0].text
  assert.match(text, /the editor never started/)
  ok('a failed run renders the error instead of an empty report')
}

console.log(`\n${checks} checks passed`)
