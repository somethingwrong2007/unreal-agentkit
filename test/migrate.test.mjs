/**
 * `ue_migrate_assets` — offline cross-project migration with optional dependency chains.
 *
 * The key contract is that dependency following is a caller choice: false copies only the named asset,
 * true walks `/Game/` dependencies recursively. `/Script/` entries are engine classes and must never
 * be treated as migratable assets. Nothing is written by plan.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerMigrateTool } from '../src/tools/migrate.js'
import { packageToFile, fileToPackage } from '../src/lib/asset-migrate.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const SRC = 'E:/Epic Games/FPVSkyline/FPVSkyline.uproject'
const WBP = '/Game/MenuSystem/Menu/WBP_UploadDrone'

function tool() {
  /** @type {Record<string, any>} */
  const tools = {}
  registerMigrateTool({ tools: { register: (t) => { tools[t.name] = t } } })
  return tools.ue_migrate_assets
}

/** A throwaway destination project, so no test touches a real project. */
function tempDestination() {
  const dir = mkdtempSync(join(tmpdir(), 'ue-migrate-test-'))
  writeFileSync(join(dir, 'Dest.uproject'), JSON.stringify({ EngineAssociation: '5.8' }))
  mkdirSync(join(dir, 'Content'))
  return join(dir, 'Dest.uproject')
}

// 1) path mapping round-trips on a real asset
{
  const content = 'E:/Epic Games/FPVSkyline/Content'
  const file = join(content, 'MenuSystem', 'Menu', 'WBP_UploadDrone.uasset')
  assert.equal(fileToPackage(content, file), '/Game/MenuSystem/Menu/WBP_UploadDrone')
  assert.equal(packageToFile(content, '/Game/MenuSystem/Menu/WBP_UploadDrone'), file)
  ok('package paths map to and from Content-relative files')
}

// 2) engine paths are not files
{
  assert.equal(packageToFile('E:/P/Content', '/Script/Engine'), null)
  assert.equal(packageToFile('E:/P/Content', '/Engine/Foo'), null)
  assert.equal(packageToFile('E:/P/Content', '/Game/../Escape'), null)
  ok('only /Game/ paths resolve, and traversal is refused')
}

// 3) plan without dependencies copies exactly one file
{
  const r = await tool().execute({
    action: 'plan', sourceUproject: SRC, assetPaths: [WBP], includeDependencies: false,
  }, {})
  assert.equal(r.success, true)
  assert.equal(r.fileCount, 1)
  assert.match(r.message, /Dependencies excluded/)
  ok('plan without dependencies yields one file')
}

// 4) plan with dependencies walks the chain
{
  const r = await tool().execute({ action: 'plan', sourceUproject: SRC, assetPaths: [WBP] }, {})
  assert.equal(r.success, true)
  assert.ok(r.fileCount > 5, 'the WBP has several /Game/ dependencies')
  assert.match(r.message, /Dependencies included/)
  ok('plan with dependencies walks the chain by default')
}

// 5) plan is read-only and reports bytes
{
  const r = await tool().execute({ action: 'plan', sourceUproject: SRC, assetPaths: [WBP] }, {})
  assert.ok(r.totalBytes > 0)
  assert.match(r.message, /No files were written/)
  ok('plan reports size and states that nothing was written')
}

// 6) a missing asset is reported, not silently dropped
{
  const r = await tool().execute({ action: 'plan', sourceUproject: SRC, assetPaths: ['/Game/NoSuchAsset'] }, {})
  assert.equal(r.success, false)
  assert.equal(r.reason, 'no-assets-found')
  assert.equal(r.missing[0], '/Game/NoSuchAsset')
  ok('a missing asset is named in the result')
}

// 7) non-/Game paths are refused
{
  const r = await tool().execute({ action: 'plan', sourceUproject: SRC, assetPaths: ['/Script/Engine'] }, {})
  assert.equal(r.success, false)
  assert.equal(r.reason, 'no-assets')
  ok('engine class paths are refused as migration roots')
}

// 8) migrate copies into the destination Content tree with paths preserved
{
  const dest = tempDestination()
  const r = await tool().execute({
    action: 'migrate', sourceUproject: SRC, destinationUproject: dest,
    assetPaths: [WBP], includeDependencies: false,
  }, {})
  assert.equal(r.success, true)
  assert.equal(r.copied.length, 1)
  const target = join(dest.replace(/Dest\.uproject$/, ''), 'Content/MenuSystem/Menu/WBP_UploadDrone.uasset')
  assert.equal(existsSync(target), true)
  ok('migrate preserves the Content-relative path')
}

// 9) verify confirms every dependency arrived
{
  const dest = tempDestination()
  await tool().execute({
    action: 'migrate', sourceUproject: SRC, destinationUproject: dest,
    assetPaths: [WBP], includeDependencies: true,
  }, {})
  const v = await tool().execute({
    action: 'verify', sourceUproject: SRC, destinationUproject: dest,
    assetPaths: [WBP], includeDependencies: true,
  }, {})
  assert.equal(v.success, true)
  assert.ok(v.verified > 5)
  assert.equal(v.missing.length, 0)
  ok('verify confirms the full dependency chain is present')
}

// 10) verify fails when dependencies were deliberately not copied
{
  const dest = tempDestination()
  await tool().execute({
    action: 'migrate', sourceUproject: SRC, destinationUproject: dest,
    assetPaths: [WBP], includeDependencies: false,
  }, {})
  const v = await tool().execute({
    action: 'verify', sourceUproject: SRC, destinationUproject: dest,
    assetPaths: [WBP], includeDependencies: true,
  }, {})
  assert.equal(v.success, false, 'a chain that was not copied must not verify')
  assert.ok(v.missing.length > 0)
  ok('verify detects missing dependencies')
}

// 11) overwrite replaces, skip keeps the original
{
  const dest = tempDestination()
  const args = {
    action: 'migrate', sourceUproject: SRC, destinationUproject: dest,
    assetPaths: [WBP], includeDependencies: false,
  }
  const first = await tool().execute(args, {})
  assert.equal(first.skipped.length, 0)
  const skipped = await tool().execute(args, {})
  assert.equal(skipped.skipped.length, 1, 'default onConflict is skip')
  const overwritten = await tool().execute({ ...args, onConflict: 'overwrite' }, {})
  assert.equal(overwritten.copied.length, 1)
  assert.equal(overwritten.skipped.length, 0)
  ok('onConflict skip and overwrite behave as named')
}

// 12) migrate and verify need a destination
{
  const r = await tool().execute({ action: 'migrate', sourceUproject: SRC, assetPaths: [WBP] }, {})
  assert.equal(r.success, false)
  assert.equal(r.reason, 'no-destination')
  ok('migrate without a destination is refused')
}

// 13) render is declared and names the action
{
  const t = tool()
  assert.equal(typeof t.output?.render, 'function')
  const r = await t.execute({ action: 'plan', sourceUproject: SRC, assetPaths: [WBP] }, {})
  const text = t.output.render({}, r)[0].text
  assert.match(text, /^plan/)
  assert.match(text, /WBP_UploadDrone/)
  ok('render is declared and prints the plan')
}

console.log(`\n${checks} checks passed`)
