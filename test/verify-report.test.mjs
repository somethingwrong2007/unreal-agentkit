/**
 * Automation report parsing: both JSON casings, both enum encodings, and the log
 * fallback. A report that cannot be parsed must not look like a passing run.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readAutomationReport, parseTestLog, normalizeState, stripBom } from '../src/lib/automation-report.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const root = mkdtempSync(join(tmpdir(), 'ue-verify-test-'))

// 1) lowercase-cased JSON, enum as name
{
  const dir = join(root, 'a'); mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'index.json'), JSON.stringify({
    succeeded: 1, failed: 1, notRun: 0, skipped: 0,
    tests: [
      { testDisplayName: 'Project.Combat.Damage', state: 'Success', duration: 1.5, errors: 0, warnings: 1, entries: [] },
      { testDisplayName: 'Project.Combat.Reload', state: 'Fail', duration: 0.5, errors: 1, warnings: 0,
        entries: [{ event: { type: 'Error', message: 'Expected 30 but got 0' } }] },
    ],
  }), 'utf8')
  const report = readAutomationReport(dir)
  assert.equal(report.parsed, true)
  assert.equal(report.succeeded, 1)
  assert.equal(report.failed, 1)
  assert.equal(report.tests.length, 2)
  assert.equal(report.tests[1].messages[0], 'error: Expected 30 but got 0')
  ok('lowercase JSON with enum names parses')
}

// 1b) a UTF-8 BOM must not defeat parsing
{
  // Unreal writes the report with ForceUTF8, which emits a BOM. Missing this made the
  // parser fall back to the log and lose every assertion message.
  const dir = join(root, 'bom'); mkdirSync(dir, { recursive: true })
  const payload = JSON.stringify({
    succeeded: 1, failed: 1,
    tests: [
      { testDisplayName: 'P.A', state: 'Success', errors: 0, warnings: 0, entries: [] },
      { testDisplayName: 'P.B', state: 'Fail', errors: 1, warnings: 0,
        entries: [{ event: { type: 'Error', message: 'boom' } }] },
    ],
  })
  writeFileSync(join(dir, 'index.json'), '\uFEFF' + payload, 'utf8')

  assert.equal(stripBom('\uFEFF{x}'), '{x}')
  const report = readAutomationReport(dir)
  assert.equal(report.source, 'report', 'a BOM-prefixed report must be parsed as the report')
  assert.equal(report.failed, 1)
  assert.equal(report.tests[1].messages[0], 'error: boom', 'assertion text survives')
  ok('a UTF-8 BOM does not defeat report parsing')
}

// 2) PascalCase JSON, enum as ordinal
{
  const dir = join(root, 'b'); mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'index.json'), JSON.stringify({
    Tests: [
      { TestDisplayName: 'Project.X', State: 3, Errors: 0, Warnings: 0, Entries: [] },
      { TestDisplayName: 'Project.Y', State: 2, Errors: 2, Warnings: 0, Entries: [] },
    ],
  }), 'utf8')
  const report = readAutomationReport(dir)
  assert.equal(report.succeeded, 1)
  assert.equal(report.failed, 1)
  ok('PascalCase JSON with enum ordinals parses')
}

// 3) an empty index is not a pass
{
  const dir = join(root, 'c'); mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'index.json'), JSON.stringify({ tests: [] }), 'utf8')
  const report = readAutomationReport(dir)
  assert.equal(report.tests.length, 0)
  assert.equal(report.parsed, false, 'an empty report is reported as unparsed, not as success')
  ok('an empty report does not masquerade as success')
}

// 4) missing report falls back to the log
{
  const log = [
    '[2026.01.01-00.00.00:000][  0]LogAutomationController: Display: Test Completed. Result={ Success } Name={ Project.A } Path={ Project.A }',
    '[2026.01.01-00.00.00:000][  0]LogAutomationController: Display: Test Completed. Result={ Fail } Name={ Project.B } Path={ Project.B }',
  ].join('\n')
  const report = readAutomationReport(join(root, 'missing'), log)
  assert.equal(report.source, 'log')
  assert.equal(report.succeeded, 1)
  assert.equal(report.failed, 1)
  ok('log fallback recovers pass/fail when the report is absent')
}

// 5) nothing anywhere stays unparsed
{
  const report = readAutomationReport(join(root, 'nothing'), 'log without results')
  assert.equal(report.parsed, false)
  assert.equal(report.tests.length, 0)
  ok('no report and no log yields no results, not a pass')
}

// 6) state normalisation accepts names, ordinals and junk
{
  assert.equal(normalizeState('Success'), 'Success')
  assert.equal(normalizeState(3), 'Success')
  assert.equal(normalizeState('2'), 'Fail')
  assert.equal(normalizeState('nonsense'), 'Unknown')
  ok('state normalisation is tolerant')
}

// 7) per-test files without an index
{
  const dir = join(root, 'd'); mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'Project.Solo.json'), JSON.stringify({
    testDisplayName: 'Project.Solo', state: 'Success', errors: 0, warnings: 0, entries: [],
  }), 'utf8')
  const report = readAutomationReport(dir)
  assert.equal(report.tests.length, 1)
  assert.equal(report.succeeded, 1)
  ok('per-test files are read when there is no index')
}

// 8) an unparsable index falls through instead of throwing
{
  const dir = join(root, 'e'); mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'index.json'), '{ this is not json', 'utf8')
  const report = readAutomationReport(dir, 'Test Completed. Result={ Fail } Name={ P }')
  assert.equal(report.source, 'log')
  assert.equal(report.failed, 1)
  ok('a corrupt index falls through to the log')
}

rmSync(root, { recursive: true, force: true })
console.log(`\n${checks} checks passed`)
