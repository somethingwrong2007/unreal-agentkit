/**
 * `ue_asset_search` — offline file search and class search.
 *
 * `find` walks the Content tree without parsing (fast over ~28k files). `classes` parses candidates
 * in one Python process and matches the class names present in each package. Both must stay offline
 * and refuse unbounded scans.
 */
import assert from 'node:assert/strict'
import { registerAssetSearchTool } from '../src/tools/asset-search.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const UPROJECT = 'E:/Epic Games/FPVSkyline/FPVSkyline.uproject'

function tool() {
  /** @type {Record<string, any>} */
  const tools = {}
  registerAssetSearchTool({ tools: { register: (t) => { tools[t.name] = t } } })
  return tools.ue_asset_search
}

// 1) find matches asset file names without parsing
{
  const r = await tool().execute({ uprojectPath: UPROJECT, action: 'find', name: 'WBP_Upload', limit: 10 }, {})
  assert.equal(r.success, true)
  assert.ok(r.resultCount >= 1)
  assert.ok(r.scanned >= 1, 'candidate assets are counted')
  assert.ok(r.results[0].path.startsWith('/Game/'))
  ok('find matches file names and reports /Game/ paths')
}

// 2) find matches paths relative to Content
{
  const r = await tool().execute({ uprojectPath: UPROJECT, action: 'find', path: 'MenuSystem/Menu', name: 'WBP_Upload', limit: 10 }, {})
  assert.equal(r.success, true)
  assert.ok(r.results.every((entry) => entry.path.includes('MenuSystem/Menu')))
  ok('find matches the path within Content')
}

// 3) find is case insensitive
{
  const lower = await tool().execute({ uprojectPath: UPROJECT, action: 'find', name: 'wbp_upload', limit: 10 }, {})
  const upper = await tool().execute({ uprojectPath: UPROJECT, action: 'find', name: 'WBP_UPLOAD', limit: 10 }, {})
  assert.equal(lower.resultCount, upper.resultCount)
  ok('find matches names case-insensitively')
}

// 4) extensions can be narrowed
{
  const r = await tool().execute({ uprojectPath: UPROJECT, action: 'find', name: 'WBP_Upload', extensions: ['uasset'], limit: 10 }, {})
  assert.equal(r.success, true)
  assert.ok(r.results.every((entry) => entry.name.endsWith('.uasset')))
  ok('extensions narrow the search')
}

// 5) limit bounds the result count
{
  const r = await tool().execute({ uprojectPath: UPROJECT, action: 'find', name: 'WBP_', limit: 3 }, {})
  assert.equal(r.resultCount, 3)
  ok('limit bounds find results')
}

// 6) a miss returns an empty success rather than an error
{
  const r = await tool().execute({ uprojectPath: UPROJECT, action: 'find', name: 'no_such_asset_zzz', limit: 10 }, {})
  assert.equal(r.success, true)
  assert.equal(r.resultCount, 0)
  ok('a name with no matches returns an empty result, not an error')
}

// 7) classes parses candidates and matches the classes inside them
{
  const r = await tool().execute({
    uprojectPath: UPROJECT, action: 'classes', name: 'WBP_Upload', classNames: ['TextBlock'], limit: 10,
  }, {})
  assert.equal(r.success, true)
  assert.ok(r.resultCount >= 1)
  assert.ok(r.results[0].matchedClasses.includes('TextBlock'))
  assert.equal(r.candidates, 3)
  ok('classes finds an asset containing the requested class')
}

// 8) classes with no match returns empty
{
  const r = await tool().execute({
    uprojectPath: UPROJECT, action: 'classes', name: 'WBP_Upload', classNames: ['NoSuchClassXYZ'], limit: 10,
  }, {})
  assert.equal(r.success, true)
  assert.equal(r.resultCount, 0)
  ok('classes returns empty when no package contains the class')
}

// 9) classes without classNames is refused before parsing
{
  const r = await tool().execute({ uprojectPath: UPROJECT, action: 'classes', name: 'WBP_Upload' }, {})
  assert.equal(r.success, false)
  assert.equal(r.reason, 'no-class')
  ok('classes without classNames is refused before a parse')
}

// 10) an unbounded class scan is refused
{
  const r = await tool().execute({ uprojectPath: UPROJECT, action: 'classes', classNames: ['TextBlock'] }, {})
  assert.equal(r.success, false)
  assert.equal(r.reason, 'too-many-candidates')
  assert.ok(r.candidates > 10000, 'an unfiltered class search would parse the whole tree')
  ok('classes refuses a full-project scan by default')
}

// 11) an unbounded class scan is refused even when maxCandidates is set very high
{
  const r = await tool().execute({
    uprojectPath: UPROJECT, action: 'classes', classNames: ['TextBlock'], maxCandidates: 999999,
  }, {})
  assert.equal(r.success, false)
  assert.equal(r.reason, 'too-many-candidates')
  assert.match(r.hint, /hard cap 2000/)
  ok('maxCandidates cannot raise the hard cap')
}

// 12) render is declared and prints /Game/ paths
{
  const t = tool()
  assert.equal(typeof t.output?.render, 'function')
  const r = await t.execute({ uprojectPath: UPROJECT, action: 'find', name: 'WBP_Upload', limit: 2 }, {})
  const text = t.output.render({}, r)[0].text
  assert.match(text, /\/Game\//)
  ok('render is declared and prints asset paths')
}

console.log(`\n${checks} checks passed`)
