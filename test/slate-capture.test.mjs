/**
 * Frame-bound verification: content hash, one issue shape, and an auditable record.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  pixelHash, describeFrame, normalizeIssue, bindVerification, auditRecords,
  buildCaptureSpec, auditDir,
} from '../src/lib/slate-capture.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const root = mkdtempSync(join(tmpdir(), 'ue-frame-test-'))
const project = join(root, 'P')
mkdirSync(join(project, 'Saved', 'AgentScratch', 'slate-capture'), { recursive: true })
const pngPath = join(project, 'Saved', 'AgentScratch', 'slate-capture', 'S.png')
writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9, 9]))

// 1) the hash is content-addressed
{
  const a = pixelHash(Buffer.from('one'))
  const b = pixelHash(Buffer.from('one'))
  const c = pixelHash(Buffer.from('two'))
  assert.equal(a, b)
  assert.notEqual(a, c)
  assert.match(a, /^sha256:[0-9a-f]{64}$/)
  ok('the frame hash is a sha256 of the bytes')
}

// 2) a frame records where it is and what it is
{
  const frame = describeFrame({ projectDir: project, pngPath, width: 1280, height: 720 })
  assert.equal(frame.png, 'Saved/AgentScratch/slate-capture/S.png')
  assert.equal(frame.bytes, 7)
  assert.equal(frame.width, 1280)
  assert.match(frame.hash, /^sha256:/)
  assert.ok(frame.capturedAt.includes('T'))
  ok('a frame reference carries path, hash, size and time')
}

// 3) a deterministic issue and a prose issue normalise to the same four fields
{
  const deterministic = normalizeIssue({
    severity: 'error', widgetPath: 'Root/VerticalBox[0]', property: 'desiredWidth',
    expected: 30, actual: 40, rule: 'no-clipping', suggestion: 'widen the slot',
  })
  assert.equal(deterministic.widgetHint, 'Root/VerticalBox[0]')
  assert.match(deterministic.observation, /expected 30, actual 40/)
  assert.equal(deterministic.suggestedFix, 'widen the slot')

  const vision = normalizeIssue({
    severity: 'warning', widgetHint: 'header row',
    observation: 'the header is centred over a left-aligned list',
    suggestedFix: 'left-align the header', rule: 'vision',
  })
  assert.equal(vision.widgetHint, 'header row')
  assert.equal(vision.observation, 'the header is centred over a left-aligned list')
  // Same keys, so a consumer does not branch on the producer.
  assert.deepEqual(Object.keys(deterministic).sort(), Object.keys(vision).sort())
  ok('both producers yield the same issue shape')
}

// 4) an issue with no observation still says so rather than being empty
{
  const empty = normalizeIssue({ severity: 'error' })
  assert.equal(empty.widgetHint, '(unknown widget)')
  assert.equal(empty.observation, '(no observation recorded)')
  assert.equal(empty.rule, 'unspecified')
  ok('a bare issue is filled in, not left blank')
}

// 5) a record is bound to its frame and stored
{
  const frame = describeFrame({ projectDir: project, pngPath })
  const { record, file } = bindVerification({
    projectDir: project,
    frame,
    issues: [{ severity: 'error', widgetPath: 'A', property: 'p', expected: 1, actual: 2, rule: 'r', suggestion: 's' }],
    assertions: ['no-clipping'],
    note: 'first run',
  })
  assert.equal(record.verdict, 'fail')
  assert.equal(record.frame.hash, frame.hash)
  assert.equal(record.issues[0].frameHash, frame.hash, 'each issue names the frame it came from')
  assert.ok(existsSync(file))
  assert.ok(recordFileInside(file, project))
  ok('the record is bound to the frame hash and written under the project')
}

/**
 * @param {string} file
 * @param {string} projectDir
 * @returns {boolean}
 */
function recordFileInside(file, projectDir) {
  return file.replace(/\\/g, '/').toLowerCase().startsWith(projectDir.replace(/\\/g, '/').toLowerCase())
}

// 6) a clean run is a pass, and still records the frame
{
  const frame = describeFrame({ projectDir: project, pngPath })
  const { record } = bindVerification({ projectDir: project, frame, issues: [] })
  assert.equal(record.verdict, 'pass')
  assert.equal(record.issues.length, 0)
  assert.equal(record.frame.hash, frame.hash)
  ok('a pass is still bound to a frame')
}

// 7) the audit reads records newest first and can filter by frame
{
  const records = auditRecords({ projectDir: project })
  assert.ok(records.length >= 2)
  const frame = describeFrame({ projectDir: project, pngPath })
  const byFrame = auditRecords({ projectDir: project, frameHash: frame.hash })
  assert.equal(byFrame.length, records.length, 'both records came from this frame')
  const none = auditRecords({ projectDir: project, frameHash: 'sha256:deadbeef' })
  assert.equal(none.length, 0)
  ok('the audit lists records and filters by frame hash')
}

// 8) a changed frame is a different frame
{
  const before = describeFrame({ projectDir: project, pngPath })
  writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 1, 1]))
  const after = describeFrame({ projectDir: project, pngPath })
  assert.notEqual(before.hash, after.hash, 'different pixels are a different frame')
  ok('a re-captured frame gets a new hash')
}

// 9) the generated capture spec asserts readiness instead of sleeping
{
  const spec = buildCaptureSpec({ widgetClass: 'SPanel', spawner: 'SNew(SPanel).Arg(1)' })
  assert.match(spec, /FSlateApplication::IsInitialized/)
  assert.match(spec, /ForceRedrawWindow/, 'readiness is forced, not awaited')
  assert.ok(!/Sleep|FPlatformProcess::Sleep/.test(spec), 'no sleep-based readiness')
  assert.match(spec, /TakeScreenshot/, 'uses the verified capture call')
  // The buffer is BGRA and FColor already is, so the view is built from FColor directly; the
  // format is stated for the reader rather than spelled as an ERawImageFormat argument.
  assert.match(spec, /FImageView View\(Bitmap\.GetData\(\), Size\.X, Size\.Y\)/,
    'the view is built from the FColor array the engine says is BGRA')
  assert.match(spec, /BGRA/, 'the buffer format is stated')
  assert.match(spec, /GetDesiredSize/, 'asserts the widget measured before trusting the frame')
  assert.match(spec, /SNew\(SPanel\)\.Arg\(1\)/, 'the caller spawner is used')
  ok('the capture spec asserts readiness and declares BGRA')
}

// 10) a failed precondition writes a reason, not a black image
{
  const spec = buildCaptureSpec({ widgetClass: 'SPanel' })
  assert.match(spec, /WriteCaptureStatus/, 'failures are reported')
  assert.match(spec, /AddError/)
  ok('the spec reports why a capture failed')
}

// 11) the audit directory is scratch, not project state
{
  assert.match(auditDir(project).replace(/\\/g, '/'), /Saved\/AgentScratch\/slate-verifications$/)
  ok('records live in the git-ignored scratch area')
}

// 12) a frame of one colour is refused: a capture can "succeed" and show nothing
{
  const spec = buildCaptureSpec({ widgetClass: 'SPanel' })
  assert.match(spec, /bUniform/, 'a single-colour frame is detected')
  assert.match(spec, /nullrhi/, 'the reason names the likely cause')
  // The guard must run before the PNG is written, or a black file survives a failed check.
  const guardAt = spec.indexOf('bUniform')
  const writeAt = spec.indexOf('SaveArrayToFile')
  assert.ok(guardAt > 0 && writeAt > guardAt, 'the check precedes writing the file')
  ok('a single-colour frame is refused before the PNG is written')
}

rmSync(root, { recursive: true, force: true })
console.log(`\n${checks} checks passed`)
