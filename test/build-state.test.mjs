/**
 * `describeBuildState` — the answer to "is the DLL current?"
 *
 * An agent that cannot distinguish a rebuilt DLL from an up-to-date one deletes Binaries and
 * Intermediate to force a rebuild, discarding UBT's makefile state and making the next build slower.
 * Both states are safe; this makes that explicit and names clean:true as the only rebuild lever.
 */
import assert from 'node:assert/strict'
import { describeBuildState } from '../src/lib/compile-parser.js'
import { registerCompileTool } from '../src/tools/compile.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

// 1) a quiet success is up-to-date, and the DLL is declared current
{
  const r = describeBuildState('Result: Succeeded\nTotal execution time: 2.10 seconds', true)
  assert.equal(r.state, 'up-to-date')
  assert.match(r.hint, /DLLs are valid|up to date/)
  assert.match(r.hint, /do not delete/i)
  ok('a quiet success reports up-to-date and forbids deleting artifacts')
}

// 2) a link means the DLL was produced
{
  const r = describeBuildState('Linking UnrealEditor-Foo.dll\nResult: Succeeded', true)
  assert.equal(r.state, 'linked')
  assert.match(r.hint, /DLL is current/)
  ok('a link reports the linked state')
}

// 3) "Building <target>" means a rebuild happened
{
  const r = describeBuildState('Building FPVSkylineEditor...\nResult: Succeeded', true)
  assert.equal(r.state, 'rebuilt')
  ok('a Building line reports a rebuild')
}

// 4) an action count means real work happened, even without a Building line
{
  const r = describeBuildState('Building 3 actions...\nResult: Succeeded', true)
  assert.equal(r.state, 'rebuilt')
  ok('a non-zero action count reports a rebuild')
}

// 5) a failed build does not claim the DLL is current
{
  const r = describeBuildState("C:\\src\\A.cpp(12,3): error C2065: 'x': undeclared", false)
  assert.equal(r.state, 'failed')
  assert.match(r.hint, /fix the reported file and line/i)
  assert.match(r.hint, /do not delete/i)
  ok('a failed build still forbids deleting artifacts')
}

// 6) a failed build cannot be classified as up-to-date even with a quiet output
{
  const r = describeBuildState('Result: Failed (OtherCompilationError)', false)
  assert.equal(r.state, 'failed')
  ok('a failed result is never up-to-date')
}

// 7) a mixed log with a link wins over an earlier Building line
{
  const text = 'Building Foo...\n[1/3] Compile A.cpp\nLinking UnrealEditor-Foo.dll\nResult: Succeeded'
  assert.equal(describeBuildState(text, true).state, 'linked')
  ok('a link is the most specific state when both signals appear')
}

// 8) the tool's description carries the rule as well
{
  /** @type {Record<string, any>} */
  const tools = {}
  registerCompileTool({
    tools: { register: (t) => { tools[t.name] = t } },
    gate: { run: async (_opts, fn) => fn() },
  }, {})
  const description = tools.ue_compile.description ?? ''
  assert.match(description, /do not delete Binaries or Intermediate/i)
  assert.match(description, /clean:true/)
  ok('the tool description states the no-delete rule and the clean:true alternative')
}

console.log(`\n${checks} checks passed`)
