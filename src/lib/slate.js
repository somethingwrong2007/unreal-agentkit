/**
 * Slate scaffolding and static checks.
 *
 * Slate's errors are almost never logic errors. They are shape errors: a `SNew` result stored in a
 * `TSharedPtr` (a lifetime bug that compiles), a `ChildSlot[...]` with no `SNew` inside, a
 * `FillWidth(1)` where a float is required, a `Padding` with three arguments. An agent re-deriving
 * the idiom each time will produce some of these; a template that already has the shape right will
 * not.
 *
 * So this module does two things:
 * - **Scaffold** the four layouts that cover most panels, from a preset the caller names.
 * - **Check** the patterns that are wrong regardless of intent, before a compile.
 *
 * The facts in here are taken from the installed engine, not from memory: `SHorizontalBox::FSlot`
 * exposes `FillWidth(TAttribute<float>)` and `AutoWidth()`, `SVerticalBox::FSlot` exposes
 * `FillHeight(TAttribute<float>)` and `AutoHeight()`, and the shared setters are `HAlign`, `VAlign`,
 * `Padding`, `MinSize` and `MaxSize`
 * (`Engine/Source/Runtime/SlateCore/Public/Widgets/SBoxPanel.h`,
 * `.../Layout/BasicLayoutWidgetSlot.h`).
 *
 * @module unreal-agentkit/lib/slate
 */

// @ts-check

/** Layout presets this module can generate. */
export const SLATE_PRESETS = {
  vbox_list: 'A vertical stack: auto-sized rows over one row that takes the remaining height.',
  hbox_toolbar: 'A horizontal toolbar of auto-sized buttons with a flexible spacer.',
  bordered_group: 'A bordered, padded group wrapping a vertical stack.',
  scroll_panel: 'A scroll box whose content is a vertical stack that fills the width.',
  split_panel: 'Two panes in a resizable vertical splitter.',
}

/**
 * @typedef {object} ScaffoldResult
 * @property {string} header Header text.
 * @property {string} source Source text.
 * @property {string[]} notes What to fill in, and why the shape is what it is.
 */

/**
 * Generate a `SCompoundWidget` pair for a preset layout.
 *
 * @param {object} options
 * @param {string} options.className e.g. `SSettingsPanel`.
 * @param {keyof typeof SLATE_PRESETS} options.preset
 * @param {string} [options.module] For the doc comment only.
 * @param {{ label?: string, widget?: string }[]} [options.items] Child rows, for the list presets.
 * @returns {ScaffoldResult}
 */
export function scaffoldSlate(options) {
  const className = options.className
  const preset = options.preset
  /** @type {string[]} */
  const notes = []

  if (!/^S[A-Z]/.test(className)) {
    notes.push('a Slate widget name conventionally starts with S followed by a capital letter')
  }
  if (!(preset in SLATE_PRESETS)) {
    return {
      header: '',
      source: '',
      notes: [...notes, `unknown preset "${preset}"; use one of ${Object.keys(SLATE_PRESETS).join(', ')}`],
    }
  }

  const items = (options.items ?? []).filter((item) => typeof item === 'object')
  const body = renderPreset(preset, items, notes)
  const rootType = ROOT_TYPE[preset]

  // A member is only needed when the caller has to reach into the layout later; the presets that
  // own a scroll box or a splitter do, the plain stacks do not.
  const members = MEMBER_FOR_PRESET[preset]

  const header = [
    '#pragma once',
    '',
    '#include "CoreMinimal.h"',
    '#include "Widgets/SCompoundWidget.h"',
    '#include "Widgets/SBoxPanel.h"',
    ...ADDITIONAL_INCLUDES[preset].map((include) => `#include "${include}"`),
    '',
    '/**',
    ` * @brief TODO: describe ${className}`,
    ' */',
    `class ${className} : public SCompoundWidget`,
    '{',
    'public:',
    // SLATE_BEGIN_ARGS expands to `... FORCENOINLINE FArguments()` with no body, and
    // SLATE_END_ARGS closes the struct — so the constructor's `{}` is the caller's to write.
    // Omitting it is a C2143 at the closing brace, which is exactly what a compile caught.
    `\tSLATE_BEGIN_ARGS(${className})`,
    '\t{}',
    '\tSLATE_END_ARGS()',
    '',
    `\tvoid Construct(const FArguments& InArgs);`,
    // A `private:` with nothing under it is noise in a scaffold; only emit the section when it
    // actually holds the member the caller will need.
    ...(members === undefined ? [] : ['', 'private:', `\t${members}`]),
    '};',
    '',
  ].filter((line, index, all) => !(line === '' && all[index - 1] === '' && all[index - 2] === '')).join('\n')

  const source = [
    `#include "${className}.h"`,
    '',
    `void ${className}::Construct(const FArguments& InArgs)`,
    '{',
    ...body.split('\n').map((line) => (line.length === 0 ? line : `\t${line}`)),
    '}',
    '',
  ].join('\n')

  notes.push(`root widget is ${rootType}`)
  if (items.length === 0) {
    notes.push('no items were given, so the children are TODO placeholders')
  }

  return { header, source, notes }
}

/** Root widget type each preset builds. */
const ROOT_TYPE = {
  vbox_list: 'SVerticalBox',
  hbox_toolbar: 'SHorizontalBox',
  bordered_group: 'SBorder',
  scroll_panel: 'SScrollBox',
  split_panel: 'SSplitter',
}

/** A member needed when the layout has to be reached later. */
const MEMBER_FOR_PRESET = {
  vbox_list: undefined,
  hbox_toolbar: undefined,
  bordered_group: undefined,
  scroll_panel: 'TSharedPtr<SScrollBox> ScrollBox;',
  split_panel: 'TSharedPtr<SSplitter> Splitter;',
}

/** Includes beyond the box panel, per preset. */
const ADDITIONAL_INCLUDES = {
  vbox_list: ['Widgets/Text/STextBlock.h'],
  hbox_toolbar: ['Widgets/Input/SButton.h', 'Widgets/Text/STextBlock.h'],
  bordered_group: ['Widgets/Layout/SBorder.h', 'Widgets/Text/STextBlock.h'],
  scroll_panel: ['Widgets/Layout/SScrollBox.h', 'Widgets/Text/STextBlock.h'],
  split_panel: ['Widgets/Layout/SSplitter.h', 'Widgets/Text/STextBlock.h'],
}

/**
 * @param {string} preset
 * @param {{ label?: string, widget?: string }[]} items
 * @param {string[]} notes
 * @returns {string}
 */
function renderPreset(preset, items, notes) {
  const labels = items.length > 0
    ? items.map((item, index) => item.label ?? `Row ${index + 1}`)
    : ['TODO: first row', 'TODO: second row']

  switch (preset) {
    case 'hbox_toolbar':
      return [
        'ChildSlot',
        '[',
        '\tSNew(SHorizontalBox)',
        ...labels.map((label) => [
          '\t+ SHorizontalBox::Slot()',
          '\t\t.AutoWidth()',
          '\t\t.VAlign(VAlign_Center)',
          '\t\t.Padding(FMargin(4.0f, 0.0f))',
          '\t\t[',
          `\t\t\tSNew(SButton).Text(FText::FromString(TEXT("${escapeText(label)}")))`,
          '\t\t]',
        ].join('\n')),
        // A flexible spacer is what makes a toolbar's last item sit on the right.
        '\t+ SHorizontalBox::Slot()',
        '\t\t.FillWidth(1.0f)',
        '\t\t[',
        '\t\t\tshared::null_widget',
        '\t\t]',
        '];',
      ].join('\n')

    case 'bordered_group':
      return [
        'ChildSlot',
        '[',
        '\tSNew(SBorder)',
        '\t\t.BorderImage(FCoreStyle::Get().GetBrush("ToolPanel.GroupBorder"))',
        '\t\t.Padding(FMargin(8.0f))',
        '\t\t[',
        '\t\t\tSNew(SVerticalBox)',
        ...labels.map((label) => [
          '\t\t\t+ SVerticalBox::Slot()',
          '\t\t\t\t.AutoHeight()',
          '\t\t\t\t.Padding(FMargin(0.0f, 2.0f))',
          '\t\t\t\t[',
          `\t\t\t\t\tSNew(STextBlock).Text(FText::FromString(TEXT("${escapeText(label)}")))`,
          '\t\t\t\t]',
        ].join('\n')),
        '\t\t]',
        '];',
      ].join('\n')

    case 'scroll_panel':
      notes.push('SCROLL_BOX_ASSIGN: the scroll box is stored so a caller can scroll it later')
      return [
        'ChildSlot',
        '[',
        '\tSAssignNew(ScrollBox, SScrollBox)',
        ...labels.map((label) => [
          '\t+ SScrollBox::Slot()',
          '\t\t[',
          '\t\t\tSNew(SVerticalBox)',
          '\t\t\t+ SVerticalBox::Slot()',
          '\t\t\t\t.AutoHeight()',
          '\t\t\t\t.Padding(FMargin(4.0f))',
          '\t\t\t\t[',
          `\t\t\t\t\tSNew(STextBlock).Text(FText::FromString(TEXT("${escapeText(label)}")))`,
          '\t\t\t\t]',
          '\t\t]',
        ].join('\n')),
        '];',
      ].join('\n')

    case 'split_panel':
      notes.push('SPLITTER_ASSIGN: the splitter is stored so a caller can change the ratio later')
      return [
        'ChildSlot',
        '[',
        '\tSAssignNew(Splitter, SSplitter)',
        '\t+ SSplitter::Slot()',
        '\t\t.Value(0.3f)',
        '\t\t[',
        `\t\t\tSNew(STextBlock).Text(FText::FromString(TEXT("${escapeText(labels[0] ?? 'Left')}")))`,
        '\t\t]',
        '\t+ SSplitter::Slot()',
        '\t\t.Value(0.7f)',
        '\t\t[',
        `\t\t\tSNew(STextBlock).Text(FText::FromString(TEXT("${escapeText(labels[1] ?? 'Right')}")))`,
        '\t\t]',
        '];',
      ].join('\n')

    case 'vbox_list':
    default:
      return [
        'ChildSlot',
        '[',
        '\tSNew(SVerticalBox)',
        ...labels.map((label, index) => [
          '\t+ SVerticalBox::Slot()',
          index === 0 ? '\t\t.AutoHeight()' : '\t\t.AutoHeight()',
          '\t\t.Padding(FMargin(4.0f, 2.0f))',
          '\t\t[',
          `\t\t\tSNew(STextBlock).Text(FText::FromString(TEXT("${escapeText(label)}")))`,
          '\t\t]',
        ].join('\n')),
        // The last row takes the remaining height, which is what makes the list fill its panel.
        '\t+ SVerticalBox::Slot()',
        '\t\t.FillHeight(1.0f)',
        '\t\t[',
        '\t\t\tSNew(SSpacer)',
        '\t\t]',
        '];',
      ].join('\n')
  }
}

/**
 * @param {string} value
 * @returns {string}
 */
function escapeText(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/**
 * @typedef {object} SlateIssue
 * @property {string} rule
 * @property {'error'|'warning'} severity
 * @property {number} line
 * @property {string} pattern The offending text.
 * @property {string} suggestion
 */

/**
 * Static Slate pattern checks.
 *
 * These are the mistakes that compile or fail late with a message far from the cause. Each rule is
 * a local shape test, so no semantic analysis is needed — the same reason a lexical index answers a
 * navigation question well enough.
 *
 * `SAssignNew` writes to a member declared in the *header*, so a scan of the .cpp alone cannot
 * see it. Pass the header text as `declarations` when the two are being checked as a pair, or the
 * rule will report a false error on a correct widget.
 *
 * @param {string} text
 * @param {string} [file]
 * @param {{ declarations?: string }} [options]
 * @returns {SlateIssue[]}
 */
export function scanSlateSource(text, file, options) {
  void file
  const issues = []
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const declarationLines = (options?.declarations ?? '').replace(/\r\n/g, '\n').split('\n')

  /** @type {Map<string, string>} */
  const declaredWidgets = new Map()
  for (const line of [...declarationLines, ...lines]) {
    const match = /\bTSharedPtr<\s*([A-Za-z_]\w*)\s*>\s+([A-Za-z_]\w*)\s*[;=]/.exec(line)
    if (match !== null) declaredWidgets.set(match[2], match[1])
  }

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const lineNo = index + 1

    // 1. A SNew result stored in a TSharedPtr drops the reference that keeps the widget alive.
    const sharedPtrSNew = /\bTSharedPtr<\s*([A-Za-z_]\w*)\s*>\s+([A-Za-z_]\w*)\s*=\s*SNew\s*\(\s*\1\s*\)/.exec(line)
    if (sharedPtrSNew !== null) {
      issues.push({
        rule: 'snew-into-sharedptr',
        severity: 'warning',
        line: lineNo,
        pattern: line.trim(),
        suggestion: `SNew returns a TSharedRef. Declare ${sharedPtrSNew[2]} as TSharedRef<${sharedPtrSNew[1]}> if it is built here, `
          + 'or use SAssignNew for a TSharedPtr member.',
      })
    }

    // 2. SAssignNew needs a TSharedPtr that already exists as a member.
    for (const match of line.matchAll(/\bSAssignNew\s*\(\s*([A-Za-z_]\w*)\s*,/g)) {
      const name = match[1]
      if (declaredWidgets.has(name)) continue
      issues.push({
        rule: 'sassignnew-undeclared',
        severity: 'error',
        line: lineNo,
        pattern: `SAssignNew(${name}, ...)`,
        suggestion: `declare TSharedPtr<...> ${name}; in the class header, or ${name} will not compile as a member.`,
      })
    }

    // 3. ChildSlot[...] must contain a widget, and a widget comes from SNew or a member.
    if (/\bChildSlot\s*$/.test(line.trim()) || /\bChildSlot\s*\[\s*$/.test(line.trim())) {
      const next = (lines[index + 1] ?? '').trim()
      if (next.length > 0 && !/SNew\s*\(|SAssignNew\s*\(|[A-Za-z_]\w*\s*$/.test(next) && !next.startsWith('[')) {
        issues.push({
          rule: 'childslot-without-widget',
          severity: 'error',
          line: lineNo,
          pattern: line.trim(),
          suggestion: 'ChildSlot expects a widget; wrap the content in SNew(...) for this slot.',
        })
      }
    }

    // 4. FillWidth/FillHeight take TAttribute<float>; an integer literal is a conversion error.
    for (const match of line.matchAll(/\.(FillWidth|FillHeight)\s*\(\s*(-?\d+)\s*\)/g)) {
      issues.push({
        rule: 'fill-axis-argument-type',
        severity: 'error',
        line: lineNo,
        pattern: match[0],
        suggestion: `${match[1]} takes a float; write ${match[1]}(${match[2]}.0f).`,
      })
    }

    // 5. FillWidth only exists on a horizontal slot, FillHeight only on a vertical one.
    if (/SHorizontalBox::Slot\s*\(/.test(line) && /\.FillHeight\s*\(/.test(line)) {
      issues.push({
        rule: 'fill-axis-mismatch',
        severity: 'warning',
        line: lineNo,
        pattern: line.trim(),
        suggestion: 'a horizontal slot stretches with FillWidth; FillHeight belongs to SVerticalBox::Slot.',
      })
    }
    if (/SVerticalBox::Slot\s*\(/.test(line) && /\.FillWidth\s*\(/.test(line)) {
      issues.push({
        rule: 'fill-axis-mismatch',
        severity: 'warning',
        line: lineNo,
        pattern: line.trim(),
        suggestion: 'a vertical slot stretches with FillHeight; FillWidth belongs to SHorizontalBox::Slot.',
      })
    }

    // 6. Padding takes FMargin: one, two or four arguments — never three.
    for (const match of line.matchAll(/\.Padding\s*\(([^()]*)\)/g)) {
      const args = splitArguments(match[1])
      if (args.length === 3) {
        issues.push({
          rule: 'padding-arity',
          severity: 'error',
          line: lineNo,
          pattern: match[0],
          suggestion: 'FMargin takes one (uniform), two (horizontal, vertical) or four (left, top, right, bottom) values.',
        })
      }
      for (const arg of args) {
        const numeric = /^\s*(-?\d+(?:\.\d+)?)f?\s*$/.exec(arg)
        if (numeric === null) continue
        const value = Number(numeric[1])
        if (value < 0) {
          issues.push({
            rule: 'padding-negative',
            severity: 'warning',
            line: lineNo,
            pattern: match[0],
            suggestion: 'a negative margin pulls the child into its parent; check that this is intended.',
          })
        }
        if (value > 64) {
          issues.push({
            rule: 'padding-oversized',
            severity: 'warning',
            line: lineNo,
            pattern: match[0],
            suggestion: `${value} is a large margin for a panel; it usually means a value was passed in the wrong order or unit.`,
          })
        }
      }
    }
  }

  return issues
}

/**
 * @param {string} source
 * @returns {string[]}
 */
function splitArguments(source) {
  /** @type {string[]} */
  const out = []
  let depth = 0
  let current = ''
  for (const char of source) {
    if (char === '(' || char === '[' || char === '<') depth += 1
    if (char === ')' || char === ']' || char === '>') depth -= 1
    if (char === ',' && depth === 0) {
      out.push(current)
      current = ''
      continue
    }
    current += char
  }
  if (current.trim().length > 0) out.push(current)
  return out
}

/**
 * The slot API, stated once so a caller never has to recall it.
 *
 * Members are the ones the installed engine declares; each carries the type the argument
 * expression must produce, because a wrong type is the most common slot error.
 *
 * @returns {{ widget: string, slotType: string, axis: string, members: { name: string, argument: string, note: string }[] }[]}
 */
export function slateSlotReference() {
  /** Shared by every box slot: these come from the layout mixins. */
  const shared = [
    { name: 'HAlign', argument: 'EHorizontalAlignment', note: 'HAlign_Fill / HAlign_Center / HAlign_Left / HAlign_Right' },
    { name: 'VAlign', argument: 'EVerticalAlignment', note: 'VAlign_Fill / VAlign_Center / VAlign_Top / VAlign_Bottom' },
    { name: 'Padding', argument: 'FMargin', note: '1, 2 or 4 floats: uniform, (horizontal, vertical), or (left, top, right, bottom)' },
    { name: 'MinSize', argument: 'TAttribute<FVector2D>', note: 'the smallest size the child may have' },
    { name: 'MaxSize', argument: 'TAttribute<FVector2D>', note: 'the largest size the child may have' },
  ]

  return [
    {
      widget: 'SVerticalBox',
      slotType: 'SVerticalBox::FSlot',
      axis: 'vertical',
      members: [
        ...shared,
        { name: 'AutoHeight', argument: '(none)', note: 'the child sizes to its content' },
        { name: 'FillHeight', argument: 'TAttribute<float>', note: 'stretches; takes 1.0f, not 1' },
      ],
    },
    {
      widget: 'SHorizontalBox',
      slotType: 'SHorizontalBox::FSlot',
      axis: 'horizontal',
      members: [
        ...shared,
        { name: 'AutoWidth', argument: '(none)', note: 'the child sizes to its content' },
        { name: 'FillWidth', argument: 'TAttribute<float>', note: 'stretches; takes 1.0f, not 1' },
      ],
    },
    {
      widget: 'SScrollBox',
      slotType: 'SScrollBox::FSlot',
      axis: 'vertical',
      members: [
        { name: 'Padding', argument: 'FMargin', note: 'space around one scrolled child' },
        { name: 'HAlign', argument: 'EHorizontalAlignment', note: 'horizontal alignment of the child' },
      ],
    },
    {
      widget: 'SSplitter',
      slotType: 'SSplitter::FSlot',
      axis: 'horizontal',
      members: [
        { name: 'Value', argument: 'TAttribute<float>', note: 'fraction of the splitter this pane takes; 0.0f-1.0f' },
        { name: 'MinSize', argument: 'TAttribute<float>', note: 'smallest size for this pane' },
        { name: 'Resizable', argument: 'bool', note: 'whether the user can drag this pane' },
      ],
    },
  ]
}

/**
 * `SLATE_ARGUMENT` fields a widget's `FArguments` constructor forgets to initialise.
 *
 * The macro expands to a **bare member with no zero-initialisation**:
 *
 *     #define SLATE_PRIVATE_ARGUMENT_VARIABLE(Type, Name) Type _##Name;
 *
 * So a parameter left out of the constructor's initialiser list is whatever was on the stack, and the
 * header's `= nullptr` default never applies — `InArgs._X` reads garbage. A project hit this for real:
 * one brush argument was missed, the garbage was stored to a member, and `OnPaint` dereferenced a
 * code-segment address as `FSlateBrush*`.
 *
 * Types whose default construction is already deterministic (`FText`, `FString`, `TArray`,
 * `TSharedPtr`, delegates …) are safe to omit; scalars, enums, pointers and value types are not.
 * Findings carry `risky` so a caller can gate on the dangerous ones only.
 *
 * @param {string} text
 * @param {string} [file]
 * @returns {{ rule: string, file: string, line: number, widget: string, arg: string, type: string, risky: boolean, message: string }[]}
 */
export function auditSlateArguments(text, file = '(source)') {
  const cleaned = stripSlateComments(String(text ?? ''))
  /** @type {any[]} */
  const findings = []

  let cursor = 0
  for (;;) {
    const begin = /\bSLATE_BEGIN_ARGS\s*\(\s*([A-Za-z_]\w*)\s*\)/.exec(cleaned.slice(cursor))
    if (begin === null) break
    const widget = begin[1]
    const beginAt = cursor + begin.index
    const endMatch = /\bSLATE_END_ARGS\s*\(\s*\)/.exec(cleaned.slice(beginAt))
    if (endMatch === null) break
    const blockEnd = beginAt + endMatch.index + endMatch[0].length
    const block = cleaned.slice(beginAt, blockEnd)

    // The initialiser list lives between the macro's closing paren and the constructor body's `{`.
    const openParen = cleaned.indexOf('(', beginAt)
    const closeParen = matchSlateParen(cleaned, openParen)
    const initialised = new Set()
    if (closeParen > 0) {
      const tail = cleaned.slice(closeParen + 1, blockEnd)
      const brace = tail.indexOf('{')
      let initPart = brace === -1 ? '' : tail.slice(0, brace).trimStart()
      if (initPart.startsWith(':')) initPart = initPart.slice(1)
      for (const match of initPart.matchAll(/(?:^|,)\s*_([A-Za-z_]\w*)\s*[(\{]/g)) initialised.add(`_${match[1]}`)
    }

    for (const arg of block.matchAll(/\bSLATE_ARGUMENT\s*\(\s*([^,]+?)\s*,\s*([A-Za-z_]\w*)\s*\)/g)) {
      const type = arg[1].trim()
      const name = arg[2]
      if (initialised.has(`_${name}`)) continue
      const risky = isRiskySlateType(type)
      findings.push({
        rule: risky ? 'slate-argument-uninitialised' : 'slate-argument-uninitialised-safe',
        file,
        line: cleaned.slice(0, beginAt + arg.index).split('\n').length,
        widget,
        arg: name,
        type,
        risky,
        message: risky
          ? `${widget} declares SLATE_ARGUMENT(${type}, ${name}) but its FArguments constructor does not initialise _${name}. `
            + 'The macro leaves the member uninitialised, so a caller that omits it reads whatever was on the stack.'
          : `${widget} does not initialise _${name} (${type}); this type default-constructs to a defined value, so it is safe.`,
      })
    }
    cursor = blockEnd
  }

  return findings
}

/**
 * Whether an omitted argument of this type reads as garbage rather than a defined value.
 *
 * The judgement is deliberately **narrow**: a primitive or a raw pointer is definitely dangerous, and
 * a few value types make a zero look like a real answer. Everything else — a class, a struct, a
 * container, a delegate — default-constructs, and treating an unrecognised project struct as
 * dangerous produces a false alarm on code that is fine (a project type such as
 * `FMusicPlayerSnapshot` is one). A finding that cries wolf on safe code is worse than a narrower one
 * that only names the real hazard.
 *
 * @param {string} type
 * @returns {boolean}
 */
function isRiskySlateType(type) {
  const text = type.trim().replace(/\bconst\b/g, '').trim()
  if (text.includes('*')) return true
  if (/^(?:bool|char|wchar_t|TCHAR|float|double|int|int8|int16|int32|int64|uint8|uint16|uint32|uint64|SIZE_T|PTRINT|UPTRINT)$/.test(text)) return true
  // Value types where zero is a plausible-looking value rather than an obviously unset one.
  if (/^(?:FVector|FVector2D|FVector2f|FVector2Df|FVector4|FRotator|FLinearColor|FColor|FMargin|FDeprecateSlateVector2D)$/.test(text)) return true
  return false
}

/**
 * Remove `//` and block comments, keeping string literals intact so their contents are not mangled.
 *
 * @param {string} text
 * @returns {string}
 */
function stripSlateComments(text) {
  /** @type {string[]} */
  const out = []
  let index = 0
  let inString = false
  while (index < text.length) {
    const char = text[index]
    const next = text[index + 1]
    if (inString) {
      out.push(char)
      if (char === '\\') {
        out.push(next ?? '')
        index += 2
        continue
      }
      if (char === '"') inString = false
      index += 1
      continue
    }
    if (char === '"') {
      inString = true
      out.push(char)
      index += 1
      continue
    }
    if (char === '/' && next === '/') {
      while (index < text.length && text[index] !== '\n') index += 1
      continue
    }
    if (char === '/' && next === '*') {
      index += 2
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1
      index += 2
      continue
    }
    out.push(char)
    index += 1
  }
  return out.join('')
}

/**
 * The index of the paren closing the one at `start`, or -1.
 *
 * @param {string} text
 * @param {number} start
 * @returns {number}
 */
function matchSlateParen(text, start) {
  if (start < 0) return -1
  let depth = 0
  let inString = false
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (char === '\\') index += 1
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '(') depth += 1
    else if (char === ')') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}
