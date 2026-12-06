/**
 * Crash detection unit tests. No editor is launched: each case feeds synthetic
 * session facts, which is exactly what the detector consumes.
 */
import assert from 'node:assert/strict'
import { detectCrash } from '../src/lib/crash.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

// A clean exit is not a crash.
assert.equal(detectCrash({ exitCode: 0, timedOut: false, stdoutTail: 'all good', stderrTail: '' }), null)
ok('clean exit is not a crash')

// A timeout is this plugin killing the process, never a crash.
assert.equal(detectCrash({ exitCode: null, timedOut: true, stdoutTail: 'Fatal error: whatever', stderrTail: '' }), null)
ok('timeout is not reported as a crash')

// A critical-error log line is a crash even when the exit code looks ordinary.
const critical = detectCrash({
  exitCode: 1,
  timedOut: false,
  stdoutTail: 'LogWindows: Error: === Critical error: ===\nUnhandled Exception: EXCEPTION_ACCESS_VIOLATION',
  stderrTail: '',
})
assert.ok(critical !== null && critical.crashed === true)
assert.equal(critical.severity, 'crash')
assert.match(critical.message, /Critical error|Unhandled Exception/)
ok(`critical error detected: ${critical.kind}`)

// A Windows access-violation NTSTATUS is a crash with no log signature at all.
const nt = detectCrash({ exitCode: 3221225477, timedOut: false, stdoutTail: '', stderrTail: '' })
assert.ok(nt !== null && nt.crashed === true)
assert.equal(nt.kind, 'access-violation')
assert.match(nt.hint, /smaller scope/i)
ok('NTSTATUS access violation detected without a log line')

// An assertion is a crash and names the failed expression.
const assertion = detectCrash({
  exitCode: 1,
  timedOut: false,
  stdoutTail: 'Assertion failed: Index >= 0 && Index < Array.Num() [File: ...]',
  stderrTail: '',
})
assert.ok(assertion !== null && assertion.crashed === true)
assert.equal(assertion.kind, 'assertion')
ok('assertion detected')

// A stack overflow maps to its own kind with a batch-size hint.
const overflow = detectCrash({ exitCode: 3221225725, timedOut: false, stdoutTail: '', stderrTail: '' })
assert.equal(overflow.kind, 'stack-overflow')
assert.match(overflow.hint, /batch size/i)
ok('stack overflow detected')

console.log(`\n${checks} checks passed`)
