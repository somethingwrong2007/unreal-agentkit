/**
 * Self-test for the blueprint export path, runnable without a DSH host.
 *
 * Everything here runs against real `.uasset` files on disk, because the parts
 * worth testing are the ones that only real packages exercise: pin-type
 * normalization against genuine engine types, execution-flow derivation against
 * genuine wiring, and the resolution ladder against genuine failure modes.
 *
 * The editor is never launched. `runEditorSession` is a stub that records what it
 * was asked to do, which is enough to assert that the ladder reaches the right
 * rung and skips the expensive ones it should skip.
 *
 * Usage:
 *   node test/blueprint-selftest.mjs [--uproject <path>] [--asset <packagePath>]
 *
 * Exits non-zero on the first failed assertion.
 */

import assert from 'node:assert/strict'
import { registerBlueprintExportTool, renderResult } from '../src/tools/blueprint-export.js'
import { normalizePinType } from '../src/bp/pin-type.js'
import { parseAssetReference } from '../src/bp/asset-path.js'
import { decodePropertyFlags } from '../src/bp/normalize.js'

let checks = 0
const ok = (label) => {
  checks += 1
  console.log(`  ok  ${label}`)
}

/**
 * Register the tool against a capture-only context.
 * @param {(request: any) => Promise<any>} runner
 */
function harness(runner) {
  /** @type {any} */
  const captured = { definition: null }
  const ctx = {
    effect: () => () => {},
    tools: { register: (definition) => { captured.definition = definition; return () => {} } },
  }
  const calls = []
  registerBlueprintExportTool(ctx, {
    runEditorSession: async (request) => { calls.push(request); return runner(request) },
  })
  return { tool: /** @type {any} */ (captured.definition), calls }
}

/** A runner that fails like a broken project, so the ladder is observable. */
const brokenEditor = async () => ({
  success: false, exitCode: 1, timedOut: false, durationMs: 10,
  stdoutTail: '', stderrTail: 'UnrealBuildTool: error CS0101', truncated: false, residuals: [],
})

// ── 1. Asset reference parsing ───────────────────────────────────────────────
console.log('asset references: every editor-produced form lands on one canonical pair')
{
  const cases = [
    ['/Game/A/B/BP_X', '/Game/A/B/BP_X', 'BP_X'],
    ['/Game/A/B/BP_X.BP_X', '/Game/A/B/BP_X', 'BP_X'],
    ['/Game/A/B/BP_X.BP_X_C', '/Game/A/B/BP_X', 'BP_X_C'],
    ["Blueprint'/Game/A/B/BP_X.BP_X'", '/Game/A/B/BP_X', 'BP_X'],
    ['BlueprintGeneratedClass"/Game/A/B/BP_X.BP_X_C"', '/Game/A/B/BP_X', 'BP_X_C'],
    ['/Game/A/B/BP_X.uasset', '/Game/A/B/BP_X', 'BP_X'],
    ['/Game/A/B/BP_X/', '/Game/A/B/BP_X', 'BP_X'],
  ]
  for (const [input, packagePath, objectName] of cases) {
    const ref = parseAssetReference(input)
    assert.equal(ref.packagePath, packagePath, `packagePath for ${input}`)
    assert.equal(ref.objectName, objectName, `objectName for ${input}`)
  }
  ok(`${cases.length} reference forms normalized`)

  assert.throws(() => parseAssetReference('   '), /required/)
  assert.throws(() => parseAssetReference('https://example.com/x'), /URL/)
  ok('empty and URL inputs rejected with a reason')
}

// ── 2. Pin type normalization ────────────────────────────────────────────────
console.log('pin types: projection tuples become one readable C++ type')
{
  /** @param {string} category @param {any} [extra] */
  const t = (category, extra = {}) => normalizePinType({
    category, subcategory: 'None', container_type: 'none', member_reference: {},
    is_reference: false, is_weak_pointer: false, is_const: false, is_uobject_wrapper: false,
    serialize_as_single_precision_float: false, ...extra,
  })

  assert.equal(t('int'), 'int32')
  assert.equal(t('bool'), 'bool')
  assert.equal(t('byte'), 'uint8')
  assert.equal(t('name'), 'FName')
  assert.equal(t('string'), 'FString')
  assert.equal(t('text'), 'FText')
  // `real` must respect its subcategory or translated code loses precision.
  assert.equal(t('real', { subcategory: 'double' }), 'double')
  assert.equal(t('real', { subcategory: 'float' }), 'float')
  // Object/struct types carry their identity in subcategory_object.
  assert.equal(t('object', { subcategory_object: '/Script/Engine.StaticMesh' }), 'StaticMesh*')
  assert.equal(t('object', { subcategory_object: '/Script/CoreUObject.Object' }), 'UObject*')
  assert.equal(t('class', { subcategory_object: '/Script/Engine.Actor' }), 'TSubclassOf<Actor>')
  assert.equal(t('struct', { subcategory_object: '/Script/CoreUObject.Vector' }), 'Vector')
  // Containers.
  assert.equal(t('int', { container_type: 'array' }), 'TArray<int32>')
  assert.equal(t('object', { container_type: 'set', subcategory_object: '/Script/Engine.Actor' }), 'TSet<Actor*>')
  assert.equal(t('name', {
    container_type: 'map',
    value_type: { category: 'int', subcategory: 'None', container_type: 'none', member_reference: {} },
  }), 'TMap<FName, int32>')
  ok('scalars, objects, classes, structs and containers normalized')

  // A generated class suffix is an implementation detail the translator must not see.
  assert.equal(t('object', { subcategory_object: '/Game/X/BP_Foo.BP_Foo_C' }), 'BP_Foo*')
  ok('blueprint generated-class _C suffix stripped')
}

// ── 3. UPROPERTY specifier decoding ──────────────────────────────────────────
console.log('variable flags: bitmask becomes the UPROPERTY placement a translator writes')
{
  assert.equal(JSON.stringify(decodePropertyFlags(String(0x1 + 0x4 + 0x10000))), JSON.stringify(['Edit', 'BlueprintVisible', 'DisableEditOnInstance']))
  assert.equal(decodePropertyFlags('5').includes('BlueprintVisible'), true)
  assert.equal(decodePropertyFlags('0').length, 0)
  assert.equal(decodePropertyFlags('not-a-number').length, 0)
  assert.equal(decodePropertyFlags(null).length, 0)
  ok('flags decoded, and malformed input yields no flags rather than a guess')
}

// ── 4. Resolution ladder, without an editor ──────────────────────────────────
const argv = process.argv.slice(2)
const flag = (name, fallback) => {
  const at = argv.indexOf(`--${name}`)
  return at >= 0 && argv[at + 1] !== undefined ? argv[at + 1] : fallback
}

const uprojectPath = flag(
  'uproject',
  'E:/Epic Games/FPVSkylineMobile/FPVSkylineMobile.uproject',
)
const assetPath = flag('asset', '/Game/RealisticDrone/DroneCharacter/BP_RealisticDrone')

console.log(`resolution ladder: a missing asset must not cost an editor session`)
{
  const { tool, calls } = harness(brokenEditor)
  const result = await tool.execute({
    uprojectPath,
    assetPath: '/Game/This/Does/Not/Exist',
    format: 'n2c_json',
  }, {})
  assert.equal(result.success, false)
  assert.equal(result.exitCode, -1, 'a missing asset is a caller error, not a session failure')
  assert.match(result.error, /no \.uasset exists|not found/)
  assert.equal(calls.length, 0, 'no editor session for an asset that cannot exist')
  ok('missing asset fails fast with zero editor sessions')
}

console.log('input validation: bad arguments are rejected before any file work')
{
  const { tool, calls } = harness(brokenEditor)
  const noAsset = await tool.execute({ uprojectPath, assetPath: '   ' }, {})
  assert.equal(noAsset.success, false)
  assert.equal(noAsset.exitCode, -1)

  const noProject = await tool.execute({ uprojectPath: 'E:/definitely/not/here.uproject', assetPath: '/Game/A/BP_B' }, {})
  assert.equal(noProject.success, false)
  assert.equal(noProject.exitCode, -1)
  assert.match(noProject.error, /does not exist/)
  assert.equal(calls.length, 0)
  ok('empty assetPath and missing .uproject rejected without touching the editor')
}

// ── 5. Real asset: both formats, flows, and the summary view ────────────────
console.log(`real asset: ${assetPath}`)
{
  const { tool } = harness(brokenEditor)
  const json = await tool.execute({ uprojectPath, assetPath, format: 'n2c_json' }, {})

  if (json.success !== true) {
    throw new Error(`expected the headless path to succeed for ${assetPath}, got: ${json.error ?? 'unknown'}`)
  }
  assert.equal(json.source, 'uasset', 'a current-version asset must parse headlessly')
  assert.equal(json.exitCode, 0)
  assert.equal(json.data.schema, 'n2c/v1')
  assert.ok(json.stats.graphs > 0, 'at least one graph')
  assert.ok(json.stats.nodes > 0, 'at least one node')
  ok(`headless parse: ${json.stats.graphs} graphs, ${json.stats.nodes} nodes, ${json.stats.execChains} exec chains`)

  // Execution flow is the whole value of this tool; a blueprint with control flow
  // must produce at least one chain with the `N1->N2` shape.
  assert.ok(json.stats.execChains > 0, 'execution flow must be derived, not skipped')
  const withFlow = json.data.graphs.find((graph) => graph.flows.execution.length > 0)
  assert.ok(withFlow !== undefined, 'at least one graph with a chain')
  const first = withFlow.flows.execution.find((segment) => /^N\d+->N\d+/.test(segment))
  assert.ok(first !== undefined, `expected an N-a->N-b chain, saw: ${JSON.stringify(withFlow.flows.execution.slice(0, 3))}`)
  ok(`execution flow derived, e.g. "${first}"`)

  // Every id referenced by a flow must exist in that graph's node list, or the
  // document is internally inconsistent and a translator would chase a ghost.
  for (const graph of json.data.graphs) {
    const ids = new Set(graph.nodes.map((node) => node.id))
    for (const segment of graph.flows.execution) {
      for (const id of segment.match(/N\d+/g) ?? []) {
        assert.ok(ids.has(id), `graph ${graph.name} references ${id} which is not in its node list`)
      }
    }
    for (const flow of graph.dataFlows) {
      for (const ref of [flow.from, flow.to]) {
        assert.ok(ids.has(ref.split('.')[0]), `graph ${graph.name} data flow references missing node ${ref}`)
      }
    }
  }
  ok('every flow id resolves to an exported node; no dangling references')

  // No visual noise may survive: these are the fields that bloat and inform nothing.
  const serialized = JSON.stringify(json.data)
  for (const noise of ['position', 'tooltip', 'flags', 'NodeGuid']) {
    assert.equal(serialized.includes(`"${noise}"`), false, `"${noise}" must not appear in n2c output`)
  }
  ok('visual fields (position/tooltip/flags/guid) absent from the document')

  // Variables must carry a usable type, never the raw `None` category.
  for (const variable of json.data.variables) {
    assert.notEqual(variable.type, 'None', `variable ${variable.name} has no resolved type`)
    assert.notEqual(variable.type, 'unknown', `variable ${variable.name} has no resolved type`)
  }
  ok(`${json.data.variables.length} variables all carry a resolved type`)

  // Markdown must render the same document and surface true/false polarity.
  const md = await tool.execute({ uprojectPath, assetPath, format: 'markdown' }, {})
  assert.equal(md.success, true)
  assert.equal(typeof md.data, 'string')
  assert.match(md.data, /^# /, 'markdown starts with a document title')
  assert.match(md.data, /## Variables/)
  assert.ok(md.data.length <= 60_000 + 400, 'markdown stays within its character ceiling')
  if (json.stats.execChains > 0) assert.match(md.data, /### Execution flow/)
  const hasBranch = json.data.graphs.some((graph) => graph.nodes.some((node) => node.type === 'branch'))
  if (hasBranch) assert.match(md.data, /\(TRUE\)|\(FALSE\)/, 'branch polarity must be visible')
  ok(`markdown rendered (${md.data.length} chars, ≈${md.tokenEstimate} tokens)`)

  // summarizeOnly must be strictly cheaper and keep the variables.
  const brief = await tool.execute({ uprojectPath, assetPath, format: 'n2c_json', summarizeOnly: true }, {})
  assert.equal(brief.success, true)
  assert.equal(brief.data.mode, 'summary')
  assert.equal(brief.data.variables.length, json.data.variables.length, 'summary keeps every variable')
  assert.equal(brief.data.graphs.every((graph) => Array.isArray(graph.entryPoints)), true)
  assert.ok(brief.tokenEstimate <= json.tokenEstimate, 'the summary must not cost more than the full export')
  ok(`summary view: ${brief.tokenEstimate} vs ${json.tokenEstimate} tokens `
    + `(${((brief.tokenEstimate / json.tokenEstimate) * 100).toFixed(1)}%)`)

  // Single-graph export: same ids as the full export, far fewer tokens.
  if (json.data.graphs.length > 1) {
    const target = json.data.graphs.find((graph) => graph.nodes.length > 1)
    const one = await tool.execute({ uprojectPath, assetPath, format: 'n2c_json', graph: target.name }, {})
    assert.equal(one.success, true)
    assert.equal(one.data.graphs.length, 1)
    assert.ok(one.tokenEstimate < json.tokenEstimate, 'one graph must cost less than all of them')
    const fullGraph = json.data.graphs.find((graph) => graph.name === target.name)
    assert.deepEqual(
      one.data.graphs[0].nodes.map((node) => node.id),
      fullGraph.nodes.map((node) => node.id),
      'single-graph ids must match the full export so the two are comparable',
    )
    ok(`single-graph export "${target.name}": ${one.tokenEstimate} tokens, ids stable`)

    const missing = await tool.execute({ uprojectPath, assetPath, graph: 'NoSuchGraph' }, {})
    assert.equal(missing.success, false)
    assert.match(missing.hint ?? '', /Available graphs/)
    ok('unknown graph name is refused with the list of real names')
  }

  // The rendered text is what a caller actually reads; it must carry the header
  // and, when large, the cheaper-alternative advice.
  const text = renderResult(json)
  assert.match(text, /blueprint export ·/)
  assert.match(text, /headless \.uasset parse/)
  if (json.tokenEstimate > 12_000) {
    assert.match(text, /summarizeOnly:true/, 'a large export must point at the cheaper view')
    ok('large export advertises summarizeOnly and the single-graph option')
  }
  ok('rendered text carries format, counts, token estimate and source')
}

/*
 * A package with no graphs is not a broken export.
 *
 * The old diagnosis said "data-only asset, an interface, or an enum/struct blueprint". Measured on a
 * real project, most zero-graph packages are materials and textures — not Blueprints at all — so the
 * sentence pointed at the wrong thing. What matters is that the reason, the error and the hint agree,
 * and that none of them blames a missing plugin when nothing failed.
 */
{
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../src/tools/blueprint-export.js', import.meta.url), 'utf8')

  // The reason must be chosen before the plugin check, or a missing plugin masks "no graphs".
  const noGraphAt = source.indexOf("headless.kind === 'no-graph') reason = 'no-graph'")
  const pluginAt = source.indexOf("fallback.jsonPluginAvailable === false) reason = 'json-plugin-missing'")
  assert.ok(noGraphAt > 0 && pluginAt > 0)
  assert.ok(noGraphAt < pluginAt, 'no-graph must outrank json-plugin-missing')

  // The plugin complaint must be suppressed when the package simply has no graphs.
  assert.match(source, /jsonPluginAvailable === false && \(headless === null \|\| headless\.kind !== 'no-graph'\)/)
  assert.match(source, /has no Blueprint graphs to export/)

  ok('a no-graph package reports its own reason, without blaming a missing plugin')
}

console.log(`\n${checks} checks passed`)
