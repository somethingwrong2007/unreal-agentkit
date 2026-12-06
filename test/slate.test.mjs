/**
 * Slate: presets, static rules, prior-art indexing, and snapshot assertions.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  scaffoldSlate, scanSlateSource, slateSlotReference, SLATE_PRESETS,
} from '../src/lib/slate.js'
import { evaluateSnapshot, compareRuns, buildSnapshotSpec } from '../src/lib/slate-verify.js'
import { buildCppIndex } from '../src/lib/cpp-index.js'
import { searchSlatePriorArt } from '../src/lib/similar.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

// 1) every preset generates a widget that passes its own rules
{
  const names = Object.keys(SLATE_PRESETS)
  assert.ok(names.length >= 5)
  for (const preset of names) {
    const scaffold = scaffoldSlate({ className: 'SProbe', preset: /** @type {any} */ (preset) })
    assert.ok(scaffold.header.includes('class SProbe : public SCompoundWidget'), `${preset}: class declaration`)
    assert.ok(scaffold.header.includes('SLATE_BEGIN_ARGS(SProbe)'), `${preset}: argument block`)
    assert.ok(scaffold.source.includes('void SProbe::Construct(const FArguments& InArgs)'), `${preset}: Construct`)
    const issues = [
      ...scanSlateSource(scaffold.header),
      ...scanSlateSource(scaffold.source, undefined, { declarations: scaffold.header }),
    ].filter((issue) => issue.severity === 'error')
    assert.deepEqual(issues, [], `${preset}: a template must satisfy its own rules`)
  }
  ok(`${names.length} presets generate widgets that pass the static rules`)
}

// 2) FillHeight is a float; the generated code uses 1.0f
{
  const scaffold = scaffoldSlate({ className: 'SList', preset: 'vbox_list' })
  assert.match(scaffold.source, /FillHeight\(1\.0f\)/)
  assert.ok(!/FillHeight\(\s*1\s*\)/.test(scaffold.source))
  ok('generated stretch coefficients are floats')
}

// 3) a member is declared only where the layout needs one
{
  const plain = scaffoldSlate({ className: 'SPlain', preset: 'vbox_list' })
  assert.ok(!/private:/.test(plain.header), 'a plain stack needs no member')
  const scroll = scaffoldSlate({ className: 'SScroll', preset: 'scroll_panel' })
  assert.match(scroll.header, /private:\s*\n\s*TSharedPtr<SScrollBox> ScrollBox;/)
  ok('the member section appears only when the layout needs it')
}

// 4) a child row carries the labels it was given, escaped
{
  const scaffold = scaffoldSlate({ className: 'SList', preset: 'vbox_list', items: [{ label: 'A "quoted" row' }] })
  assert.ok(scaffold.source.includes('A \\"quoted\\" row'), 'the label is escaped for a C++ string')
  ok('item labels are escaped')
}

// 5) a SNew stored in a TSharedPtr is reported
{
  const issues = scanSlateSource('void S::Construct(const FArguments&)\n{\n  TSharedPtr<SVerticalBox> Box = SNew(SVerticalBox);\n}')
  const hit = issues.find((issue) => issue.rule === 'snew-into-sharedptr')
  assert.ok(hit !== undefined)
  assert.equal(hit.severity, 'warning')
  assert.match(hit.suggestion, /TSharedRef|SAssignNew/)
  ok('SNew into a TSharedPtr is reported')
}

// 6) SAssignNew without a declared member is an error
{
  const issues = scanSlateSource('void S::Construct(const FArguments&)\n{\n  SAssignNew(Missing, SButton);\n}')
  assert.equal(issues.find((issue) => issue.rule === 'sassignnew-undeclared')?.severity, 'error')
  ok('SAssignNew on an undeclared member is an error')
}

// 7) the same assignment passes when the header declares it
{
  const header = 'class S { TSharedPtr<SButton> Missing; };'
  const issues = scanSlateSource('void S::Construct(const FArguments&)\n{\n  SAssignNew(Missing, SButton);\n}', undefined, { declarations: header })
  assert.equal(issues.filter((issue) => issue.rule === 'sassignnew-undeclared').length, 0)
  ok('a declared member is accepted from the header context')
}

// 8) FillWidth with an integer literal is an error
{
  const issues = scanSlateSource('  + SVerticalBox::Slot().FillHeight(1)')
  const hit = issues.find((issue) => issue.rule === 'fill-axis-argument-type')
  assert.ok(hit !== undefined)
  assert.match(hit.suggestion, /1\.0f/)
  ok('an integer stretch coefficient is reported with the fix')
}

// 9) the axis mismatch is reported both ways
{
  const vertical = scanSlateSource('  + SVerticalBox::Slot().FillWidth(1.0f)')
  assert.ok(vertical.some((issue) => issue.rule === 'fill-axis-mismatch'))
  const horizontal = scanSlateSource('  + SHorizontalBox::Slot().FillHeight(1.0f)')
  assert.ok(horizontal.some((issue) => issue.rule === 'fill-axis-mismatch'))
  ok('a stretch on the wrong axis is reported in both directions')
}

// 10) Padding with three arguments is an error; one, two and four pass
{
  assert.ok(scanSlateSource('  .Padding(1.0f, 2.0f, 3.0f)').some((issue) => issue.rule === 'padding-arity'))
  for (const good of ['  .Padding(4.0f)', '  .Padding(4.0f, 2.0f)', '  .Padding(1.0f, 2.0f, 3.0f, 4.0f)']) {
    assert.equal(scanSlateSource(good).filter((issue) => issue.rule === 'padding-arity').length, 0, good.trim())
  }
  ok('padding arity accepts 1, 2 and 4 values and rejects 3')
}

// 11) negative and oversized padding are warnings, not errors
{
  const negative = scanSlateSource('  .Padding(-2.0f)').find((issue) => issue.rule === 'padding-negative')
  assert.equal(negative?.severity, 'warning')
  const huge = scanSlateSource('  .Padding(120.0f)').find((issue) => issue.rule === 'padding-oversized')
  assert.equal(huge?.severity, 'warning')
  ok('unusual padding values warn without blocking')
}

// 12) the slot reference carries argument types
{
  const reference = slateSlotReference()
  const vertical = reference.find((entry) => entry.widget === 'SVerticalBox')
  assert.ok(vertical.members.some((member) => member.name === 'FillHeight' && /float/.test(member.argument)))
  const horizontal = reference.find((entry) => entry.widget === 'SHorizontalBox')
  assert.ok(horizontal.members.some((member) => member.name === 'FillWidth'))
  assert.ok(!horizontal.members.some((member) => member.name === 'FillHeight'),
    'a horizontal slot does not offer FillHeight')
  ok('the slot reference states the real members and their argument types')
}

// 13) prior art is found by Slate vocabulary, and non-Slate `.Value(` is not mistaken for it
{
  const root = mkdtempSync(join(tmpdir(), 'ue-slate-test-'))
  const project = join(root, 'P')
  mkdirSync(join(project, 'Source', 'Game'), { recursive: true })
  writeFileSync(join(project, 'Source', 'Game', 'Settings.h'), [
    '#pragma once',
    '#include "Widgets/SCompoundWidget.h"',
    'class SSettingsPanel : public SCompoundWidget',
    '{',
    '\tTSharedPtr<SScrollBox> ScrollBox;',
    'public:',
    '\tvoid Construct(const FArguments& InArgs);',
    '};',
    'struct FSettings { int32 Value; };',
  ].join('\n'), 'utf8')
  writeFileSync(join(project, 'Source', 'Game', 'Settings.cpp'), [
    '#include "Settings.h"',
    'void SSettingsPanel::Construct(const FArguments& InArgs)',
    '{',
    '\tChildSlot',
    '\t[',
    '\t\tSAssignNew(ScrollBox, SScrollBox)',
    '\t\t+ SScrollBox::Slot()',
    '\t\t[',
    '\t\t\tSNew(SVerticalBox)',
    '\t\t\t+ SVerticalBox::Slot().AutoHeight()',
    '\t\t\t[',
    '\t\t\t\tSNew(STextBlock)',
    '\t\t\t]',
    '\t\t]',
    '\t];',
    '}',
    'void FSettings::SetValue(int32 In)',
    '{',
    '\tValue = In;',
    '}',
  ].join('\n'), 'utf8')

  const index = buildCppIndex({ projectDir: project })
  const slateFunctions = index.functions.filter((fn) => fn.slate !== undefined)
  assert.equal(slateFunctions.length, 1, 'only the Construct implementation constructs widgets')
  assert.equal(slateFunctions[0].name, 'Construct')
  assert.ok(slateFunctions[0].slate.widgets.includes('SScrollBox'))
  assert.ok(slateFunctions[0].slate.widgets.includes('SVerticalBox'))

  const prior = searchSlatePriorArt(index, { query: 'settings panel scroll' })
  assert.ok(prior.length > 0, 'prior art is found by layout vocabulary')
  assert.match(prior[0].unit.name, /SSettingsPanel/)
  ok(`Slate prior art found: ${prior[0].unit.name} (score ${prior[0].score})`)

  rmSync(root, { recursive: true, force: true })
}

// 14) clipping is an error with both numbers
{
  const result = evaluateSnapshot({
    snapshot: [{
      path: 'Root', type: 'SVerticalBox', desiredWidth: 100, desiredHeight: 100,
      children: [{ path: 'Root/0', type: 'STextBlock', desiredWidth: 200, desiredHeight: 20, availableWidth: 120, availableHeight: 20 }],
    }],
  })
  const clipping = result.issues.find((issue) => issue.rule === 'no-clipping')
  assert.ok(clipping !== undefined)
  assert.equal(clipping.severity, 'error')
  assert.equal(clipping.expected, 120)
  assert.equal(clipping.actual, 200)
  ok('clipping reports the space offered and the space wanted')
}

// 15) a collapsed ancestor makes its children inert
{
  const result = evaluateSnapshot({
    snapshot: [{
      path: 'Root', type: 'SVerticalBox', desiredWidth: 10, desiredHeight: 10,
      children: [{
        path: 'Root/0', type: 'SBorder', desiredWidth: 10, desiredHeight: 10, visibility: 'Collapsed',
        children: [{ path: 'Root/0/0', type: 'STextBlock', desiredWidth: 10, desiredHeight: 10, visibility: 'Visible' }],
      }],
    }],
  })
  assert.ok(result.issues.some((issue) => issue.rule === 'visibility-chain'))
  ok('a child under a Collapsed ancestor is reported')
}

// 16) assertion selection is honoured
{
  const snapshot = [{ path: 'Root', type: 'SVerticalBox', desiredWidth: 10, desiredHeight: 10, children: [] }]
  const only = evaluateSnapshot({ snapshot, assertions: ['no-clipping'] })
  assert.ok(only.issues.every((issue) => issue.rule === 'no-clipping'))
  ok('only the named assertions run')
}

// 17) an unchanged run is called out, not celebrated
{
  const issue = { widgetPath: 'A', property: 'desiredWidth', rule: 'no-clipping', severity: 'error' }
  const same = compareRuns({ before: [issue], after: [{ ...issue }] })
  assert.equal(same.fixed.length, 0)
  assert.equal(same.introduced.length, 0)
  assert.match(same.verdict, /did not change/)

  const improved = compareRuns({ before: [issue], after: [] })
  assert.equal(improved.fixed.length, 1)
  assert.match(improved.verdict, /1 fixed/)

  const worse = compareRuns({ before: [], after: [issue] })
  assert.equal(worse.introduced.length, 1)
  ok('compare distinguishes fixed, introduced and unchanged')
}

// 18) the generated spec names the widget and carries the spawner
{
  const spec = buildSnapshotSpec({ widgetClass: 'SPanel', spawner: 'SNew(SPanel).SomeArg(1)' })
  assert.match(spec, /IMPLEMENT_SIMPLE_AUTOMATION_TEST/)
  assert.match(spec, /SNew\(SPanel\)\.SomeArg\(1\)/)
  assert.match(spec, /#include "SPanel\.h"/)
  assert.match(spec, /GetDesiredSize/)
  ok('the generated spec is a real automation test with the caller spawner')
}

console.log(`\n${checks} checks passed`)
