/**
 * The `.uproject` plugin check: an actionable answer instead of "enable the plugin".
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkJsonBlueprintPlugin, describeJsonPluginGap, JSON_BLUEPRINT_PLUGIN } from '../src/lib/uproject-plugins.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const root = mkdtempSync(join(tmpdir(), 'ue-uproject-'))
const write = (name, body) => {
  const path = join(root, name)
  writeFileSync(path, body, 'utf8')
  return path
}

// 1) a project with no Plugins array gets the exact edit
{
  const path = write('NoPlugins.uproject', JSON.stringify({ FileVersion: 3, EngineAssociation: '5.8' }))
  const check = checkJsonBlueprintPlugin(path)
  assert.equal(check.declared, false)
  assert.equal(check.enabled, false)
  assert.match(String(check.snippet), /"Name": "JsonBlueprintUtilities"/)
  assert.match(String(check.snippet), /"Enabled": true/)
  assert.match(String(check.hint), /not enabled by default/)
  ok('a project without the plugin gets a paste-ready snippet')
}

// 2) a declared and enabled plugin needs no change
{
  const path = write('Enabled.uproject', JSON.stringify({
    FileVersion: 3,
    Plugins: [{ Name: JSON_BLUEPRINT_PLUGIN, Enabled: true }],
  }))
  const check = checkJsonBlueprintPlugin(path)
  assert.equal(check.declared, true)
  assert.equal(check.enabled, true)
  assert.equal(check.snippet, undefined)
  ok('a declared plugin is reported as enabled')
}

// 3) a declared but disabled plugin needs its field flipped, not a second entry
{
  const path = write('Disabled.uproject', JSON.stringify({
    FileVersion: 3,
    Plugins: [{ Name: JSON_BLUEPRINT_PLUGIN, Enabled: false }],
  }))
  const check = checkJsonBlueprintPlugin(path)
  assert.equal(check.declared, true)
  assert.equal(check.enabled, false)
  assert.match(String(check.hint), /sets "Enabled": false/)
  assert.match(String(check.snippet), /"Enabled": true/, 'the snippet is the entry itself, not a new array')
  ok('a disabled plugin is distinguished from a missing one')
}

// 4) a UTF-8 BOM does not defeat the parse
{
  const path = write('Bom.uproject', `\uFEFF${JSON.stringify({ Plugins: [{ Name: JSON_BLUEPRINT_PLUGIN, Enabled: true }] })}`)
  assert.equal(checkJsonBlueprintPlugin(path).enabled, true)
  ok('a BOM-prefixed .uproject still parses')
}

// 5) a malformed file says so rather than reporting "not declared"
{
  const path = write('Broken.uproject', '{ not json')
  const check = checkJsonBlueprintPlugin(path)
  assert.equal(check.enabled, false)
  assert.match(String(check.error), /not valid JSON/)
  ok('a malformed .uproject reports the parse failure')
}

// 6) a missing file is its own case
{
  const check = checkJsonBlueprintPlugin(join(root, 'Nope.uproject'))
  assert.match(String(check.error), /does not exist/)
  ok('a missing .uproject is reported as missing')
}

// 7) an already-enabled project is told to look elsewhere
{
  const path = write('Still.uproject', JSON.stringify({ Plugins: [{ Name: JSON_BLUEPRINT_PLUGIN, Enabled: true }] }))
  const gap = describeJsonPluginGap(path)
  assert.equal(gap.snippet, undefined)
  assert.match(gap.message, /restarted after being enabled/)
  ok('an enabled plugin points at a restart instead of a file edit')
}

rmSync(root, { recursive: true, force: true })
console.log(`\n${checks} checks passed`)
