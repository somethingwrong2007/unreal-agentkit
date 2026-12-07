/**
 * The SLATE_ARGUMENT audit: a parameter the constructor forgets reads stack garbage.
 *
 * The macro expands to a bare member with no zero-initialisation, so `InArgs._X` is whatever was on
 * the stack. Adopted from a project that crashed on exactly this: a missed brush argument was stored
 * to a member and dereferenced as `FSlateBrush*`.
 */
import assert from 'node:assert/strict'
import { auditSlateArguments } from '../src/lib/slate.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const widget = (body) => `class SWidget : public SCompoundWidget {\npublic:\n${body}\n  SLATE_END_ARGS()\n};`

// 1) an initialised argument is not a finding
{
  const src = widget('  SLATE_BEGIN_ARGS(SWidget)\n    : _Title()\n  {}\n    SLATE_ARGUMENT(FText, Title)')
  assert.equal(auditSlateArguments(src, 'a.h').length, 0)
  ok('an argument the constructor initialises is not reported')
}

// 2) the crash shape: a missed value argument is risky
{
  const src = widget('  SLATE_BEGIN_ARGS(SWidget)\n    : _Title()\n  {}\n    SLATE_ARGUMENT(FText, Title)\n    SLATE_ARGUMENT(float, Padding)')
  const findings = auditSlateArguments(src, 'a.h')
  assert.equal(findings.length, 1)
  assert.equal(findings[0].arg, 'Padding')
  assert.equal(findings[0].risky, true)
  assert.match(findings[0].message, /does not initialise _Padding/)
  ok('a missed scalar argument is reported as risky')
}

// 3) an unrecognised project struct is a finding but not a risky one
{
  const src = widget('  SLATE_BEGIN_ARGS(SWidget)\n  {}\n    SLATE_ARGUMENT(FMusicPlayerSnapshot, Snapshot)')
  const findings = auditSlateArguments(src, 'a.h')
  assert.equal(findings.length, 1)
  assert.equal(findings[0].risky, false, 'a project struct default-constructs; calling it dangerous cries wolf')
  ok('an omitted project struct is reported without claiming it is dangerous')
}

// 4) pointers and the value types where zero looks like an answer are risky
{
  const src = widget([
    '  SLATE_BEGIN_ARGS(SWidget)',
    '  {}',
    '    SLATE_ARGUMENT(UTexture2D*, Texture)',
    '    SLATE_ARGUMENT(bool, bSelected)',
    '    SLATE_ARGUMENT(FVector2D, Size)',
    '    SLATE_ARGUMENT(FText, Label)',
  ].join('\n'))
  const byArg = new Map(auditSlateArguments(src, 'a.h').map((f) => [f.arg, f]))
  assert.equal(byArg.get('Texture')?.risky, true)
  assert.equal(byArg.get('bSelected')?.risky, true)
  assert.equal(byArg.get('Size')?.risky, true)
  assert.equal(byArg.get('Label')?.risky, false)
  ok('a raw pointer, a bool and a value type are risky while FText is not')
}

// 5) the initialiser list is parsed across lines, with braces and commas
{
  const src = widget([
    '  SLATE_BEGIN_ARGS(SWidget)',
    '    : _Title()',
    '    , _Padding(4.f)',
    '    , _bSelected(false)',
    '  {}',
    '    SLATE_ARGUMENT(FText, Title)',
    '    SLATE_ARGUMENT(float, Padding)',
    '    SLATE_ARGUMENT(bool, bSelected)',
  ].join('\n'))
  assert.equal(auditSlateArguments(src, 'a.h').length, 0)
  ok('a multi-line initialiser list is read correctly')
}

// 6) a commented-out initialiser does not count as initialising
{
  const src = widget([
    '  SLATE_BEGIN_ARGS(SWidget)',
    '    : _Title()',
    '    // , _Padding(4.f)',
    '  {}',
    '    SLATE_ARGUMENT(FText, Title)',
    '    SLATE_ARGUMENT(float, Padding)',
  ].join('\n'))
  const findings = auditSlateArguments(src, 'a.h')
  assert.equal(findings.length, 1)
  assert.equal(findings[0].arg, 'Padding', 'a comment must not satisfy the initialiser list')
  ok('a commented initialiser does not hide a missing one')
}

// 7) a file with no SLATE_BEGIN_ARGS is not an error
{
  assert.deepEqual(auditSlateArguments('int main() { return 0; }', 'x.cpp'), [])
  assert.deepEqual(auditSlateArguments('', 'x.h'), [])
  ok('a file without widgets yields no findings')
}

// 8) the line number points at the argument, not the widget
{
  const src = [
    'class SWidget {',
    'public:',
    '  SLATE_BEGIN_ARGS(SWidget)',
    '  {}',
    '    SLATE_ARGUMENT(FText, Title)',
    '    SLATE_ARGUMENT(float, Padding)',
    '  SLATE_END_ARGS()',
    '};',
  ].join('\n')
  const findings = auditSlateArguments(src, 'a.h')
  // No initialiser list at all, so both arguments are findings; pick by name rather than by order.
  assert.equal(findings.find((f) => f.arg === 'Padding')?.line, 6)
  assert.equal(findings.find((f) => f.arg === 'Title')?.line, 5)
  ok('each finding points at its own uninitialised argument')
}

console.log(`\n${checks} checks passed`)
