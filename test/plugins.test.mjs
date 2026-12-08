/**
 * `ue_plugins` — effective plugin state, not just the declared list.
 *
 * A plugin with no EnabledByDefault key is on by default; EnabledByDefault:false needs an opt-in;
 * and `"Enabled": false` in the .uproject overrides both. ue_project only counted `Enabled: true`,
 * which missed most of the picture.
 */
import assert from 'node:assert/strict'
import { discoverPlugins, findUpluginFiles } from '../src/lib/plugins.js'
import { registerPluginsTool } from '../src/tools/plugins.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const UPROJECT = 'E:/Epic Games/FPVSkyline/FPVSkyline.uproject'
const PROJECT_DIR = 'E:/Epic Games/FPVSkyline'

function tool() {
  /** @type {Record<string, any>} */
  const tools = {}
  registerPluginsTool({ tools: { register: (t) => { tools[t.name] = t } } })
  return tools.ue_plugins
}

// 1) the real project's plugin landscape is discovered
{
  const r = discoverPlugins({ uprojectPath: UPROJECT, projectDir: PROJECT_DIR })
  assert.ok(r.counts.total > 100, 'the engine alone contributes hundreds of plugins')
  assert.ok(r.counts.projectOwned > 10, 'the project has its own plugins')
  assert.ok(r.counts.engineOwned > r.counts.projectOwned)
  ok('the full plugin landscape is discovered offline')
}

// 2) explicit declaration wins over the descriptor default
{
  const r = discoverPlugins({ uprojectPath: UPROJECT, projectDir: PROJECT_DIR })
  const json = r.plugins.find((p) => p.name === 'JsonBlueprintUtilities')
  assert.equal(json.enabled, true)
  assert.equal(json.origin, 'engine')
  assert.match(json.reason, /Enabled:true/)
  ok('an explicit Enabled:true opts an off-by-default engine plugin in')
}

// 3) a declared-but-disabled plugin is off even if the descriptor defaults to on
{
  const r = discoverPlugins({ uprojectPath: UPROJECT, projectDir: PROJECT_DIR })
  const disabled = r.plugins.find((p) => p.declared === true && p.enabled === false && p.origin !== 'unknown')
  assert.ok(disabled, 'the project declares several plugins with Enabled:false')
  assert.match(disabled.reason, /Enabled:false/)
  ok('an explicit Enabled:false overrides a default-on descriptor')
}

// 4) unresolved declarations are named rather than silently dropped
{
  const r = discoverPlugins({ uprojectPath: UPROJECT, projectDir: PROJECT_DIR })
  assert.ok(r.counts.unresolved > 0, 'this project declares plugins without a local descriptor')
  const unresolved = r.plugins.find((p) => p.unresolved === true)
  assert.equal(unresolved.enabled, false)
  assert.match(unresolved.reason, /no .uplugin descriptor/)
  ok('declared plugins without a descriptor are reported as unresolved')
}

// 5) the engine scan can be skipped for a faster project-only answer
{
  const withEngine = discoverPlugins({ uprojectPath: UPROJECT, projectDir: PROJECT_DIR })
  const projectOnly = discoverPlugins({ uprojectPath: UPROJECT, projectDir: PROJECT_DIR, includeEngine: false })
  assert.equal(projectOnly.counts.engineOwned, 0)
  assert.equal(projectOnly.counts.projectOwned, withEngine.counts.projectOwned)
  ok('engine scanning is optional')
}

// 6) uplugin discovery walks only a bounded depth
{
  const files = findUpluginFiles(PROJECT_DIR + '/Plugins', 3)
  assert.ok(files.length > 10)
  assert.ok(files.every((f) => f.endsWith('.uplugin')))
  ok('uplugin discovery finds descriptor files')
}

// 7) summary is compact and names the disabled declarations
{
  const r = await tool().execute({ uprojectPath: UPROJECT, action: 'summary' }, {})
  assert.equal(r.success, true)
  assert.ok(r.disabledDeclared.length > 10)
  assert.equal(r.plugins, undefined, 'summary does not dump the full inventory')
  ok('summary gives counts and disabled declarations without a full dump')
}

// 8) the default list is compact: enabled plus project-owned, not all 964
{
  const r = await tool().execute({ uprojectPath: UPROJECT, action: 'list' }, {})
  assert.equal(r.success, true)
  assert.ok(r.pluginCount < r.counts.total)
  assert.ok(r.plugins.every((p) => p.enabled === true || p.origin === 'project'))
  ok('the default list omits disabled engine plugins')
}

// 9) find filters by name and keeps the reason
{
  const r = await tool().execute({ uprojectPath: UPROJECT, action: 'find', filter: 'Json' }, {})
  assert.equal(r.success, true)
  assert.ok(r.pluginCount >= 1)
  assert.ok(r.plugins.some((p) => p.name === 'JsonBlueprintUtilities'))
  assert.ok(r.plugins.every((p) => typeof p.reason === 'string'))
  ok('find filters by name and keeps the enabling reason')
}

// 10) find without a filter is refused
{
  const r = await tool().execute({ uprojectPath: UPROJECT, action: 'find' }, {})
  assert.equal(r.success, false)
  assert.equal(r.reason, 'no-filter')
  ok('find without a filter is refused')
}

// 11) enabledOnly narrows the list further
{
  const all = await tool().execute({ uprojectPath: UPROJECT, action: 'list' }, {})
  const enabled = await tool().execute({ uprojectPath: UPROJECT, action: 'list', enabledOnly: true }, {})
  assert.ok(enabled.pluginCount <= all.pluginCount)
  assert.ok(enabled.plugins.every((p) => p.enabled === true))
  ok('enabledOnly removes disabled project-owned plugins')
}

// 12) render is declared and prints the reason
{
  const t = tool()
  assert.equal(typeof t.output?.render, 'function')
  const r = await t.execute({ uprojectPath: UPROJECT, action: 'find', filter: 'Json' }, {})
  const text = t.output.render({}, r)[0].text
  assert.match(text, /JsonBlueprintUtilities/)
  assert.match(text, /engine/)
  ok('render is declared and prints plugin origin and reason')
}

console.log(`\n${checks} checks passed`)
