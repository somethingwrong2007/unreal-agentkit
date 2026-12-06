/**
 * Engine lease tests.
 *
 * The contract these lock down is the one Unreal actually enforces: one exclusive
 * operation per engine at a time, because UBT is single-instance per engine and an
 * editor session holds the module DLLs. Nothing may claim module-level parallelism.
 */
import assert from 'node:assert/strict'
import { EngineGate, describeBusy, normalizeEngineKey } from '../src/lib/gate.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 1) two builds on one engine serialize
{
  const gate = new EngineGate()
  /** @type {string[]} */
  const events = []
  const job = (name, ms) => gate.run(
    { engineRoot: 'E:/UE_5.8', kind: 'build', label: name, waitMs: 5000 },
    async () => {
      events.push(`start ${name}`)
      await sleep(ms)
      events.push(`end ${name}`)
    },
  )
  await Promise.all([job('A', 120), job('B', 60)])
  assert.deepEqual(events, ['start A', 'end A', 'start B', 'end B'], 'same-engine builds must not overlap')
  ok('same-engine builds serialize in FIFO order')
}

// 2) a build and an editor session are mutually exclusive
{
  const gate = new EngineGate()
  /** @type {string[]} */
  const events = []
  const build = gate.run({ engineRoot: 'E:/UE_5.8', kind: 'build', label: 'compile', waitMs: 5000 }, async () => {
    events.push('build start')
    await sleep(120)
    events.push('build end')
  })
  const editor = gate.run({ engineRoot: 'E:/UE_5.8', kind: 'editor', label: 'commandlet', waitMs: 5000 }, async () => {
    events.push('editor start')
    await sleep(60)
    events.push('editor end')
  })
  await Promise.all([build, editor])
  assert.deepEqual(events, ['build start', 'build end', 'editor start', 'editor end'],
    'an editor session must wait for the build, not overlap it')
  ok('build and editor session are mutually exclusive on one engine')
}

// 3) different engines really do overlap
{
  const gate = new EngineGate()
  /** @type {string[]} */
  const events = []
  const job = (engine, name, ms) => gate.run(
    { engineRoot: engine, kind: 'build', label: name, waitMs: 5000 },
    async () => {
      events.push(`start ${name}`)
      await sleep(ms)
      events.push(`end ${name}`)
    },
  )
  await Promise.all([job('E:/UE_5.8', 'A', 120), job('D:/UE_5.4', 'B', 120)])
  assert.equal(events[0], 'start A')
  assert.equal(events[1], 'start B', 'different engines must start independently')
  ok('different engines overlap')
}

// 4) waitMs 0 fails immediately and names the holder
{
  const gate = new EngineGate()
  const held = gate.run({ engineRoot: 'E:/UE_5.8', kind: 'editor', label: 'python script', waitMs: 0 }, async () => {
    await sleep(200)
  })
  await sleep(20)

  const refused = await gate.run({ engineRoot: 'E:/UE_5.8', kind: 'build', label: 'compile', waitMs: 0 }, async () => {
    throw new Error('must not run')
  })
  assert.equal(refused.ok, false, 'a busy engine with waitMs 0 must refuse')
  assert.equal(refused.busy.kind, 'editor')
  assert.equal(refused.busy.label, 'python script')
  ok('waitMs 0 refuses immediately and names the holder')

  const text = describeBusy(refused.busy, 'the build')
  assert.match(text, /editor session/)
  assert.match(text, /waitSeconds/)
  ok('the busy message explains the conflict and the remedy')

  await held
}

// 5) a timeout must not leave a waiter that steals a later lease
{
  const gate = new EngineGate()
  const holder = gate.run({ engineRoot: 'E:/UE_5.8', kind: 'build', label: 'long', waitMs: 0 }, async () => {
    await sleep(150)
  })
  await sleep(10)

  const timedOut = await gate.run({ engineRoot: 'E:/UE_5.8', kind: 'build', label: 'impatient', waitMs: 30 }, async () => {
    throw new Error('must not run')
  })
  assert.equal(timedOut.ok, false)

  await holder
  // The aborted waiter must be gone: a fresh short wait should succeed at once.
  const later = await gate.run({ engineRoot: 'E:/UE_5.8', kind: 'build', label: 'next', waitMs: 10 }, async () => 'ran')
  assert.equal(later.ok, true, 'the timed-out waiter must not consume the lease later')
  assert.equal(later.value, 'ran')
  ok('a timed-out waiter is removed from the queue')
}

// 6) engine keys are case- and separator-insensitive
{
  assert.equal(normalizeEngineKey('E:/UE_5.8/'), normalizeEngineKey('e:\\ue_5.8'))
  const gate = new EngineGate()
  const a = gate.run({ engineRoot: 'E:/UE_5.8', kind: 'build', label: 'A', waitMs: 0 }, async () => sleep(100))
  await sleep(10)
  const b = await gate.run({ engineRoot: 'e:/ue_5.8/', kind: 'build', label: 'B', waitMs: 0 }, async () => 'no')
  assert.equal(b.ok, false, 'the same engine spelled differently is the same engine')
  await a
  ok('engine identity ignores case and trailing separators')
}

// 7) the queue drains and leaves no holder
{
  const gate = new EngineGate()
  await Promise.all([
    gate.run({ engineRoot: 'E:/X', kind: 'build', label: '1', waitMs: 1000 }, async () => sleep(20)),
    gate.run({ engineRoot: 'E:/X', kind: 'editor', label: '2', waitMs: 1000 }, async () => sleep(20)),
    gate.run({ engineRoot: 'E:/X', kind: 'build', label: '3', waitMs: 1000 }, async () => sleep(20)),
  ])
  assert.deepEqual(gate.snapshot(), [], 'no lease remains after all holders release')
  ok('the queue drains completely')
}

console.log(`\n${checks} checks passed`)
