/**
 * Self-test for the compile/session core, runnable without a DSH host.
 * Verifies lock serialization, diagnostic parsing, DLL-lock detection and
 * process lifecycle. Exits non-zero on the first failed assertion.
 *
 * Usage: node test/selftest.mjs [--with-unreal]
 */
import assert from 'node:assert/strict'
import { parseCompileOutput, decideBuildSuccess, groupDiagnostics } from '../src/lib/compile-parser.js'
import { looksLikeDllLock, lockedFileFrom, describeLock } from '../src/lib/dll-lock.js'
import { runProcess, listProcesses } from '../src/lib/process.js'
import { EngineGate } from '../src/lib/gate.js'
import { resolveEngineLayout, inspectUproject, readEngineAssociation } from '../src/lib/engine.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

console.log('gate: one exclusive lease per engine')
{
  // The lock unit is the engine, not a module: UBT is single-instance per engine and
  // a build compiles every module of its target, so module-level parallelism cannot
  // be promised. This asserts the honest contract instead.
  const gate = new EngineGate()
  const events = []
  const t0 = Date.now()
  const job = (engine, name, ms) => gate.run({ engineRoot: engine, kind: 'build', label: name, waitMs: 5000 }, async () => {
    events.push(['start', name, Date.now() - t0])
    await sleep(ms)
    events.push(['end', name, Date.now() - t0])
  })
  await Promise.all([job('E:/UE_5.8', 'A1', 120), job('E:/UE_5.8', 'A2', 60), job('D:/UE_5.4', 'B1', 120)])

  const endA1 = events.find(([k, n]) => k === 'end' && n === 'A1')[2]
  const startA2 = events.find(([k, n]) => k === 'start' && n === 'A2')[2]
  assert.ok(startA2 >= endA1, 'two builds on one engine must not overlap')
  ok('same-engine builds serialize')

  const startB1 = events.find(([k, n]) => k === 'start' && n === 'B1')[2]
  assert.ok(startB1 < endA1, 'a different engine must start independently')
  ok('different engines run concurrently')
}

console.log('parser: CRLF output is not silently dropped')
{
  // UBT writes CRLF on Windows; a trailing carriage return used to defeat every
  // end-anchored pattern, so real errors vanished while the build reported failure.
  const crlf = [
    'C:\\p\\A.cpp(5,2): error C2065: x',
    'E:\\p\\X.uhtmanifest(1): Error: Two headers with the same name',
  ].join('\r\n') + '\r\n'
  const parsed = parseCompileOutput(crlf)
  assert.equal(parsed.counts.error, 2, 'CRLF-terminated diagnostics must still parse')
  ok('CRLF line endings do not hide diagnostics')
}

console.log('grouping: cascading errors collapse to causes')
{
  const parsed = parseCompileOutput([
    'C:\\p\\A.cpp(1,1): error C2065: \'x\': undeclared identifier',
    'C:\\p\\A.cpp(2,1): error C2065: \'y\': undeclared identifier',
    'C:\\p\\A.cpp(3,1): error C2065: \'z\': undeclared identifier',
    'C:\\p\\B.cpp(9,1): error C2011: \'Foo\': class type redefinition',
    'E:\\p\\x.uhtmanifest(1): Error: Two headers with the same name is not allowed. \'a.h\' conflicts with \'b.h\'',
  ].join('\n'))
  const groups = groupDiagnostics(parsed.errors)
  const kinds = groups.map((g) => g.kind)
  assert.ok(kinds.includes('undeclared-identifier'), 'undeclared identifiers grouped')
  assert.ok(kinds.includes('duplicate-definition'), 'redefinitions grouped')
  assert.ok(kinds.includes('uht-duplicate-header'), 'UHT conflict grouped')
  const undeclared = groups.find((g) => g.kind === 'undeclared-identifier')
  assert.equal(undeclared.count, 3, 'three undeclared errors share one cause')
  ok(`collapsed ${parsed.errors.length} errors into ${groups.length} causes`)
}

console.log('dll lock: detection and guidance')
{
  const text = "LINK : fatal error LNK1104: cannot open file 'E:\\p\\Binaries\\UnrealEditor-X.dll'"
  assert.equal(looksLikeDllLock(text), true)
  const file = lockedFileFrom(text)
  assert.ok(file && file.endsWith('.dll'))
  const info = describeLock({ file, liveCoding: false })
  assert.match(info.hint, /editor/i)
  ok(`named held file and next action: ${file}`)
  assert.equal(looksLikeDllLock('error C2065: undeclared'), false)
  ok('source errors are not mistaken for locks')
}

console.log('process: exit codes, output, timeout kill')
{
  const isWin = process.platform === 'win32'
  const probe = isWin ? 'C:/Windows/System32/where.exe' : '/usr/bin/env'
  const a = await runProcess({ file: probe, args: isWin ? ['node'] : ['node'], cwd: process.cwd(), timeoutSeconds: 20 })
  assert.equal(a.exitCode, 0, 'probe should exit 0')
  assert.equal(a.timedOut, false)
  ok('natural exit reported exitCode and timedOut')

  if (isWin) {
    const b = await runProcess({ file: 'C:/Program Files/nodejs/node.exe', args: ['-e', 'process.exit(3)'], cwd: process.cwd(), timeoutSeconds: 20 })
    assert.equal(b.exitCode, 3)
    assert.equal(b.success, false)
    ok('non-zero exit code preserved (3)')
  }

  const slowFile = isWin ? 'C:/Windows/System32/ping.exe' : '/usr/bin/sleep'
  const slowArgs = isWin ? ['-n', '30', '127.0.0.1'] : ['30']
  const c = await runProcess({ file: slowFile, args: slowArgs, cwd: process.cwd(), timeoutSeconds: 2 })
  assert.equal(c.timedOut, true, 'deadline must report timedOut')
  assert.ok(c.durationMs < 20000, 'must not wait for natural exit')
  ok(`timeout killed after ${c.durationMs}ms`)

  const image = isWin ? 'PING.EXE' : 'sleep'
  const survivors = await listProcesses(image)
  assert.equal(survivors.length, 0, 'no surviving process may remain')
  ok('verified no residual process')
}

if (process.argv.includes('--with-unreal')) {
  console.log('engine: resolution from a real .uproject')
  const up = process.env.UE_SELFTEST_UPROJECT
  assert.ok(up, 'set UE_SELFTEST_UPROJECT to a .uproject path for --with-unreal')
  const project = inspectUproject(up)
  const layout = resolveEngineLayout({ engineAssociation: readEngineAssociation(project.absolute) })
  assert.ok(layout.editorCmd.endsWith('UnrealEditor-Cmd.exe') || layout.editorCmd.endsWith('UnrealEditor-Cmd'))
  ok(`resolved engine via ${layout.source}: ${layout.engineRoot}`)
}

console.log(`\n${checks} checks passed`)
