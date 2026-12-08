/**
 * Every tool's returned value must satisfy its own declared output schema.
 *
 * The Host validates a tool result and rejects the whole call with `returned invalid output`
 * when a returned key is not declared. My unit tests call `execute` directly, so they never went
 * through that check — which is exactly how `ue_compile` shipped returning an undeclared `meta`
 * and failed on every real call.
 *
 * These checks run with UE_CODE_PIPELINE_VALIDATE_OUTPUT=1, so `defineTool` enforces the schema
 * locally and names the tool.
 */
import assert from 'node:assert/strict'

process.env.UE_CODE_PIPELINE_VALIDATE_OUTPUT = '1'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const mod = await import('../index.js')
const tools = {}
mod.apply({
  tools: { register: (definition) => { tools[definition.name] = definition } },
  systemPrompt: { section() {} },
  get: () => undefined,
  on: () => {},
}, {})

assert.equal(Object.keys(tools).length, 25)

// Every tool must be loadable, not merely registered. The host refuses a tool whose output declares a
// schema but no render, and refusing one tool fails the whole plugin: this bundle spent a reload in
// `fiberPhase: failed` because a new tool shipped with only `schema`, which no test noticed.
{
  const missing = []
  for (const [name, tool] of Object.entries(tools)) {
    if (tool.output?.schema === undefined) missing.push(`${name}: no output.schema`)
    else if (typeof tool.output.render !== 'function') missing.push(`${name}: no output.render`)
  }
  assert.deepEqual(missing, [], 'every tool must declare output { schema, render }')
}

/** A project is needed for most tools; the scratch one is the reference. */
const PROBE = 'E:/Epic Games/dsh-unreal/slate-probe/SlateProbe.uproject'
const ctx = { agent: { session: { id: 'schema' } } }

/**
 * Call a tool and fail with the tool's own name when the output does not match its schema.
 * @param {string} name
 * @param {object} args
 */
async function call(name, args) {
  const tool = tools[name]
  assert.ok(tool !== undefined, `${name} is registered`)
  // `defineTool` throws UE_OUTPUT_SCHEMA_MISMATCH under the flag.
  return tool.execute(args, ctx)
}

// 1) the shapes that only exist in a failure path are checked too
{
  const r = await call('ue_workspace', { uprojectPath: PROBE, action: 'claims' })
  assert.equal(r.success, true)
  ok('ue_workspace claims output matches its schema')
}

// 2) ue_spec: list, rules and the empty-read path
{
  await call('ue_spec', { uprojectPath: PROBE, action: 'rules' })
  await call('ue_spec', { uprojectPath: PROBE, action: 'list' })
  const read = await call('ue_spec', { uprojectPath: PROBE, action: 'read', module: 'SlateProbe' })
  assert.equal(read.exists, false, 'an absent contract reads as absent, not as an error')
  ok('ue_spec read, list and rules all match their schema')
}

// 3) ue_check with no contract: the "nothing to check" path
{
  const r = await call('ue_check', { uprojectPath: PROBE })
  assert.equal(r.success, false)
  assert.match(String(r.message), /No contracts/)
  ok('ue_check reports the no-contract path within its schema')
}

// 4) ue_slate_verify: presets, evaluate, compare, audit and record-refusal
{
  await call('ue_slate_verify', { uprojectPath: PROBE, action: 'presets' })
  const evaluated = await call('ue_slate_verify', {
    uprojectPath: PROBE,
    action: 'evaluate',
    snapshot: { nodes: [{ path: 'Root', type: 'SVerticalBox', desiredWidth: 10, desiredHeight: 10, children: [] }] },
  })
  assert.equal(evaluated.checked > 0, true)
  await call('ue_slate_verify', { uprojectPath: PROBE, action: 'compare', before: [], after: [] })
  await call('ue_slate_verify', { uprojectPath: PROBE, action: 'audit' })
  const refused = await call('ue_slate_verify', { uprojectPath: PROBE, action: 'record', pngPath: 'Saved/none.png', issues: [] })
  assert.equal(refused.success, false)
  ok('ue_slate_verify presets/evaluate/compare/audit/record all match their schema')
}

// 5) ue_symbols: the engine-slot path and the ordinary lookup path
{
  const slot = await call('ue_symbols', { uprojectPath: PROBE, name: 'SVerticalBox::FSlot' })
  assert.equal(slot.kind, 'engine-slot')
  await call('ue_symbols', { uprojectPath: PROBE, name: 'NoSuchType' })
  ok('ue_symbols slot and miss outputs match their schema')
}

// 6) ue_navigate: definition, hierarchy, stats and impact
{
  await call('ue_navigate', { uprojectPath: PROBE, action: 'stats' })
  const def = await call('ue_navigate', { uprojectPath: PROBE, action: 'definition', symbol: 'SSlateProbe' })
  assert.ok((def.hits ?? []).length > 0)
  await call('ue_navigate', { uprojectPath: PROBE, action: 'hierarchy', className: 'SSlateProbe' })
  ok('ue_navigate definition, hierarchy and stats match their schema')
}

// 7) ue_edit: dry-run of each structural operation
{
  await call('ue_edit', { uprojectPath: PROBE, action: 'add_uproperty', file: 'Source/SlateProbe/Public/SSlateProbe.h', className: 'SSlateProbe', type: 'float', name: 'Probe', dryRun: true })
  await call('ue_edit', { uprojectPath: PROBE, action: 'add_include', file: 'Source/SlateProbe/Public/SSlateProbe.h', include: 'Widgets/SBoxPanel.h', dryRun: true })
  const scaffold = await call('ue_edit', { uprojectPath: PROBE, action: 'scaffold_slate', className: 'SSchemaProbe', preset: 'hbox_toolbar', module: 'SlateProbe', dryRun: true })
  assert.equal(scaffold.success, true)
  ok('ue_edit dry-runs match their schema')
}

// 8) the failure shape of a missing file
{
  const missing = await call('ue_edit', { uprojectPath: PROBE, action: 'add_include', file: 'Source/Nope.h', include: 'A.h', dryRun: true })
  assert.equal(missing.success, false)
  ok('a tool failure still satisfies its own output schema')
}

// 9) ue_compile: the case that failed in the field
{
  const r = await call('ue_compile', { uprojectPath: PROBE, timeoutSeconds: 900, errorsOnly: true })
  assert.equal(r.meta?.kind, 'ue-compile', 'the card metadata is declared and returned')
  assert.ok(['ok', 'recovered', 'others', 'needs-action', 'recovering'].includes(r.meta.status))
  ok(`ue_compile output matches its schema (status ${r.meta.status})`)
}

// 10) ue_memory and ue_project
{
  await call('ue_memory', { uprojectPath: PROBE, action: 'modules' })
  const recalled = await call('ue_memory', { uprojectPath: PROBE, action: 'recall' })
  assert.equal(typeof recalled.exists, 'boolean')
  await call('ue_project', { uprojectPath: PROBE })
  ok('ue_memory and ue_project outputs match their schema')
}

// 11) ue_editor_session: the timeout path, which is the shape a capture never exercises
{
  const r = await call('ue_editor_session', {
    uprojectPath: PROBE,
    commandlet: 'ResavePackages',
    timeoutSeconds: 5,
    extraArgs: ['-IgnoreChangelist'],
  })
  assert.equal(r.timedOut, true, 'a five-second deadline on a commandlet times out')
  assert.equal(r.meta?.kind, 'ue-editor-session')
  assert.equal(r.meta.status, 'needs-action', 'a timeout is actionable, not a quiet success')
  ok('ue_editor_session timeout output matches its schema')
}

// 12) ue_log: list, then the "no log yet" read path
{
  await call('ue_log', { uprojectPath: PROBE, action: 'list' })
  const tailed = await call('ue_log', { uprojectPath: PROBE, action: 'tail', maxLines: 20 })
  assert.equal(typeof tailed.success, 'boolean')
  ok('ue_log list and tail outputs match their schema')
}

// 13) ue_similar: prior art on a project with no Slate in it
{
  const r = await call('ue_similar', { uprojectPath: PROBE, query: 'slate panel' })
  assert.equal(Array.isArray(r.matches), true)
  ok('ue_similar output matches its schema')
}

// 14) ue_verify: no matching test is a result to report, not a crash
{
  const none = await call('ue_verify', {
    uprojectPath: PROBE,
    filter: 'Project.DoesNotExist.Anything',
    timeoutSeconds: 180,
  })
  assert.equal(none.success, false, 'an empty run is not a pass')
  assert.match(String(none.message), /No automation tests matched/)
  ok('ue_verify reports an empty run within its schema')
}

// 15) ue_blueprint_export: the ladder shape on a missing asset
{
  const r = await call('ue_blueprint_export', {
    uprojectPath: PROBE,
    action: 'export',
    assetPath: '/Game/NoSuch/BP_None',
    format: 'markdown',
  })
  assert.equal(r.success, false)
  assert.equal(r.reason, 'asset-not-found')
  assert.ok(Array.isArray(r.ladder) && r.ladder.length > 0, 'the ladder records what was tried')
  ok('ue_blueprint_export failure carries reason, hint and ladder within its schema')
}

// 15b) ue_data_export: the class report and the refusal, both within schema
{
  const inspected = await call('ue_data_export', {
    uprojectPath: PROBE, action: 'inspect', assetPath: '/Game/NoSuch/DA_None',
  })
  assert.equal(inspected.success, false, 'a missing asset is a refusal, not a crash')

  await call('ue_data_export', { uprojectPath: PROBE, action: 'export', assetPath: '/Game/NoSuch/DA_None' })
  // `dump` must not launch an editor: a missing package is a fast refusal, and it has to say so
  // within the schema rather than throwing.
  const dumped = await call('ue_data_export', { uprojectPath: PROBE, action: 'dump', assetPath: '/Game/NoSuch/DA_None' })
  assert.equal(dumped.success, false)
  assert.equal(dumped.action, 'dump')
  assert.equal(dumped.source, 'uasset', 'the offline tool never reports an editor source')

  // The editor tool answers the same missing package without starting a session.
  const editorDump = await call('ue_data_export_editor', { uprojectPath: PROBE, action: 'dump', assetPath: '/Game/NoSuch/DA_None' })
  assert.equal(editorDump.success, false)
  assert.equal(editorDump.reason, 'asset-not-found', 'the path is checked before the editor is started')
  ok('ue_data_export and ue_data_export_editor both match their schema, and the offline one stays offline')
}

// 15c) ue_api: a real engine lookup, and its explicit "no such member"
{
  const known = await call('ue_api', { uprojectPath: PROBE, action: 'symbol', symbol: 'FSlateApplication' })
  assert.equal(known.success, true, 'a well-known engine type resolves')
  assert.ok((known.hits ?? []).length > 0)

  const absent = await call('ue_api', { uprojectPath: PROBE, action: 'member', owner: 'SWidget', member: 'Resize' })
  assert.equal(absent.success, false)
  assert.match(String(absent.unresolved?.[0] ?? ''), /declares no member/)
  ok('ue_api resolves a real type and reports a missing member explicitly')
}

// 16) ue_asset_op and ue_asset_refs answer for an asset that does not exist
{
  const exists = await call('ue_asset_op', { uprojectPath: PROBE, action: 'exists', assetPath: '/Game/NoSuch/DA_None' })
  assert.equal(typeof exists.success, 'boolean')
  const refs = await call('ue_asset_refs', { uprojectPath: PROBE, action: 'find_referencers', assetPath: '/Game/NoSuch/DA_None' })
  assert.equal(typeof refs.success, 'boolean')
  ok('ue_asset_op exists and ue_asset_refs find_referencers match their schemas')
}

/*
 * Edge values that an empty array hides.
 *
 * `environmentChanged` is only present when something changed, so a normal build never puts an
 * item through the validator. The same is true of `crash`, which only exists when something died.
 * Each is injected into a real result here so its shape is checked, not assumed.
 */
{
  const { validate } = await import('../src/lib/tool-kit.js')
  const build = await call('ue_compile', { uprojectPath: PROBE, timeoutSeconds: 900, errorsOnly: true })

  // One unclaimed file and one claimed by another session: the two cases the renderer branches on.
  const withChanges = {
    ...build,
    environmentChanged: [{ path: 'Source/A.cpp' }, { path: 'Source/B.cpp', owner: 'sess-B' }],
  }
  const violations = validate(tools.ue_compile.output.schema, withChanges, 'value')
  assert.deepEqual(violations, [], 'an unowned change must not emit a null owner')

  // The renderer must still say "(unclaimed)" for the absent case.
  const rendered = tools.ue_compile.output.render({}, withChanges)[0].text
  assert.match(rendered, /Source\/A\.cpp \(unclaimed\)/)
  assert.match(rendered, /Source\/B\.cpp — session sess-B/)
  ok('environmentChanged without an owner validates, and renders as unclaimed')
}

{
  const { validate } = await import('../src/lib/tool-kit.js')
  const session = await call('ue_editor_session', {
    uprojectPath: PROBE, commandlet: 'ResavePackages', timeoutSeconds: 5, extraArgs: ['-IgnoreChangelist'],
  })

  // A crash with no exit code is the shape that used to declare `exitCode: integer` and receive null.
  const withCrash = {
    ...session,
    crash: {
      severity: 'fatal',
      kind: 'crash-dump',
      message: 'access violation',
      hint: 'read the dump',
    },
  }
  const violations = validate(tools.ue_editor_session.output.schema, withCrash, 'value')
  assert.deepEqual(violations, [], 'a crash without an exit code must not emit null')

  const withExit = { ...withCrash, crash: { ...withCrash.crash, exitCode: 3 } }
  assert.deepEqual(validate(tools.ue_editor_session.output.schema, withExit, 'value'), [])
  ok('a crash validates both with and without an exit code')
}

/*
 * A card's data does not come from a `meta` key on the returned value.
 *
 * The Host records `ToolResultNode.meta` from `tool.output.presentationMeta(args, value)`, and
 * from nothing else. Returning `{ ..., meta }` looked correct, passed every direct test, and left
 * the card permanently in its pre-result state — which read as "retrying" and never resolved.
 */
{
  for (const name of ['ue_compile', 'ue_editor_session']) {
    const tool = tools[name]
    assert.equal(typeof tool.output.presentationMeta, 'function',
      `${name} must project card metadata, or its card can never leave the pre-result state`)
  }

  const build = await call('ue_compile', { uprojectPath: PROBE, timeoutSeconds: 900, errorsOnly: true })
  const projected = tools.ue_compile.output.presentationMeta({}, build)
  assert.equal(projected.kind, 'ue-compile')
  assert.ok(['ok', 'recovered', 'others', 'needs-action', 'recovering'].includes(projected.status))
  // The card reads exactly these fields; a projection that omits them would render zeros.
  assert.equal(typeof projected.attribution, 'object')
  assert.equal(typeof projected.durationMs, 'number')
  assert.ok(Array.isArray(projected.errors))
  ok(`card metadata is projected, not embedded in the value (status ${projected.status})`)
}

console.log(`\n${checks} checks passed`)
