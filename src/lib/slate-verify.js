/**
 * Layout assertions over a resolved Slate tree.
 *
 * The expensive part of Slate work is checking the result: you open the editor, look at the panel,
 * guess whether the row is clipped, change something, and look again. That loop is minutes per
 * iteration and cannot be run by an agent at all.
 *
 * This module takes a **snapshot** — a tree of nodes with their resolved geometry — and evaluates
 * assertions over it. It is deliberately split from whatever produces the snapshot: the evaluation
 * is pure and testable, and the producer (a headless automation spec) can change without touching
 * the rules.
 *
 * ## What produces the snapshot
 *
 * Not `USlateInspectorToolset` — that type does not exist in UE 5.8; `SlateReflector` exposes only
 * navigation-event simulation. A project produces the tree with a small automation spec that
 * constructs the widget and walks it:
 *
 * ```cpp
 * TSharedRef<SWidget> Root = SNew(SMyPanel);
 * FSlateApplication::Get().AddWidget(Root);        // without a window, DesiredSize stays 0
 * const FGeometry& Geo = Root->GetTickSpaceGeometry();
 * // then read GetChildren(), each child's GetDesiredSize() and slot attributes
 * ```
 *
 * `buildSnapshotSpec` emits that spec. It has **not** been compiled against the engine here, so
 * treat it as a starting point to review, not as verified code.
 *
 * @module unreal-agentkit/lib/slate-verify
 */

// @ts-check

/**
 * @typedef {object} SnapshotNode
 * @property {string} path Stable path such as `Root/VerticalBox[0]#TextBlock`.
 * @property {string} type Slate type name.
 * @property {number} desiredWidth
 * @property {number} desiredHeight
 * @property {number} [availableWidth] Space the parent offered.
 * @property {number} [availableHeight]
 * @property {string} [visibility] `Visible`, `Collapsed`, `Hidden`, ...
 * @property {string[]} [slotMembers] Slot attributes applied, e.g. `FillWidth`, `AutoHeight`.
 * @property {SnapshotNode[]} [children]
 */

/**
 * @typedef {object} Issue
 * @property {string} widgetPath
 * @property {string} property
 * @property {any} expected
 * @property {any} actual
 * @property {'error'|'warning'} severity
 * @property {string} rule
 * @property {string} suggestion
 */

/** Assertion presets a caller can name instead of writing each one. */
export const ASSERTION_PRESETS = {
  'no-clipping': 'A child whose desired size exceeds the space its parent offered is being clipped.',
  'fill-pairing': 'FillWidth belongs to horizontal slots and FillHeight to vertical ones.',
  'padding-sane': 'No slot padding is negative or implausibly large.',
  'visibility-chain': 'A Collapsed ancestor means the child does not participate in layout.',
  'min-size': 'A text block narrower than its content will elide.',
}

/**
 * Flatten a snapshot tree into nodes with their ancestors.
 * @param {SnapshotNode[]|SnapshotNode} input
 * @returns {{ node: SnapshotNode, ancestors: SnapshotNode[] }[]}
 */
export function flattenSnapshot(input) {
  const roots = Array.isArray(input) ? input : [input]
  /** @type {{ node: SnapshotNode, ancestors: SnapshotNode[] }[]} */
  const out = []

  /** @param {SnapshotNode} node @param {SnapshotNode[]} ancestors */
  const walk = (node, ancestors) => {
    if (node === null || typeof node !== 'object') return
    out.push({ node, ancestors })
    for (const child of node.children ?? []) walk(child, [...ancestors, node])
  }
  for (const root of roots) walk(root, [])
  return out
}

/**
 * Evaluate the named assertions over a snapshot.
 *
 * @param {object} options
 * @param {SnapshotNode[]|SnapshotNode} options.snapshot
 * @param {string[]} [options.assertions] Preset names; all of them when omitted.
 * @param {number} [options.paddingLimit] Treat padding above this as suspicious.
 * @returns {{ issues: Issue[], checked: number, nodes: number }}
 */
export function evaluateSnapshot(options) {
  const names = options.assertions !== undefined && options.assertions.length > 0
    ? options.assertions
    : Object.keys(ASSERTION_PRESETS)
  const paddingLimit = options.paddingLimit ?? 64

  const flat = flattenSnapshot(options.snapshot)
  /** @type {Issue[]} */
  const issues = []
  let checked = 0

  const wanted = new Set(names)

  if (wanted.has('no-clipping')) {
    for (const { node } of flat) {
      if (node.availableWidth === undefined && node.availableHeight === undefined) continue
      checked += 1
      if (node.availableWidth !== undefined && node.desiredWidth > node.availableWidth + 0.5) {
        issues.push({
          widgetPath: node.path,
          property: 'desiredWidth',
          expected: node.availableWidth,
          actual: round(node.desiredWidth),
          severity: 'error',
          rule: 'no-clipping',
          suggestion: `${node.type} wants ${round(node.desiredWidth)} but has ${round(node.availableWidth)}. `
            + 'Give the slot a minimum size, or make the content smaller.',
        })
      }
      if (node.availableHeight !== undefined && node.desiredHeight > node.availableHeight + 0.5) {
        issues.push({
          widgetPath: node.path,
          property: 'desiredHeight',
          expected: node.availableHeight,
          actual: round(node.desiredHeight),
          severity: 'error',
          rule: 'no-clipping',
          suggestion: `${node.type} wants ${round(node.desiredHeight)} but has ${round(node.availableHeight)}. `
            + 'Put it in a scroll box, or let the slot size to its content with AutoHeight.',
        })
      }
    }
  }

  if (wanted.has('fill-pairing')) {
    for (const { node } of flat) {
      const members = node.slotMembers ?? []
      checked += 1
      // The parent's type decides the axis; the slot member must match it.
      const parent = node.path
      if (members.includes('FillWidth') && /VerticalBox/.test(parent)) {
        issues.push({
          widgetPath: node.path,
          property: 'slotMembers',
          expected: 'FillHeight',
          actual: 'FillWidth',
          severity: 'warning',
          rule: 'fill-pairing',
          suggestion: 'a vertical box stretches its children with FillHeight; FillWidth does nothing here.',
        })
      }
      if (members.includes('FillHeight') && /HorizontalBox/.test(parent)) {
        issues.push({
          widgetPath: node.path,
          property: 'slotMembers',
          expected: 'FillWidth',
          actual: 'FillHeight',
          severity: 'warning',
          rule: 'fill-pairing',
          suggestion: 'a horizontal box stretches its children with FillWidth; FillHeight does nothing here.',
        })
      }
    }
  }

  if (wanted.has('padding-sane')) {
    for (const { node } of flat) {
      const padding = /** @type {any} */ (node).padding
      if (padding === undefined) continue
      checked += 1
      const values = [padding.left, padding.top, padding.right, padding.bottom].filter((value) => typeof value === 'number')
      if (values.some((value) => value < 0)) {
        issues.push({
          widgetPath: node.path,
          property: 'padding',
          expected: '>= 0',
          actual: values.join(', '),
          severity: 'warning',
          rule: 'padding-sane',
          suggestion: 'a negative margin pulls the child out of its parent; confirm that is intended.',
        })
      }
      if (values.some((value) => value > paddingLimit)) {
        issues.push({
          widgetPath: node.path,
          property: 'padding',
          expected: `<= ${paddingLimit}`,
          actual: values.join(', '),
          severity: 'warning',
          rule: 'padding-sane',
          suggestion: 'an unusually large margin usually means the arguments are in the wrong order or unit.',
        })
      }
    }
  }

  if (wanted.has('visibility-chain')) {
    for (const { node, ancestors } of flat) {
      checked += 1
      const collapsed = ancestors.find((ancestor) => ancestor.visibility === 'Collapsed')
      if (collapsed !== undefined && node.visibility !== 'Collapsed') {
        issues.push({
          widgetPath: node.path,
          property: 'visibility',
          expected: 'Collapsed',
          actual: node.visibility ?? 'Visible',
          severity: 'warning',
          rule: 'visibility-chain',
          suggestion: `${collapsed.path} is Collapsed, so it takes no layout space; `
            + 'this child is built and ticked while never being shown.',
        })
      }
    }
  }

  if (wanted.has('min-size')) {
    for (const { node } of flat) {
      if (!/TextBlock/.test(node.type)) continue
      checked += 1
      if (node.desiredHeight <= 0) continue
      // A text block whose width is smaller than its height times a rough character aspect is at
      // risk of eliding; a precise threshold would need the font, which the snapshot does not carry.
      const threshold = node.desiredHeight * 2
      if (node.desiredWidth > 0 && node.desiredWidth < threshold) {
        issues.push({
          widgetPath: node.path,
          property: 'desiredWidth',
          expected: `>= ${round(threshold)}`,
          actual: round(node.desiredWidth),
          severity: 'warning',
          rule: 'min-size',
          suggestion: 'the space is narrower than the text needs; it will elide. Widen the slot or shorten the label.',
        })
      }
    }
  }

  return { issues, checked, nodes: flat.length }
}

/**
 * Compare two runs.
 *
 * The point is not the diff for its own sake: an edit that leaves the issue list identical did not
 * touch anything an assertion covers, which is the silence that hides "changed but not better".
 *
 * @param {object} input
 * @param {Issue[]} input.before
 * @param {Issue[]} input.after
 * @returns {{ fixed: Issue[], introduced: Issue[], unchanged: Issue[], verdict: string }}
 */
export function compareRuns(input) {
  const key = (issue) => `${issue.widgetPath}|${issue.property}|${issue.rule}`
  const beforeKeys = new Map(input.before.map((issue) => [key(issue), issue]))
  const afterKeys = new Map(input.after.map((issue) => [key(issue), issue]))

  const fixed = input.before.filter((issue) => !afterKeys.has(key(issue)))
  const introduced = input.after.filter((issue) => !beforeKeys.has(key(issue)))
  const unchanged = input.after.filter((issue) => beforeKeys.has(key(issue)))

  let verdict
  if (input.before.length === 0 && input.after.length === 0) {
    verdict = 'both runs are clean, so the edit was not exercising any clipped or mispaired layout'
  } else if (fixed.length === 0 && introduced.length === 0) {
    verdict = 'the issue list did not change: this edit did not affect anything the assertions cover'
  } else {
    verdict = `${fixed.length} fixed, ${introduced.length} introduced, ${unchanged.length} unchanged`
  }

  return { fixed, introduced, unchanged, verdict }
}

/**
 * Generate an automation spec that produces a snapshot.
 *
 * This is emitted for the project to compile; it is not compiled by the plugin. A Slate widget is
 * not a UObject, so a class cannot be built by name at runtime — the `spawner` expression must be
 * provided by the caller, which is the honest limit of a generic verifier.
 *
 * @param {object} options
 * @param {string} options.widgetClass
 * @param {string} [options.spawner] C++ expression producing a `TSharedRef<SWidget>`.
 * @param {string} [options.testName]
 * @param {number} [options.width]
 * @param {number} [options.height]
 * @returns {string}
 */
export function buildSnapshotSpec(options) {
  const name = options.testName ?? `SlateVerify_${options.widgetClass}`
  const spawner = options.spawner ?? `SNew(${options.widgetClass})`
  const width = options.width ?? 1280
  const height = options.height ?? 720

  return `// Generated by ue-code-pipeline for ${options.widgetClass}.
// Review before compiling: the spawner expression is the caller's, and the engine APIs used here
// are the ones the plugin could confirm exist (GetChildren / GetDesiredSize / GetVisibility).
#include "Misc/AutomationTest.h"
#include "Widgets/SCompoundWidget.h"
#include "Widgets/SBoxPanel.h"
#include "Rendering/SlateRenderer.h"
#include "Framework/Application/SlateApplication.h"
#include "${options.widgetClass}.h"

IMPLEMENT_SIMPLE_AUTOMATION_TEST(${name},
	"Project.Slate.Verify.${options.widgetClass}",
	EAutomationTestFlags::EditorContext | EAutomationTestFlags::ProductFilter)

namespace
{
	void EmitNode(const TSharedRef<SWidget>& Widget, const FString& Path, TArray<TSharedPtr<FJsonValue>>& Out)
	{
		const FVector2D Desired = Widget->GetDesiredSize();
		TSharedPtr<FJsonObject> Node = MakeShared<FJsonObject>();
		Node->SetStringField(TEXT("path"), Path);
		Node->SetStringField(TEXT("type"), Widget->GetTypeAsString());
		Node->SetNumberField(TEXT("desiredWidth"), Desired.X);
		Node->SetNumberField(TEXT("desiredHeight"), Desired.Y);
		Node->SetStringField(TEXT("visibility"), StaticEnum<ESlateVisibility>()->GetNameStringByValue(static_cast<int64>(Widget->GetVisibility())));

		TArray<TSharedPtr<FJsonValue>> Children;
		const FChildren* ChildList = Widget->GetChildren();
		for (int32 Index = 0; ChildList != nullptr && Index < ChildList->Num(); ++Index)
		{
			EmitNode(ChildList->GetChildAt(Index), FString::Printf(TEXT("%s/%d"), *Path, Index), Children);
		}
		Node->SetArrayField(TEXT("children"), Children);
		Out.Add(MakeShared<FJsonValueObject>(Node));
	}
}

bool ${name}::RunTest(const FString& Parameters)
{
	// Without a window the widget has no tick geometry, so sizes read as zero.
	TSharedRef<SWidget> Root = ${spawner};
	FSlateApplication::Get().AddWidget(Root);
	Root->SlatePrepass(1.0f);
	Root->Resize(FVector2D(${width}.0f, ${height}.0f));

	TArray<TSharedPtr<FJsonValue>> Nodes;
	EmitNode(Root, TEXT("Root"), Nodes);

	TSharedPtr<FJsonObject> Document = MakeShared<FJsonObject>();
	Document->SetArrayField(TEXT("nodes"), Nodes);
	FString Serialized;
	const TSharedRef<TJsonWriter<>> Writer = TJsonWriterFactory<>::Create(&Serialized);
	FJsonSerializer::Serialize(Document.ToSharedRef(), Writer);
	AddInfo(Serialized);
	return true;
}
`
}

/**
 * @param {number} value
 * @returns {number}
 */
function round(value) {
  return Math.round(value * 100) / 100
}