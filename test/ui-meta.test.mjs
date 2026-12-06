/**
 * Card metadata: the four visual states, and the distinction between a timeout and a crash.
 */
import assert from 'node:assert/strict'
import { compileMeta, editorSessionMeta, classifyCompile, nextAction } from '../src/lib/ui-meta.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const empty = { mine: [], others: [], unowned: [] }
const base = { success: true, exitCode: 0, timedOut: false, durationMs: 1000, attempts: 1 }

// 1) a clean build is ok
{
  const meta = compileMeta({ ...base, attribution: empty, errors: [] })
  assert.equal(meta.status, 'ok')
  assert.equal(meta.kind, 'ue-compile')
  assert.equal(nextAction('ue-compile', meta), '')
  ok('a clean build reports ok and needs no action')
}

// 2) a build that only succeeded on a retry is distinct from a clean one
{
  const meta = compileMeta({ ...base, attempts: 3, attribution: empty, errors: [] })
  assert.equal(meta.status, 'recovered', 'a retry is visible, not hidden behind a plain success')
  ok('a retried success reports recovered')
}

// 3) errors caused only by another session are informational, not a failure of mine
{
  const meta = compileMeta({
    ...base, success: false, exitCode: 6,
    attribution: { mine: [], others: [{ owner: 'sess-B' }, { owner: 'sess-B' }], unowned: [] },
    errors: [],
  })
  assert.equal(meta.status, 'others', 'nothing of mine is broken, so this is not my failure')
  assert.deepEqual(meta.attribution.owners, [{ owner: 'sess-B', count: 2 }])
  assert.match(nextAction('ue-compile', meta), /sess-B/)
  ok('errors owned by another session report as informational, with the owner named')
}

// 4) my own error outranks someone else's in the status
{
  const meta = compileMeta({
    ...base, success: false, exitCode: 6,
    attribution: { mine: [{}], others: [{ owner: 'sess-B' }], unowned: [] },
    errors: [],
  })
  assert.equal(meta.status, 'needs-action', 'I have work to do, regardless of whose else is broken')
  ok('my own error makes the status actionable even when another session also has one')
}

// 5) a timeout is a different state from a compile failure
{
  const meta = compileMeta({ ...base, success: false, exitCode: -1, timedOut: true, attribution: empty, errors: [] })
  assert.equal(meta.status, 'needs-action')
  assert.equal(meta.timedOut, true)
  assert.match(nextAction('ue-compile', meta), /timeoutSeconds/)
  ok('a build timeout points at the deadline')
}

// 6) diagnostics are bounded but the total is kept
{
  const errors = Array.from({ length: 40 }, (_, index) => ({
    file: 'A.cpp', line: index + 1, severity: 'error', message: `error ${index}`,
  }))
  const meta = compileMeta({ ...base, success: false, exitCode: 6, attribution: empty, errors })
  assert.equal(meta.errors.length, 12, 'the card carries a bounded slice')
  assert.equal(meta.errorTotal, 40, 'the total is not lost')
  ok('diagnostics are capped in meta while the total is preserved')
}

// 7) an editor timeout says the tree was killed
{
  const meta = editorSessionMeta({ success: false, exitCode: -1, timedOut: true, durationMs: 300000 })
  assert.equal(meta.status, 'needs-action')
  assert.equal(meta.timedOut, true)
  assert.equal(meta.crash, undefined)
  assert.match(nextAction('ue-editor-session', meta), /timeoutSeconds/)
  ok('an editor timeout is reported as a deadline problem')
}

// 8) a fatal crash is a different state with a different remedy
{
  const meta = editorSessionMeta({
    success: false, exitCode: 3, timedOut: false, durationMs: 9000,
    crash: { severity: 'fatal', kind: 'SEGV', message: 'access violation' },
  })
  assert.equal(meta.status, 'needs-action')
  assert.equal(meta.crash.severity, 'fatal')
  assert.match(nextAction('ue-editor-session', meta), /crash|崩溃/i)
  ok('a fatal crash points at the crash report, not the deadline')
}

// 9) an ensure is not promoted to a crash
{
  const meta = editorSessionMeta({
    success: false, exitCode: 3, timedOut: false, durationMs: 9000,
    crash: { severity: 'ensure', message: 'assertion' },
  })
  assert.equal(meta.crash.severity, 'ensure', 'a handled assertion is reported as such')
  ok('an ensure is kept distinct from a fatal crash')
}

// 10) classification is a pure function of counts
{
  assert.equal(classifyCompile({ success: true, timedOut: false, attempts: 1, mine: 0, others: 0, unowned: 0 }), 'ok')
  assert.equal(classifyCompile({ success: false, timedOut: false, attempts: 1, mine: 0, others: 1, unowned: 0 }), 'others')
  assert.equal(classifyCompile({ success: false, timedOut: false, attempts: 1, mine: 0, others: 1, unowned: 1 }), 'needs-action',
    'an unowned error is still something to look at')
  assert.equal(classifyCompile({ success: false, timedOut: false, attempts: 1, mine: 1, others: 0, unowned: 0 }), 'needs-action')
  ok('classification follows the counts, including the unowned case')
}

// 11) meta survives a JSON round trip: it is stored in the session log
{
  const meta = compileMeta({ ...base, success: false, exitCode: 6, attribution: empty, errors: [{ file: 'A.cpp', line: 1, severity: 'error', message: 'x' }] })
  assert.deepEqual(JSON.parse(JSON.stringify(meta)), meta)
  ok('card metadata is plain JSON, so it can be recorded and replayed')
}

console.log(`\n${checks} checks passed`)
