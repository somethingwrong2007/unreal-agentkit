/**
 * `ue_editor_process` — see running editors and close one without losing work.
 *
 * A forced `taskkill /F` on a live editor loses unsaved work and leaves stale DLL locks, so closing
 * must verify the pid is an editor, send WM_CLOSE, and report force separately. These tests never
 * close a real process: they exercise the argument gates and the read-only list.
 */
import assert from 'node:assert/strict'
import { projectFromCommandLine } from '../src/lib/editor-processes.js'
import { registerEditorProcessTool } from '../src/tools/editor-process.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

function tool() {
  /** @type {Record<string, any>} */
  const tools = {}
  registerEditorProcessTool({ tools: { register: (t) => { tools[t.name] = t } } })
  return tools.ue_editor_process
}

// 1) command lines are parsed for the project in all the shapes UE uses
{
  assert.equal(projectFromCommandLine('"E:\\P\\My Game.uproject" -unattended'), 'E:\\P\\My Game.uproject')
  assert.equal(projectFromCommandLine('UnrealEditor.exe -project="C:\\P\\P.uproject"'), 'C:\\P\\P.uproject')
  assert.equal(projectFromCommandLine('UnrealEditor.exe D:\\P\\P.uproject'), 'D:\\P\\P.uproject')
  assert.equal(projectFromCommandLine('-nullrhi'), undefined)
  ok('the .uproject is recovered from quoted, -project= and bare command lines')
}

// 2) list is read-only and returns a result even when nothing is running
{
  const r = await tool().execute({ action: 'list' }, {})
  assert.equal(r.success, true)
  assert.equal(r.action, 'list')
  assert.ok(Array.isArray(r.editors))
  assert.equal(typeof r.available, 'boolean')
  ok('list succeeds and always returns an editors array')
}

// 3) list can be narrowed to one project without touching processes
{
  const r = await tool().execute({ action: 'list', projectPath: 'E:/definitely/not/open.uproject' }, {})
  assert.equal(r.success, true)
  assert.equal(r.editorCount, 0)
  ok('list filters by project and returns no editors for a project that is not open')
}

// 4) close without a pid is refused before any process query
{
  const r = await tool().execute({ action: 'close' }, {})
  assert.equal(r.success, false)
  assert.equal(r.reason, 'no-pid')
  ok('close without a pid is refused')
}

// 5) close refuses a pid that is not an editor
{
  const r = await tool().execute({ action: 'close', pid: 999999 }, {})
  assert.equal(r.success, false)
  assert.equal(r.reason, 'not-an-editor')
  ok('a non-editor pid is refused, so a recycled pid cannot be killed')
}

// 6) close is declared with force and timeout controls
{
  const p = tool().parameters.properties
  assert.deepEqual(p.action.enum, ['list', 'close'])
  assert.equal(p.force.type, 'boolean')
  assert.equal(p.pid.type, 'integer')
  ok('the tool exposes action, pid, force and timeout parameters')
}

// 7) render for list prints the project, and render for a refusal prints the reason
{
  const t = tool()
  assert.equal(typeof t.output?.render, 'function')
  const listed = await t.execute({ action: 'list' }, {})
  const listText = t.output.render({}, listed)[0].text
  assert.match(listText, /Unreal Editor process/)
  const refused = await t.execute({ action: 'close', pid: 999999 }, {})
  assert.match(t.output.render({}, refused)[0].text, /not a running Unreal Editor/)
  ok('render prints the editor list and the refusal reason')
}

// 8) trusted:true skips the ownership gate for an editor this caller started
{
  // A fake pid is rejected without trusted, but with trusted it goes straight to the close attempt:
  // the caller asserts ownership, so no further confirmation is needed for a graceful close.
  const refused = await tool().execute({ action: 'close', pid: 999999 }, {})
  assert.equal(refused.reason, 'not-an-editor')
  const trusted = await tool().execute({ action: 'close', pid: 999999, trusted: true }, {})
  assert.notEqual(trusted.reason, 'not-an-editor', 'trusted skips the pid-ownership gate')
  assert.equal(trusted.trusted, true)
  assert.equal(trusted.forced, false, 'trusted alone never force-kills')
  ok('trusted:true skips the pid check but never force-kills')
}

// 9) the description makes the graceful-first contract explicit
{
  assert.match(tool().description, /graceful WM_CLOSE/i)
  assert.match(tool().description, /force:true/)
  assert.match(tool().description, /trusted:true/)
  ok('the description states WM_CLOSE first, force as opt-in and trusted as the ownership assertion')
}

console.log(`\n${checks} checks passed`)
