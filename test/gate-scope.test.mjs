/**
 * What the lease actually protects.
 *
 * The bug this covers: one lease per engine meant an editor session on one project blocked a
 * build of a different project, which the engine does not require. Two resources, not one.
 */
import assert from 'node:assert/strict'
import { EngineGate, describeBusy } from '../src/lib/gate.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const ENGINE = 'E:/Engines/UE_5.8'
const PROJECT_A = 'E:/Projects/A'
const PROJECT_B = 'E:/Projects/B'

/** Hold a lease open until released, and report what the caller saw. */
function hold(gate, options) {
  /** @type {() => void} */
  let release = () => {}
  const started = new Promise((resolve) => {
    void gate.run(options, async () => {
      await new Promise((done) => { release = done; resolve(undefined) })
      return 'held'
    })
  })
  return { started, release: () => release() }
}

// 1) an editor on A does not block a build of B
{
  const gate = new EngineGate()
  const editor = hold(gate, { engineRoot: ENGINE, projectDir: PROJECT_A, kind: 'editor', label: 'editor A' })
  await editor.started

  const build = await gate.run(
    { engineRoot: ENGINE, projectDir: PROJECT_B, kind: 'build', label: 'build B', waitMs: 0 },
    async () => 'built',
  )
  assert.equal(build.ok, true, 'a different project must build while A has an editor open')
  editor.release()
  ok('an editor on one project does not block a build of another')
}

// 2) an editor on A does block a build of A — the LNK1104 case
{
  const gate = new EngineGate()
  const editor = hold(gate, { engineRoot: ENGINE, projectDir: PROJECT_A, kind: 'editor', label: 'editor A' })
  await editor.started

  const build = await gate.run(
    { engineRoot: ENGINE, projectDir: PROJECT_A, kind: 'build', label: 'build A', waitMs: 0 },
    async () => 'built',
  )
  assert.equal(build.ok, false, 'the same project must not build while its editor holds the DLLs')
  assert.equal(build.resource, 'project', 'the project lease is what contended')
  assert.match(describeBusy(build.busy, 'the build', build.resource), /using this project/)
  editor.release()
  ok('an editor blocks a build of its own project, and says so')
}

// 3) two builds against one engine still serialize, across projects
{
  const gate = new EngineGate()
  const first = hold(gate, { engineRoot: ENGINE, projectDir: PROJECT_A, kind: 'build', label: 'build A' })
  await first.started

  const second = await gate.run(
    { engineRoot: ENGINE, projectDir: PROJECT_B, kind: 'build', label: 'build B', waitMs: 0 },
    async () => 'built',
  )
  assert.equal(second.ok, false, 'UBT is single-instance per engine, so builds must serialize')
  assert.equal(second.resource, 'engine')
  assert.match(describeBusy(second.busy, 'the build', second.resource), /single-instance per engine/)
  first.release()
  ok('two builds against one engine serialize even across projects')
}

// 4) a build releases both leases, so neither is left held
{
  const gate = new EngineGate()
  await gate.run({ engineRoot: ENGINE, projectDir: PROJECT_A, kind: 'build', label: 'build A' }, async () => 'built')
  assert.deepEqual(gate.snapshot(), [], 'no lease survives a completed build')

  // Both resources are free again.
  const editor = await gate.run({ engineRoot: ENGINE, projectDir: PROJECT_A, kind: 'editor', label: 'e', waitMs: 0 }, async () => 'ok')
  assert.equal(editor.ok, true)
  const other = await gate.run({ engineRoot: ENGINE, projectDir: PROJECT_B, kind: 'build', label: 'b', waitMs: 0 }, async () => 'ok')
  assert.equal(other.ok, true)
  ok('a completed build releases both leases')
}

// 5) an editor does not take the engine lease at all
{
  const gate = new EngineGate()
  const editor = hold(gate, { engineRoot: ENGINE, projectDir: PROJECT_A, kind: 'editor', label: 'editor A' })
  await editor.started
  const held = gate.snapshot().map((entry) => entry.resource)
  assert.deepEqual(held, [`project:${PROJECT_A.toLowerCase()}`], 'only the project is held')
  editor.release()
  ok('an editor holds the project lease and nothing else')
}

// 6) a blocked caller holds nothing while it waits
{
  const gate = new EngineGate()
  const editor = hold(gate, { engineRoot: ENGINE, projectDir: PROJECT_A, kind: 'editor', label: 'editor A' })
  await editor.started

  // Ask for A's build with a wait: it must block on the project without taking the engine.
  const waiting = gate.run(
    { engineRoot: ENGINE, projectDir: PROJECT_A, kind: 'build', label: 'build A', waitMs: 5000 },
    async () => 'built',
  )
  // While it waits, another project's build must still be able to take the engine.
  await new Promise((done) => setTimeout(done, 20))
  const other = await gate.run(
    { engineRoot: ENGINE, projectDir: PROJECT_B, kind: 'build', label: 'build B', waitMs: 0 },
    async () => 'built',
  )
  assert.equal(other.ok, true, 'a waiter must not be holding the engine')
  editor.release()
  assert.equal((await waiting).ok, true, 'the blocked build proceeds once the editor releases')
  ok('a blocked build holds no lease while waiting (project is taken before engine)')
}

// 7) the same resource spelled differently is one lease
{
  const gate = new EngineGate()
  const editor = hold(gate, { engineRoot: ENGINE, projectDir: 'E:\\Projects\\A\\', kind: 'editor', label: 'editor A' })
  await editor.started
  const build = await gate.run(
    { engineRoot: ENGINE, projectDir: 'e:/projects/a', kind: 'build', label: 'build A', waitMs: 0 },
    async () => 'built',
  )
  assert.equal(build.ok, false, 'backslashes, case and a trailing separator name the same project')
  editor.release()
  ok('path spelling does not create a second lease')
}

// 8) an editor found outside this plugin is identified by the project in its command line
{
  const { projectFromCommandLine } = await import('../src/lib/editor-processes.js')

  assert.equal(
    projectFromCommandLine('"C:\\UE\\UnrealEditor.exe" "D:\\My Proj\\Game.uproject" -game'),
    'D:\\My Proj\\Game.uproject',
    'a quoted path with spaces is the normal case',
  )
  assert.equal(
    projectFromCommandLine('UnrealEditor-Cmd.exe -project="D:\\P\\Game.uproject" -unattended'),
    'D:\\P\\Game.uproject',
  )
  assert.equal(projectFromCommandLine('UnrealEditor.exe D:\\P\\Game.uproject'), 'D:\\P\\Game.uproject')
  assert.equal(projectFromCommandLine('UnrealEditor.exe -silent'), undefined, 'no project named')

  ok('an editor is matched to its project from the command line')
}

console.log(`\n${checks} checks passed`)
