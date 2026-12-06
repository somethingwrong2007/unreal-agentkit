/**
 * Headless Slate capture, and the audit record that binds a verdict to a frame.
 *
 * A screenshot on its own is an album: it proves nothing about what was checked. The useful
 * artifact is a **frame** plus the issues read from that exact frame plus their content hash, so a
 * later reader can tell which image a "passed" conclusion came from.
 *
 * ## Verified against the installed engine
 *
 * | Fact | Source |
 * | --- | --- |
 * | `TakeScreenshot(TSharedRef<SWidget>, TArray<FColor>&, FIntVector&)` | `Slate/Public/Framework/Application/SlateApplication.h:1074` |
 * | The buffer format is BGRA | same header, doc comment |
 * | `ERGBFormat::BGRA` "is ERawImageFormat::BGRA8 and FColor" | `ImageWrapper/Public/IImageWrapper.h:84` |
 * | `ForceRedrawWindow(const TSharedRef<SWindow>&)` | `SlateApplication.h:1066` |
 * | `IImageWrapperModule::CompressImage(TArray64<uint8>&, EImageFormat, const FImageView&, int32)` | `ImageWrapper/Public/IImageWrapperModule.h:67` |
 *
 * The two facts that matter and are easy to get wrong: the buffer needs **no channel swap** when it
 * is declared as BGRA, and readiness is asserted by forcing a redraw rather than by sleeping.
 *
 * ## The readiness rule
 *
 * A screenshot taken before the widget has been laid out is a frame of the previous state or of
 * nothing. Waiting a fixed time is a guess. So the generated spec asserts preconditions it can
 * actually observe — Slate initialised, window shown, widget prepped and resized, desired size
 * non-zero — forces the redraw, and only then captures. If a precondition fails it writes the
 * reason instead of a black image.
 *
 * ## The generated C++ has not been compiled here
 *
 * Every API above was read from the installed engine, but the spec as a whole has not been through
 * a compiler. Treat it as reviewed-for-shape, not verified-for-build.
 *
 * @module unreal-agentkit/lib/slate-capture
 */

// @ts-check

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Where frame-bound verification records live: durable enough to audit, not part of the repo. */
export function auditDir(projectDir) {
  return join(projectDir, 'Saved', 'AgentScratch', 'slate-verifications')
}

/**
 * Content hash of a captured frame.
 *
 * This is what makes the record binding: an issue list means nothing without knowing which pixels it
 * was read from.
 *
 * @param {Buffer} buffer
 * @returns {string} `sha256:<hex>`
 */
export function pixelHash(buffer) {
  return `sha256:${createHash('sha256').update(buffer).digest('hex')}`
}

/**
 * @typedef {object} FrameRef
 * @property {string} png Project-relative PNG path.
 * @property {string} hash `sha256:...` of the PNG bytes.
 * @property {number} bytes
 * @property {number} [width]
 * @property {number} [height]
 * @property {string} capturedAt ISO timestamp.
 */

/**
 * Describe a captured PNG as a frame reference.
 *
 * @param {object} options
 * @param {string} options.projectDir
 * @param {string} options.pngPath Absolute or project-relative PNG path.
 * @param {number} [options.width]
 * @param {number} [options.height]
 * @returns {FrameRef}
 */
export function describeFrame(options) {
  const absolute = options.pngPath.startsWith(options.projectDir)
    ? options.pngPath
    : join(options.projectDir, options.pngPath)
  const buffer = readFileSync(absolute)
  const stat = statSync(absolute)
  return {
    png: relativePortable(options.projectDir, absolute),
    hash: pixelHash(buffer),
    bytes: stat.size,
    ...(options.width === undefined ? {} : { width: options.width }),
    ...(options.height === undefined ? {} : { height: options.height }),
    capturedAt: stat.mtime.toISOString(),
  }
}

/**
 * @typedef {object} UnifiedIssue
 * @property {'error'|'warning'|'info'} severity
 * @property {string} widgetHint Where to look: a widget path, or the closest thing a screen reader
 *   could point at.
 * @property {string} observation What was seen, in terms the reader can verify against the frame.
 * @property {string} suggestedFix What to change.
 * @property {string} rule Which check produced it.
 * @property {string} [frameHash] The frame this observation came from, when it came from an image.
 */

/**
 * Normalise an issue to one shape, whatever produced it.
 *
 * The deterministic checks carry expected/actual, and a vision read carries prose. Both become the
 * same four fields so a caller can consume them one way: `severity`, `widgetHint`, `observation`,
 * `suggestedFix`. The precise fields are kept alongside rather than discarded.
 *
 * @param {object} issue
 * @param {string} [frameHash]
 * @returns {UnifiedIssue}
 */
export function normalizeIssue(issue, frameHash) {
  const severity = issue.severity === 'error' || issue.severity === 'info' ? issue.severity : 'warning'

  // A deterministic issue states what it expected and what it got; that pair is the observation.
  const observation = issue.expected !== undefined || issue.actual !== undefined
    ? `${issue.property ?? 'value'}: expected ${stringify(issue.expected)}, actual ${stringify(issue.actual)}`
    : String(issue.observation ?? issue.message ?? '')

  const widgetHint = String(issue.widgetPath ?? issue.widgetHint ?? issue.path ?? '(unknown widget)')

  return {
    severity,
    widgetHint,
    observation: observation.length > 0 ? observation : '(no observation recorded)',
    suggestedFix: String(issue.suggestedFix ?? issue.suggestion ?? issue.fix ?? ''),
    rule: String(issue.rule ?? 'unspecified'),
    ...(frameHash === undefined ? {} : { frameHash }),
  }
}

/**
 * Bind a verification to the frame it was derived from, and store the record.
 *
 * This is the difference between "the agent said it looked fine" and "this conclusion came from
 * these pixels".
 *
 * @param {object} options
 * @param {string} options.projectDir
 * @param {FrameRef} options.frame
 * @param {object[]} options.issues Raw issues from any check.
 * @param {string[]} [options.assertions] Which assertions ran.
 * @param {string} [options.note]
 * @returns {{ record: object, file: string }}
 */
export function bindVerification(options) {
  const issues = options.issues.map((issue) => normalizeIssue(issue, options.frame.hash))
  const errors = issues.filter((issue) => issue.severity === 'error').length

  const record = {
    kind: 'slate-verification',
    version: 1,
    frame: options.frame,
    assertions: options.assertions ?? [],
    issues,
    errorCount: errors,
    warningCount: issues.length - errors,
    verdict: errors === 0 ? 'pass' : 'fail',
    // A verdict is only as good as the frame it was read from; both are stored together.
    issueCount: issues.length,
    recordedAt: new Date().toISOString(),
    ...(options.note === undefined ? {} : { note: options.note }),
  }

  const dir = auditDir(options.projectDir)
  mkdirSync(dir, { recursive: true })
  // The hash makes the name content-addressed enough to spot a duplicate frame at a glance.
  //
  // Two verdicts on the same frame within the same millisecond would otherwise resolve to the same
  // name and the second would overwrite the first — an audit trail that silently loses entries is
  // worse than no audit trail, because it still reads as complete.
  const stamp = record.recordedAt.replace(/[:.]/g, '-')
  const base = `${stamp}-${options.frame.hash.slice(7, 15)}`
  let file = join(dir, `${base}.json`)
  for (let attempt = 2; existsSync(file) && attempt < 1000; attempt += 1) {
    file = join(dir, `${base}-${attempt}.json`)
  }
  writeFileSync(file, JSON.stringify(record, null, 2), 'utf8')

  return { record, file }
}

/**
 * Past verification records, newest first.
 *
 * @param {object} options
 * @param {string} options.projectDir
 * @param {number} [options.limit]
 * @param {string} [options.frameHash] Only records bound to this frame.
 * @returns {object[]}
 */
export function auditRecords(options) {
  const dir = auditDir(options.projectDir)
  if (!existsSync(dir)) return []
  /** @type {{ file: string, mtimeMs: number }[]} */
  const files = []
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const absolute = join(dir, entry.name)
      files.push({ file: absolute, mtimeMs: statSync(absolute).mtimeMs })
    }
  } catch {
    return []
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)

  /** @type {object[]} */
  const out = []
  for (const entry of files) {
    try {
      const record = JSON.parse(readFileSync(entry.file, 'utf8'))
      if (options.frameHash !== undefined && record?.frame?.hash !== options.frameHash) continue
      out.push(record)
    } catch {
      // An unreadable record is skipped rather than failing the audit.
    }
    if (out.length >= (options.limit ?? 20)) break
  }
  return out
}

/**
 * Generate the automation spec that captures a Slate frame.
 *
 * @param {object} options
 * @param {string} options.widgetClass
 * @param {string} [options.spawner]
 * @param {number} [options.width]
 * @param {number} [options.height]
 * @param {string} [options.testName]
 * @param {string} [options.outPng] Path, relative to the project, for the PNG.
 * @returns {string}
 */
export function buildCaptureSpec(options) {
  const name = options.testName ?? `SlateCapture_${options.widgetClass}`
  const spawner = options.spawner ?? `SNew(${options.widgetClass})`
  const width = options.width ?? 1280
  const height = options.height ?? 720
  const outPng = options.outPng ?? `Saved/AgentScratch/slate-capture/${options.widgetClass}.png`

  return `// Generated by ue-code-pipeline: headless capture of ${options.widgetClass}.
//
// Review before compiling. The Slate and ImageWrapper APIs used here were read from the installed
// engine; this file as a whole has not been compiled. It needs the ImageWrapper module in the
// owning Build.cs (PrivateDependencyModuleNames).
//
// Readiness is asserted, not slept on: Slate must be initialised, the window shown, the widget
// prepped and resized, and only then is the redraw forced and the frame taken. A failed
// precondition writes a reason instead of a black image.
#include "Misc/AutomationTest.h"
#include "Widgets/SCompoundWidget.h"
#include "Framework/Application/SlateApplication.h"
#include "IImageWrapperModule.h"
#include "Modules/ModuleManager.h"
#include "Misc/FileHelper.h"
#include "Misc/Paths.h"
#include "HAL/FileManager.h"
#include "${options.widgetClass}.h"

IMPLEMENT_SIMPLE_AUTOMATION_TEST(${name},
	"Project.Slate.Capture.${options.widgetClass}",
	EAutomationTestFlags::EditorContext | EAutomationTestFlags::ProductFilter)

namespace
{
	/** Write a small status document so a failed capture is a reason, not a missing file. */
	void WriteCaptureStatus(const FString& Path, bool bReady, const FString& Reason)
	{
		const FString Json = FString::Printf(
			TEXT("{\\"ready\\":%s,\\"reason\\":\\"%s\\"}"),
			bReady ? TEXT("true") : TEXT("false"),
			*Reason.Replace(TEXT("\\\\"), TEXT("\\\\\\\\")).Replace(TEXT("\\""), TEXT("\\\\\\"")));
		FFileHelper::SaveStringToFile(Json, *Path);
	}
}

bool ${name}::RunTest(const FString& Parameters)
{
	const FString OutPng = FPaths::ProjectDir() / TEXT("${outPng}");
	const FString StatusPath = OutPng + TEXT(".status.json");
	IFileManager::Get().MakeDirectory(*FPaths::GetPath(OutPng), true);

	// 1. Slate must exist at all.
	if (!FSlateApplication::IsInitialized())
	{
		WriteCaptureStatus(StatusPath, false, TEXT("FSlateApplication is not initialized; run this with a Slate-enabled session"));
		AddError(TEXT("Slate is not initialized, so no frame can be captured."));
		return false;
	}

	TSharedRef<SWidget> Root = ${spawner};

	// 2. A frame needs a window; an off-screen one is enough for TakeScreenshot.
	TSharedRef<SWindow> Window = SNew(SWindow)
		.Title(FText::FromString(TEXT("SlateCapture")))
		.ClientSize(FVector2D(${width}.0f, ${height}.0f))
		.SizingRule(ESizingRule::FixedSize)
		.SupportsMaximize(false)
		.SupportsMinimize(false);
	Window->SetContent(Root);
	FSlateApplication::Get().AddWindow(Window, true);
	Window->ShowWindow();

	// 3. Assert the widget actually has a size before trusting a frame of it.
	// SWidget has no Resize(); the window drives layout, so measure after it owns the content.
	Root->SlatePrepass(1.0f);
	const FVector2D Desired = Root->GetDesiredSize();
	if (Desired.X <= 0.0 || Desired.Y <= 0.0)
	{
		WriteCaptureStatus(StatusPath, false, TEXT("widget has no desired size; Construct produced nothing measurable"));
		AddError(TEXT("The widget has no desired size, so the frame would be empty."));
		FSlateApplication::Get().RequestDestroyWindow(Window);
		return false;
	}

	// 4. Force the draw instead of waiting: this is the readiness step.
	FSlateApplication::Get().ForceRedrawWindow(Window);

	// 5. Capture. The buffer is BGRA and needs no channel swap.
	TArray<FColor> Bitmap;
	FIntVector Size;
	if (!FSlateApplication::Get().TakeScreenshot(Window, Bitmap, Size) || Bitmap.Num() == 0 || Size.X <= 0 || Size.Y <= 0)
	{
		WriteCaptureStatus(StatusPath, false, TEXT("TakeScreenshot returned no pixels"));
		AddError(TEXT("TakeScreenshot produced no pixels."));
		FSlateApplication::Get().RequestDestroyWindow(Window);
		return false;
	}

	// 5b. A frame of one colour is not a frame of the widget. Under -nullrhi the render target
	// holds nothing, and TakeScreenshot still returns a correctly sized buffer of black — so a
	// successful capture is not evidence of content, and reporting "ready" without checking would
	// be the exact failure this pipeline exists to prevent.
	{
		const FColor First = Bitmap[0];
		bool bUniform = true;
		for (const FColor& Pixel : Bitmap)
		{
			if (Pixel != First)
			{
				bUniform = false;
				break;
			}
		}
		if (bUniform)
		{
			WriteCaptureStatus(StatusPath, false,
				TEXT("frame is a single colour: the render target had no content (is -nullrhi set?)"));
			AddError(TEXT("The captured frame is a single colour, so it shows nothing. Run the editor without -nullrhi."));
			FSlateApplication::Get().RequestDestroyWindow(Window);
			return false;
		}
	}

	// 6. Compress as BGRA: FColor is BGRA, and the wrapper declares exactly that.
	IImageWrapperModule& ImageWrapper = FModuleManager::LoadModuleChecked<IImageWrapperModule>(TEXT("ImageWrapper"));
	TArray64<uint8> Png;
	// FImageView(const FColor*, SizeX, SizeY) takes the engine's FColor array directly: FColor is
	// BGRA, so no channel swap and no ERawImageFormat spelling is needed.
	const FImageView View(Bitmap.GetData(), Size.X, Size.Y);
	if (!ImageWrapper.CompressImage(Png, EImageFormat::PNG, View))
	{
		WriteCaptureStatus(StatusPath, false, TEXT("PNG compression failed"));
		AddError(TEXT("CompressImage failed."));
		FSlateApplication::Get().RequestDestroyWindow(Window);
		return false;
	}
	FFileHelper::SaveArrayToFile(Png, *OutPng);

	WriteCaptureStatus(StatusPath, true, TEXT("ok"));
	AddInfo(FString::Printf(TEXT("captured %dx%d to %s"), Size.X, Size.Y, *OutPng));

	FSlateApplication::Get().RequestDestroyWindow(Window);
	return true;
}
`
}

/**
 * @param {string} projectDir
 * @param {string} absolute
 * @returns {string}
 */
function relativePortable(projectDir, absolute) {
  const base = projectDir.replace(/\\/g, '/').replace(/\/+$/, '')
  const target = absolute.replace(/\\/g, '/')
  return target.toLowerCase().startsWith(`${base.toLowerCase()}/`) ? target.slice(base.length + 1) : target
}

/**
 * @param {any} value
 * @returns {string}
 */
function stringify(value) {
  if (value === undefined) return '(unset)'
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}