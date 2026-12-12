/**
 * `ue_umg_export` — the offline path and the editor path's honest boundary.
 *
 * The offline path is what actually works without a C++ helper: it reads the authored WidgetTree from
 * the package. The editor path cannot read WidgetBlueprint.WidgetTree from UE Python (protected), so
 * the tool must say so rather than returning an empty success.
 */
import assert from 'node:assert/strict'
import { readWidgetTreeOffline, isWidgetBlueprint, resolveObjectIndex } from '../src/lib/umg-offline.js'
import { registerUmgExportTool } from '../src/tools/umg-export.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const UPROJECT = 'E:/Epic Games/FPVSkyline/FPVSkyline.uproject'
const WBP = 'E:/Epic Games/FPVSkyline/Content/MenuSystem/Menu/WBP_UploadDrone.uasset'

/** Collect the registered tool. */
function tool() {
  /** @type {Record<string, any>} */
  const tools = {}
  registerUmgExportTool(
    { tools: { register: (t) => { tools[t.name] = t } } },
    { runEditorSession: async () => ({ exitCode: 0 }) },
  )
  return tools.ue_umg_export
}

// 1) a real WBP is recognised and its hierarchy read offline
{
  const r = await readWidgetTreeOffline({ file: WBP })
  assert.equal(r.success, true)
  assert.ok((r.tree?.widgetCount ?? 0) >= 10, 'a real menu has many widgets')
  assert.equal(r.tree.geometry, null, 'offline output never claims to have geometry')
  ok('a real Widget Blueprint is read offline with a widget count')
}

// 2) the tree contains real widget classes, not just a flat list of names
{
  const r = await readWidgetTreeOffline({ file: WBP })
  const classes = new Set((r.tree?.widgets ?? []).map((w) => w.class))
  for (const expected of ['CanvasPanel', 'TextBlock']) {
    assert.ok(classes.has(expected), `${expected} should appear in the widget tree`)
  }
  ok('the tree reports real widget classes')
}

// 3) FText is rendered as its source string
{
  const r = await readWidgetTreeOffline({ file: WBP })
  const withText = (r.tree?.widgets ?? []).find((w) => typeof w.properties?.Text === 'string')
  assert.ok(withText, 'at least one widget has readable text')
  assert.notEqual(withText.properties.Text, '[object Object]')
  ok('FText is rendered as the visible string')
}

// 4) object reference indexes resolve to the right widget
{
  const r = await readWidgetTreeOffline({ file: WBP })
  const first = r.tree.widgets[0]
  assert.equal(first.id, `export:${first.packageIndex}`, 'the id matches the package index')
  ok('widget reference indexes resolve to their objects')
}

// 5) a non-WBP package is refused, not silently empty
{
  const r = await readWidgetTreeOffline({ file: 'E:/Epic Games/FPVSkyline/Content/DroneParts/Quad/DA_QuadData.uasset' })
  assert.equal(r.success, false)
  assert.equal(r.reason, 'not-a-widget-blueprint')
  ok('a non-Widget Blueprint is refused with a clear reason')
}

// 6) the tool registers with output.render (host requirement)
{
  const t = tool()
  assert.equal(typeof t.output?.render, 'function')
  const text = t.output.render({}, {
    success: true, action: 'export', source: 'offline', assetPath: '/Game/WBP_Test',
    widgetCount: 2, widgets: [{ name: 'Root', class: 'CanvasPanel', properties: {} }],
  })[0].text
  assert.match(text, /WBP_Test/)
  ok('the tool declares output.render')
}

// 7) offline export works end to end through the tool
{
  const t = tool()
  const r = await t.execute({ uprojectPath: UPROJECT, assetPath: '/Game/MenuSystem/Menu/WBP_UploadDrone' }, {})
  assert.equal(r.success, true)
  assert.equal(r.source, 'offline')
  assert.ok(r.widgetCount >= 10)
  ok('offline export works through the tool')
}

// 8) a missing asset is reported before a session starts
{
  const t = tool()
  const r = await t.execute({ uprojectPath: UPROJECT, assetPath: '/Game/DoesNotExist' }, {})
  assert.equal(r.success, false)
  assert.equal(r.reason, 'asset-not-found')
  ok('a missing asset is refused before any editor work')
}

// 9) no asset path is refused at the argument boundary
{
  const t = tool()
  let refused = false
  try {
    await t.execute({ uprojectPath: UPROJECT }, {})
  } catch (error) {
    refused = error?.code === 'INVALID_ARGS'
  }
  assert.equal(refused, true, 'the required assetPath must be enforced before execution')
  ok('a request with no asset path is refused at the argument boundary')
}

// 10) a null image in the editor result must not crash the renderer
{
  /** @type {Record<string, any>} */
  const tools = {}
  registerUmgExportTool(
    { tools: { register: (t) => { tools[t.name] = t } } },
    {
      runEditorSession: async (opts) => {
        const fs = await import('node:fs')
        const request = JSON.parse(fs.readFileSync(opts.env.UE_CODE_PIPELINE_REQUEST, 'utf8'))
        fs.writeFileSync(request.resultPath, JSON.stringify({
          widgets: [{ name: 'Root', class: 'CanvasPanel', geometry: null, properties: {} }],
          widgetCount: 1, errors: [], warnings: [], image: null,
        }), 'utf8')
        return { exitCode: 0 }
      },
    },
  )
  // A Python `None` serialises to JSON null. `result.image !== undefined` would be true for null and
  // then `result.image.path` throws, taking down the whole tool call after a successful render.
  const r = await tools.ue_umg_export.execute({
    uprojectPath: UPROJECT, assetPath: '/Game/MenuSystem/Menu/WBP_UploadDrone', withImage: true,
  }, {})
  assert.equal(r.success, true, 'a null image must not turn a successful export into a crash')
  assert.equal(r.image, undefined, 'a null image is omitted, not emitted')
  ok('a null image in the editor result is handled without crashing')
}

// 11) the editor path reports the protected-property limit rather than an empty success
{
  /** @type {Record<string, any>} */
  let captured = ''
  /** @type {Record<string, any>} */
  const tools = {}
  registerUmgExportTool(
    { tools: { register: (t) => { tools[t.name] = t } } },
    {
      runEditorSession: async (opts) => {
        const fs = await import('node:fs')
        const request = JSON.parse(fs.readFileSync(opts.env.UE_CODE_PIPELINE_REQUEST, 'utf8'))
        captured = request.resultPath
        fs.writeFileSync(request.resultPath, JSON.stringify({
          widgets: [], widgetCount: 0, errors: [
            'WidgetBlueprint.WidgetTree is protected in UE Python and cannot be read here.',
          ], warnings: [],
        }), 'utf8')
        return { exitCode: 0 }
      },
    },
  )
  const r = await tools.ue_umg_export.execute({
    uprojectPath: UPROJECT, assetPath: '/Game/MenuSystem/Menu/WBP_UploadDrone', withGeometry: true,
  }, {})
  assert.equal(r.success, false, 'an editor path that read nothing is a failure')
  assert.match(r.error, /protected/)
  ok('the editor path reports the protected-property limit instead of an empty success')
}

console.log(`\n${checks} checks passed`)
