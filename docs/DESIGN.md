# Unreal AgentKit — design notes

Status: implemented. Every claim below is either measured on this machine or cites the
engine / package source that justifies it.

## 1. Directory structure

```
ue-code-pipeline/
├── package.json                 bundle manifest (dsh.bundle.patch + dsh.client)
├── cordis.patch.yml             the single inserted row
├── index.js                     apply(ctx, config) — wires tools, guard, memory prompt
├── client.js                    Web panel (conversation.session.header.utilities)
├── icon.svg
├── locale/{en,zh}.json          meta.title / description / detail
├── docs/{DESIGN,DETAIL}.md
└── src/
    ├── guard.js                 pre-execute write gate (installs the lib rule)
    ├── lib/
    │   ├── gate.js              exclusive engine lease (build vs editor)
    │   ├── process.js           spawn, bounded tail, tree kill, quiescence
    │   ├── engine.js            engine discovery, editor/UBT paths
    │   ├── targets.js           read *.Target.cs, infer the Editor target
    │   ├── compile-parser.js    MSVC / clang / UBT → structured diagnostics
    │   ├── dll-lock.js          LNK1104 contention: detect, back off, explain
    │   ├── crash.js             NTSTATUS + POSIX signal + log signature → crash record
    │   ├── log-read.js          live/historical logs, dedupe, rotation, cursors
    │   ├── symbols.js           header parser → reflected surface
    │   ├── similar.js           prior-art index and scoring
    │   ├── memory.js            durable project knowledge (Markdown)
    │   ├── cache.js             fingerprinted, atomic cache
    │   ├── index-files.js       the header set an index reads (fingerprint input)
    │   ├── workspace.js         agent areas, audit, quarantine, .gitignore
    │   ├── write-guard.js       the write rule itself (pure)
    │   └── tool-kit.js          self-contained defineTool (no Host imports)
    ├── tools/                   one module per tool; asset-op.py beside its tool
    └── bp/                      Blueprint projection, flows, markdown, fallback
```

Nothing under `src/lib` imports a `@deepseek-ai/*` package. The bundle loads from a
profile directory that cannot resolve the Host's internal packages, so `tool-kit.js`
reimplements the small part of `defineTool` this plugin needs.

## 2. `cordis.patch.yml`

```yaml
# Row only: the plugin resolves the engine from the UE_ENGINE_ROOT environment
# variable, the .uproject EngineAssociation, or a single install under a conventional
# root. Set UE_ENGINE_ROOT when several engines are installed.
- insert:
    - id: ue-code-pipeline
      name: '@local/ue-code-pipeline'
```

There is deliberately **no `config:` block**. The plugin exports no `Config` schema, so
a config block would be accepted and silently ignored. A host that provides no
`systemPrompt` or `workingDirectory` service still activates; only `tools` is required.

## 3. Lock placement, and why the unit is the engine

This replaces an earlier, wrong design that promised per-module parallelism.

**The toolchain does not allow it.** UnrealBuildTool's `BuildMode` declares
`ToolModeOptions.SingleInstance` (`Source/Programs/UnrealBuildTool/Modes/BuildMode.cs:51`),
and the mutex name is derived from the UBT assembly path
(`GlobalSingleInstanceMutex.GetUniqueMutexForPath("UnrealBuildTool_Mutex", ...)`,
`UnrealBuildTool.cs:446`). Every build launched from one engine install therefore
serializes inside UBT itself, whatever project or module it names. `-WaitMutex` makes
the second process *wait* instead of aborting.

**A build also compiles every module of its target.** `module` is not a build scope;
it was never more than a lock key.

**The real conflict is build versus editor.** An editor session holds the target's
module DLLs open, so a concurrent link fails with LNK1104 — and if the editor keeps
running, retrying cannot help.

So there is exactly one exclusive resource per engine root (`src/lib/gate.js`), and two
operation kinds ask for it:

| Operation | Kind | Held by |
| --- | --- | --- |
| `ue_compile` | `build` | `src/tools/compile.js` |
| `ue_editor_session`, `ue_asset_op`, blueprint editor fallback | `editor` | `src/tools/editor-session.js` (the shared runner) |

Consequences, all tested in `test/gate.test.mjs`:

- Same engine: strictly serialized, FIFO, one at a time.
- Different engines: genuinely concurrent.
- A build meeting an editor session waits (`waitSeconds`, default 120/60) and, on
  timeout, gets `UE_ENGINE_BUSY` naming the holder and its age — not a link error
  discovered ten minutes later.
- Engine identity is case-insensitive and separator-insensitive, so `E:\UE_5.8`,
  `E:/UE_5.8/` and `e:/ue_5.8` are one lease.

The previous `src/lib/mutex.js` (per-module) was deleted rather than left unused: a
contradictory lock in the tree is a future bug.

## 4. Tool parameters and returns

Generated from the live registrations, not hand-written.

### `ue_compile`
| param | type | required |
| --- | --- | --- |
| `uprojectPath` | string | yes |
| `target` | string | no |
| `module` | string | no |
| `platform` | string | no |
| `configuration` | string | no |
| `timeoutSeconds` | number | no |
| `waitSeconds` | number | no |
| `clean` | boolean | no |
| `retryOnDllLock` | boolean | no |
| `maxLockRetries` | number | no |
| `errorsOnly` | boolean | no |

Returns: `success, exitCode, timedOut, durationMs, errors[], groups[], errorCount,
warningCount, warnings[{count,sample}], attempts, target, module, flags[],
ignoredFlags[], lockedBy, busy, nearTimeout, unclassified[], rawStderrTail, residuals[]`

`module` is a **label**, not a lock key. `errorsOnly` drops warnings from `errors[]` but
their count and one example survive in `warnings[]`, because a deprecation warning is
the next build failure.

### `ue_blueprint_export`
| param | type | required |
| --- | --- | --- |
| `uprojectPath` | string | yes |
| `assetPath` | string | yes |
| `format` | `n2c_json` \| `markdown` | no |
| `includeInherited` | boolean | no |
| `summarizeOnly` | boolean | no |
| `graph` | string | no |

Returns: `success, format, data, tokenEstimate, tokenEstimateMethod, exitCode,
stderrTail, source, reason, ladder[], stats, truncated, error, hint`

`tokenEstimateMethod` is `"chars/3.5"`: a heuristic, not a tokenizer, reported so a
caller does not treat the number as exact.

### `ue_asset_op`
| param | type | required |
| --- | --- | --- |
| `action` | `create` \| `duplicate` \| `move` \| `exists` | yes |
| `uprojectPath` | string | yes |
| `assetPath` / `sourcePath` / `destinationPath` | string | no |
| `assetClass` | string | no |
| `overwrite` | boolean | no |
| `timeoutSeconds` | number | no |

Returns: `success, action, exitCode, timedOut, destination, exists, sourceStillExists,
oldPathExists, steps[], warnings[], errors[], stderrTail, logPath, crash`

### `ue_log`
| param | type | required |
| --- | --- | --- |
| `action` | `list` \| `read` \| `tail` \| `summary` | yes |
| `uprojectPath` | string | yes |
| `file`, `fromByte`, `maxLines`, `maxBytes`, `contains`, `regex`, `top` | | no |
| `dedupe`, `aggregate` | boolean | no |
| `severity` | `all` \| `error` \| `warning` \| `display` \| `log` | no |

Returns: `success, action, file, fileSize, lines[{n,text,count}], nextByte, eof,
truncated, staleCursor, partialLinePending, stats{scanned,returned,filtered,collapsed},
files[], entries[], distinct, message`

### `ue_symbols`
| param | type | required |
| --- | --- | --- |
| `uprojectPath` | string | yes |
| `name` | string | no |
| `includeEngine` | boolean | no |
| `limit` | number | no |

Returns: `success, found, mode, name, kind, parent, module, file, includes[],
specifiers[], properties[{name,type,specifiers[],line}], functions[…], types[],
candidates[], message`

### `ue_similar`
| param | type | required |
| --- | --- | --- |
| `uprojectPath` | string | yes |
| `query` | string | no |
| `parent` | string | no |
| `specifier` | string | no |
| `member` | string | no |
| `includeExcerpt` | boolean | no |
| `limit` | number | no |

Returns: `success, indexed, matches[{name,kind,parent,module,file,score,reasons[],excerpt}], message`

### `ue_memory`
| param | type | required |
| --- | --- | --- |
| `action` | `recall` \| `remember` | yes |
| `uprojectPath` | string | yes |
| `kind` | `convention` \| `pitfall` \| `decision` \| `build` \| `asset` \| `dead-end` | no |
| `text`, `why`, `entries[]`, `limit`, `maxEntries` | | no |

Returns: `success, action, exists, path, total, written, dropped, entries[], message`

### `ue_workspace`
| param | type | required |
| --- | --- | --- |
| `action` | `audit` \| `init` \| `clean` \| `harden` | yes |
| `uprojectPath` | string | yes |
| `apply` | boolean | no |

Returns: `success, action, projectDir, scratchDir, toolsDir, quarantineDir, applied,
entries[], contentPollution[], missingIgnores[], moved[], skipped[], written[], backup,
created[], message`

### `ue_verify`
| param | type | required |
| --- | --- | --- |
| `uprojectPath` | string | yes |
| `filter` | string | no |
| `timeoutSeconds` | number | no |
| `extraArgs` | array | no |

Returns: `success, exitCode, timedOut, parsed, source, reportPath, counts{succeeded,failed,notRun,skipped,succeededWithWarnings}, tests[], failures[], crash, logPath, filter, message`

### `ue_asset_refs`
| param | type | required |
| --- | --- | --- |
| `action` | `find_referencers` \| `find_dependencies` \| `fixup_redirectors` | yes |
| `uprojectPath` | string | yes |
| `assetPath` | string | no |
| `folder` | string | no |
| `checkOutFromSourceControl` | boolean | no |
| `timeoutSeconds` | number | no |

Returns: `success, action, exitCode, timedOut, assetPath, count, assets[], fixedRedirectors, remainingRedirectors, affectedPackages[], steps[], warnings[], errors[], logPath`

### `ue_project`
| param | type | required |
| --- | --- | --- |
| `uprojectPath` | string | yes |

Returns: `success, name, projectDir, engineAssociation, engineRoot, engineSource,
modules[], targets[], enabledPlugins, memoryFacts, memoryPath, cacheEntries[], hazards[]`

### `ue_editor_session`
| param | type | required |
| --- | --- | --- |
| `uprojectPath` | string | yes |
| `commandlet`, `pythonScript` | string | no |
| `extraArgs` | array | no |
| `timeoutSeconds` | number | no |

Returns: `success, exitCode, timedOut, durationMs, stdoutTail, stderrTail, truncated,
residuals[], logPath, crash{severity,kind,message,exitCode,dumpPath,stack[],hint}`

## 4b. Runtime verification

Compiling proves the code builds. It does not prove the translated C++ behaves like the
Blueprint it replaced, and that is the gap a translation workflow actually fails in. No
amount of static analysis substitutes for running the behaviour.

`ue_verify` runs Unreal's own automation tests headlessly and returns the structured
result. It uses the engine's supported path, verified in the installed engine:

- `-ExecCmds="Automation RunTests <filter>;Quit"` — the controller runs the queue and the
  session quits itself (`AutomationCommandline.cpp`).
- `-ExecCmds` is parsed by `ParseExecCmdsFromCommandLine(TEXT("ExecCmds"))`
  (`UnrealEngine.cpp:2552`).
- `-ReportExportPath=<dir>` writes `<dir>/index.json` plus per-test files
  (`AutomationControllerManager.cpp:746`).

One trap was found by running it: the report is written with
`FFileHelper::SaveStringToFile(..., ForceUTF8)`, which emits a **UTF-8 BOM**, and
`JSON.parse` rejects a leading BOM. Before the fix, every report silently fell back to log
parsing and lost all assertion text. `stripBom` is applied and covered by a test.

The tool stops at reporting. Deciding what "equivalent" means belongs to the caller; a
plugin that scored equivalence would be giving an opinion rather than a result.

An empty suite is reported as failure (`no automation tests matched`) — a verifier that
treats zero results as success is worse than none.

## 4c. Asset references and redirectors

`ue_asset_op` can move an asset; these are the questions a move raises:

- **Who references it?** `K2_GetReferencers` is `BlueprintCallable`
  (`IAssetRegistry.h:611`), so the query runs headlessly through Python. The Asset
  Registry is editor-side, which is why this needs a session at all.
- **Did the move leave a redirector?** `ResavePackages -fixupredirects` is the supported
  headless route (`ContentCommandlets.cpp:401` accepts both `FixupRedirects` and
  `FixupRedirectors`); calling `FixupReferencers` from Python opens a dialog and is not
  usable unattended. `-autocheckout` is exposed for source-controlled projects.

## 4d. Blueprint risk analysis

`ue_blueprint_export` with `includeAnalysis: true` adds a risk list: expensive work
inside a per-frame chain, casts repeated or per-frame, an over-long BeginPlay chain,
functions called many times in one graph, and execution cycles. Each finding carries a
reason and a fix.

This exists because a translator that copies a Blueprint's bad patterns into C++ has
translated the problem. Knowing a widget is rebuilt every frame is worth more before the
code is written than after. Findings are derived from the exported structure only, and a
rule that cannot justify itself emits nothing.

## 4e. Change-set snapshot and rollback

`ue_workspace` gained `snapshot` / `rollback` / `snapshots`. A snapshot records the given
roots (default `Source`) with path, size, mtime, sha1 and a copy of the content;
`rollback` restores changed files and moves files *added* since into quarantine.

This addresses what the engine lease cannot: two agents editing the same file, and a
failed round leaving dirt for the next one. Files above 8 MiB are recorded by path only
and reported as unrestorable — a snapshot that quietly skipped a file would make rollback
a lie.

## 4f. Compile suggestions

`ue_compile` returns `suggestions[]` for the patterns that account for most Unreal build
failures: unresolved externals (module dependency), missing includes (with the module
inferred from the include path when it can be), `generated.h` ordering, duplicate header
names, `Build.cs` C# errors, missing module rules, and unknown reflected members.

A suggestion is only emitted when it can name a concrete edit. "Check your module
dependencies" is noise; naming the module is help.

## 4g. C++ navigation: the index and its honest limits

The centrepiece of this release. grep is a poor tool for Unreal headers — `GENERATED_BODY()`,
`UFUNCTION` and `MyModule_API` make most textual hits noise — so the plugin builds a
structural index once and answers from it.

**Method.** A mask pass blanks comments and string bodies while preserving every byte
offset, then declaration and call shapes are matched over the masked text, with braces
tracked. Because the mask is length-preserving, an offset found in the masked text is the
same offset in the original, so signatures are sliced from real source without a second
parse.

**Why not clangd.** `compile_commands.json` plus a clang daemon is more precise but needs
per-project configuration and an index build that scales badly on a large UE tree. The
syntax-level index costs 540 ms for 941 files / 703 types / 7 188 functions / 14 828 call
edges on the reference project, needs no build, and is cached against a metadata
fingerprint. The trade is stated rather than hidden:

- Macro-generated members are invisible (`GENERATED_BODY()` yields nothing, `DECLARE_DELEGATE`
  yields no callable type).
- Templates are matched textually; a call through an alias is attributed to the call site.
- Overloads sharing a name are one entry per spelling.

Every answer carries `limitations[]`, so the caller knows what was not seen rather than
assuming a complete result.

**Queries.** `definition` (declaration and definition, definition first), `references`
(every use, read/write classified, comment and string mentions excluded — the thing grep
cannot do), `callers` (from real call edges, optionally transitive), `hierarchy` (chain plus
overrides; engine bases are flagged external and overrides are recognised by name against
the engine virtuals an actor usually overrides), `impact` (files that include a header, and
derived classes, split into must-change and may-change).

**Two bugs found by testing, both silent failures:**

1. `class FPVSKYLINEMOBILE_API AHIDDeviceHandler` matched nothing, because the export macro
   sat where the name was expected. 309 of 703 classes were being missed.
2. The index's maps were `Map` objects, which JSON-serialise to `{}`. A *cached* index
   therefore had empty includes and every impact query silently returned nothing. They are
   plain objects now, and `CACHE_VERSION` was bumped to invalidate the broken entries.

## 4h. Structural edits

`ue_edit` provides `add_uproperty`, `add_ufunction`, `add_include`, `scaffold_class` and
`add_module_dependency`.

Placement is deterministic on purpose: a member goes under the access specifier that follows
`GENERATED_BODY()`, and a `public:` is added when there is none. A cleverer rule would put
a new member in whatever private block happened to be last — a silent surprise. Includes are
inserted before the generated header, duplicates are refused, and a second generated header
is refused with an explanation. `add_module_dependency` inserts sorted and deduplicated.

The point is not fewer keystrokes: it is that reflection placement, access, include order and
`Build.cs` array syntax stop being the agent's problem.

## 4i. Prior art now covers implementations

`ue_similar` previously indexed declarations only, which missed the most useful precedent —
how another class actually implemented something. It now merges function definitions from the
same cached index, scored by the names they call and the types they mention.

## 4j. Conventions, measured

`ue_project` returns `conventions[]`: class prefixes checked against each class's base,
whether the generated header is last, whether `CoreMinimal.h` comes first, whether dependency
lists are sorted, the common type specifiers, and the log categories in use.

Each entry carries its evidence and a confidence, and a sample too small to support a claim
produces nothing. On the reference project: `282/282` class prefixes match the prefix implied
by their base — strong evidence rather than an assertion.

## 4o. Slate: templates, prior art, slot surface, snapshot assertions

Slate failures are shape failures, not logic failures: `SNew` stored in a `TSharedPtr` (a lifetime
bug that compiles), `ChildSlot[...]` with no widget inside, `FillWidth(1)` where a float is
required, `Padding` with three arguments. An agent re-deriving the idiom will produce some of them
every time.

### What the engine actually declares

Taken from the installed UE 5.8, not from memory:

| Source | Fact |
| --- | --- |
| `SlateCore/Public/Widgets/SBoxPanel.h` | `SHorizontalBox::FSlot::FillWidth(TAttribute<float>)`, `AutoWidth()`; `SVerticalBox::FSlot::FillHeight(TAttribute<float>)`, `AutoHeight()` |
| `SlateCore/Public/Layout/BasicLayoutWidgetSlot.h` | the shared setters: `HAlign`, `VAlign`, `Padding`, `MinSize`, `MaxSize` |

`ue_symbols` answers for `SVerticalBox::FSlot` and friends from this transcription with the argument
type of each member, because a wrong `Padding` arity comes from guessing, not from reading.

### Scaffold

`ue_edit action:scaffold_slate` with `preset` and child items generates a
`SCompoundWidget` pair — `SLATE_BEGIN_ARGS`/`SLATE_END_ARGS`, correct `SNew`/`SAssignNew`,
`AutoHeight` over one `FillHeight` row, `FMargin` in the right arity. Five presets:
`vbox_list`, `hbox_toolbar`, `bordered_group`, `scroll_panel`, `split_panel`.

Every generated pair is run through the static rules before it is returned. A template that
violated its own rules would be worse than no template.

### Static precheck

`scanSlateSource` covers six patterns, and runs on the planned text during a `dryRun`:

| rule | severity | why |
| --- | --- | --- |
| `snew-into-sharedptr` | warning | `SNew` returns a `TSharedRef`; storing it in a `TSharedPtr` drops the owning reference |
| `sassignnew-undeclared` | error | `SAssignNew` needs a `TSharedPtr` member that already exists |
| `childslot-without-widget` | error | `ChildSlot` takes a widget, not a statement list |
| `fill-axis-argument-type` | error | `FillWidth`/`FillHeight` take `TAttribute<float>`; `FillWidth(1)` does not convert |
| `fill-axis-mismatch` | warning | `FillWidth` on a vertical slot does nothing |
| `padding-arity` | error | `FMargin` takes 1, 2 or 4 values — never 3 |

The scan is per file, so `SAssignNew` needs the header passed as `declarations`; without it a
correct widget reports a false error. That was found by running the rule against the templates.

### Prior art

`cpp-index` now records, per function body, the Slate constructors and slot setters it uses
(`fn.slate`). Gated on `SNew`/`SAssignNew` being present: `.Value(` and `.Padding(` appear in plenty
of non-Slate code, and treating them as layout vocabulary marked every settings struct as a widget.

`ue_similar` ranks these separately (`slatePriorArt`), because a layout is recognised by what it
builds, not by its type name.

### Snapshot assertions

`ue_slate_verify action:evaluate` takes a resolved tree and judges it: clipping (desired vs
available), fill/axis pairing, padding sanity, visibility chains, and text blocks too narrow for
their content.

**`USlateInspectorToolset` does not exist in UE 5.8.** `SlateReflector` exposes only navigation-event
simulation. So the snapshot comes from an automation spec that constructs the widget and walks
`GetChildren()`/`GetDesiredSize()`. A Slate widget is not a UObject, so nothing can construct one by
class name at runtime — the `spawner` expression must come from the caller.
`action:generate_spec` emits that spec, which has **not** been compiled here.

`action:compare` takes two issue lists and reports fixed / introduced / unchanged. An unchanged list
is reported as *"this edit did not affect anything the assertions cover"* — the silence that hides
"changed but not better".

## 4z-f. Two capabilities taken from a project's own scripts

A project had already written four scripts to answer questions this bundle could not: what a material
actually does, and whether a Slate widget's arguments are safe. Both were worth adopting, and both
needed changing before they were worth trusting.

### Slate arguments are uninitialised by design

`SLATE_ARGUMENT` expands to a bare member:

```cpp
#define SLATE_PRIVATE_ARGUMENT_VARIABLE(Type, Name) Type _##Name;
```

No zero-initialisation. So a parameter the `FArguments` constructor leaves out of its initialiser list
is **whatever was on the stack**, and the header's `= nullptr` default never applies — `InArgs._X`
reads garbage. That project hit it for real: a brush argument was missed, the garbage was stored to a
member, and `OnPaint` dereferenced a code-segment address as `FSlateBrush*`.

`ue_slate_verify` gained `audit_args`, which parses the macro block, reads the initialiser list
between the macro's closing paren and the constructor body, and reports every argument that is not
there. Two decisions:

- **Comments do not count.** A commented-out `, _Padding(4.f)` does not initialise anything, so the
  initialiser list is read after comment stripping.
- **The risk judgement is narrow on purpose.** A scalar, a raw pointer, or a value type where zero
  looks like a real answer (`FVector2D`, `FMargin`, `FLinearColor`) is risky. Everything else is
  reported but not flagged. The first version treated any unrecognised type as dangerous, which
  flagged a project's own `FMusicPlayerSnapshot` — a struct that default-constructs perfectly well.
  A check that cries wolf on safe code gets switched off, and then it catches nothing.

### A material graph is not in the package

The other gap was materials, and it is a real limit rather than an oversight: node classes, wiring and
instance overrides exist only once the material is loaded. No offline reader can follow a graph that
is not stored as text. So `ue_material_audit` runs a headless editor session, like the other
editor-side tools.

What it reports that is hard to get otherwise:

- **Whether the material inherits behaviour.** A `MaterialFunctionCall` anywhere in a tracked chain
  (opacity, emissive, base colour, metallic, roughness …) means part of the look is decided by a
  function someone else can change later. A material that was meant to be self-contained but calls a
  function is not self-contained, and nothing about its own settings says so.
- **What an instance overrides.** An instance whose values have drifted from its parent is a common
  cause of "wrong in game, right in the editor".

The chain walk is bounded in both node count and depth. A material graph can contain a cycle through
a function call, and an unbounded walk would never return.

One fix worth recording: a parameter value was first rendered with `str()`, which for a struct yields
`<Struct 'LinearColor' (0x0000021256AEABA0) {r: 1.0, …}>`. The address changes on every run, so two
identical materials produced two different reports and nothing could be compared. Struct values are
now plain JSON, with any address that survives scrubbed.

## 4z-e. Field names that change when you press Compile

A Blueprint User-Defined Struct names its fields `<field>_<index>_<guid>`:

```
MotorData_16_F155E2C24D2FDB55C7117AA33A8BD6E7
QuadData_15_2967D4E548AEDBA924B998B65388B6E4
```

The GUID is regenerated when the Blueprint is recompiled. Anything that indexes by that name — an
export, a bake, an import script — breaks **silently** on a recompile, with no error to trace. It is
also why a generic reflection walk cannot read these structs at all: the names it would have to look
up are not stable enough to be worth looking up.

Two DAs carried 27 distinct mangled names. The export layer now strips the suffix at the boundary:

```
^(\w+?)_\d+_[0-9A-F]{32}$  →  $1
```

Three decisions worth recording:

- **The original is kept as `sourceName`.** The cleaned name is what a consumer should use; the raw
  spelling stays available so nothing is unresolvable.
- **A collision keeps the generated name.** If two fields clean to the same name, one would silently
  replace the other, and losing a field is worse than a name that needs cleaning twice.
- **`data` is built after cleaning.** The `properties` array was cleaned first and the serialised
  `data` string was not, so the same result disagreed with itself: a consumer reading `data` — which
  is exactly what gets saved to disk — still saw GUIDs.

Cleaning the export makes the current pipeline survivable. It does not fix the cause: a
User-Defined Struct that should be a C++ `USTRUCT` will keep producing unstable names, and the real
fix is the struct conversion, not the regex.

## 4z-d. Negative zero, and the check that could not see it

A caller reported `ue_data_export` failing with "value is not lossless JSON" on one DataAsset, after
this plugin had already added a sanitiser for exactly that class of failure. Reproducing it locally
kept succeeding, which meant the reproduced rule was wrong.

The rule was reconstructed by reading the registry's own predicate out of the installed `app.asar`:

```js
if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0)
```

**`-0` is rejected.** It is also invisible to every check that was being used to verify the fix:

- `-0 === 0` is `true`, so a deep comparison by equality sees no difference;
- `JSON.stringify(-0)` is `"0"`, so a round-trip comparison sees no difference;
- `Number.isFinite(-0)` is `true`, so a finite-number scan sees no difference.

The asset stored `-0.0` in a battery `Rotation.Y` for four drones. The parser wrote it into the raw
property tree, the tool returned it, and the registry refused the entire result — three properties
lost to one component of one quaternion.

`sanitizeForWire` now normalises `-0` to `0`. More importantly the predicate itself is transcribed
into `test/wire-format.test.mjs`, so a result can be checked against the **real** rule before it is
returned, and a rule this easy to miss fails a test instead of someone's session.

The lesson is recorded because it cost the most: the fix was validated against a rule that was
reconstructed from a comment in another plugin (`"a value holding an undefined property is not
lossless JSON"`), and that comment described one case of five.

## 4z-c. Reading a DataAsset whose class came from a Blueprint

A DataAsset built from a Blueprint keeps its fields as **Blueprint variables**. UE's Python wrapper
exposes only C++-reflected properties as attributes, so a `dir()`-based walk finds none of them and the
asset reads as "zero properties" — indistinguishable from an empty asset.

The names are recoverable and so are the values, just not from the same place:

1. **Names** come from the class package. `DA_QuadData`'s class is `PDA_QuadData_C`, so the parser
   reads `PDA_QuadData.uasset` beside it and gets `Map_QuadConfig: TMap<FString, QuadConfig>` and
   `Map_QuadIcon: TMap<FString, Texture2D*>`.
2. **Values** come from the editor by name: `get_editor_property('Map_QuadConfig')` resolves through
   reflection even though the attribute is invisible to `dir()`. Verified: 9 entries, not zero.

### What the values needed

Three accessors, in order, because each one covers what the previous cannot:

- a **TMap** is not a `dict` — it has `items()` but `isinstance(v, dict)` is false, so it was being
  reported as an opaque object;
- a **Blueprint struct** answers `to_dict()` with an empty dict, and `get_editor_property` refuses its
  fields. Only `export_text()` carries the values, as
  `(Quad_22_<guid>=(Mass_31_<guid>=90.000000,…))`;
- so the text is parsed back into a dict, with the engine's generated `_NN_<32 hex>` suffix stripped
  from each name. The remaining name is the author's own — `MaxPropsD` really is what that Blueprint
  struct calls the field, not a truncation.

Result on the asset that started this: two properties, nine entries each, with the per-drone numbers
(`Mass`, `MaxPropsD`, `AreaScaling`) and texture paths, and the whole result still survives a JSON
round trip.

## 4z-b. A result the registry refuses to carry

A caller reported `ue_data_export` returning "value is not lossless JSON" on one DataAsset, twice,
while a sibling asset read fine. The message comes from the tool registry, not from this plugin: a
value that cannot survive JSON rejects the **whole** result, so the caller gets an error instead of
the data.

Two values do that, and a parser result is a natural place to meet both: an own property holding
`undefined` disappears on the way out, and `NaN`/`Infinity` serialise to `null`. A float property
that was never set, or a struct field the runtime could not decode, produces exactly those.

The reported case could not be reproduced against the current code — every action and format on that
asset now round-trips cleanly. That is not a reason to leave the door open, so results are sanitised
at the boundary: `undefined` keys are **dropped rather than nulled** (the key had no value, and
claiming one would be a lie), non-finite numbers become their names (`"NaN"`), and arrays keep their
length so later indexes do not shift. A cycle is cut rather than followed.

### The other half of that report

The same asset read as **zero properties** through the editor path. That is not an empty asset: its
class came from a Blueprint, and UE's Python wrapper exposes only C++-reflected properties as
attributes, so a `dir()`-based walk finds none of a Blueprint's variables. Returning an empty success
made that indistinguishable from "the asset has no data". The editor path now says which case it is
and points at `ue_blueprint_export` for the class's variable list.

## 4z-a. An audit trail that overwrote itself

The verification record's file name was `${ISO-timestamp}-${frameHash prefix}.json`, with millisecond
resolution. Two verdicts on the same frame inside the same millisecond resolved to the same name, and
the second write replaced the first.

That is worse than it sounds: the audit exists to be evidence, and a record that silently loses
entries still *reads* as complete. It showed up as an intermittently failing test — `records.length
>= 2` — which is exactly how a data-loss bug presents when nothing asserts the count in production.

The name now takes a suffix when the target exists. Content-addressing still makes a duplicate frame
obvious at a glance; it just no longer merges two different verdicts into one file.

## 4z. Boilerplate with exactly one correct answer

Five Unreal shapes are re-derived from memory every time and are wrong in ways the compiler reports
late, or not at all. They are now `ue_edit` actions.

| action | the trap it removes |
| --- | --- |
| `add_interface` | the U/I dual class, `GENERATED_UINTERFACE_BODY()`, and the constructor nobody remembers |
| `add_delegate` | the macro's underscore and its type-then-name parameter order |
| `add_log_category` | `DECLARE` without `DEFINE` links as an unresolved symbol |
| `add_replicated_property` | the property, the override **and** `DOREPLIFETIME` — two of three compiles and silently never replicates |
| `add_table_row_struct` | `FTableRowBase`, and `Engine/DataTable.h` rather than the guessed `EngineMinimal.h` |

Each shape was transcribed from the installed engine, then **compiled**:

- `DECLARE_DYNAMIC_MULTICAST_DELEGATE_TwoParams(Name, T1, N1, T2, N2)` — `DelegateCombinations.h:62`
- interfaces use `GENERATED_UINTERFACE_BODY()` / `GENERATED_IINTERFACE_BODY()` — the engine's own
  `Interface_AsyncCompilation.h`
- `DECLARE_LOG_CATEGORY_EXTERN(Name, Default, Compile)` — `LogCategory.h:133`
- `DOREPLIFETIME` and `FTableRowBase` — `UnrealNetwork.h:259`, `DataTable.h:33`

### Four bugs that only the build found

The generated text looked right and was not. Applied together to one actor in a scratch project:

1. **`DECLARE_DYNAMIC_MULTICAST_DELEGATETwoParams`** — the suffix needs its own underscore. A string
   test would not have caught it; the preprocessor would have.
2. **`.cpp` paired with the wrong folder.** A header under `Public/` has its source under `Private/`,
   so appending `.cpp` beside the header pointed at a file that does not exist — and the log
   category's `DEFINE` silently went nowhere, which fails at **link**, not at the call site.
3. **A link error with no compiler diagnostic**: `U<Name>::U<Name>(const FObjectInitializer&)` was
   unresolved. `GENERATED_UINTERFACE_BODY()` *declares* that constructor without defining it, so an
   interface header alone cannot link. `add_interface` now writes the definition too, the way
   `Engine/Private/Interface.cpp` does.
4. **Members landed at column zero** — the preset trimmed its own indentation before inserting.

After the fixes, the same sequence builds: `Result: Succeeded`, and every generated construct is in
the binary.

## 4y. Looking up an engine API you are about to write against

Writing Unreal C++ is dominated by not knowing the exact shape of an engine call. This session's
evidence: six wrong guesses, each costing a build or a grep.

| assumed | actually |
| --- | --- |
| `TakeScreenshot(SWindow, …)` | takes `TSharedRef<SWidget>` |
| `ERawImageFormat::BGRA8` is an enum value | `ERawImageFormat` is a **namespace** holding `Type` |
| `SWidget::Resize(…)` exists | it does not |
| `SLATE_BEGIN_ARGS(X)` is followed directly by `SLATE_END_ARGS()` | the constructor body `{}` is the caller's |
| `SetRaw()` writes the PNG | deprecated in favour of `CompressImage` |
| `FImageView(data, w, h, ERawImageFormat::BGRA8)` | there is an overload taking `FColor*` |

Every one of those answers is in `Engine/Source`. `ue_api` reads them from there.

### On-demand, not an index

The engine is far too large to index, and an exhaustive index would be mostly noise: a project
depends on a few dozen modules and an agent asks about the handful of symbols it is about to use.
Measured on a typical dependency set, the "Public headers of everything this project links" surface
is 3 876 files / 27.9 MB — indexable, but unnecessary when the question is narrow.

So resolution is targeted, cheapest strategy first:

1. **File name.** Unreal names the header after the type (`FSlateApplication` → `SlateApplication.h`).
   A basename pass over the dependency modules answers most lookups in ~20 ms.
2. **Engine-wide declaration search.** Some types share a header (`FImageView` lives in
   `ImageCore.h`), so the file name cannot find them. A declaration-shaped `rg` search over the whole
   engine takes **~0.5 s** and resolves them.
3. **Bounded Node scan.** When `rg` is absent: declaration lines only, a file-size cap, a hit cap and
   a 2.5 s budget. It reports `truncated` rather than pretending completeness.

### The answers that matter are the negative ones

Three shapes produced *confident wrong answers* during development, and each is now an explicit case:

- **A namespace was not a type.** `ERawImageFormat` reported as missing until `namespace` joined
  `class|struct|enum` in the matcher.
- **A forward declaration was returned as the definition.** `struct FImageView;` in
  `ObjectThumbnail.h` matched before `ImageCore.h:263` did. A declaration ending in `;` with no body
  is now skipped in all three strategies.
- **A member was attributed to the wrong file.** `SWidget::Resize` "resolved" from a header that
  merely mentions `SWidget`, while `SWidget` has no such member. A member is now searched **only in
  its owner's own header**, and the tool distinguishes `notFoundOnOwner` from `unresolvedOwner`.

Verified against the real install:

```
FSlateApplication                     39 ms   class   SlateApplication.h:249
ERawImageFormat                      930 ms   namespace ImageCore.h:50
FImageView                           745 ms   struct  ImageCore.h:263
FSlateApplication::TakeScreenshot     19 ms   2 overloads, with the "format is BGRA" comment
SWidget::Resize                       21 ms   0 hits + "SWidget declares no member named Resize"
```

The last line is the point: a tool that says *no* is what stops a wrong guess, and a tool that
invents a member is worse than one that stays silent.

## 4x. "Enable the plugin" is not an instruction

`ue_blueprint_export`'s editor fallback needs **Json Blueprint Utilities**, and the old failure said
to enable it. That names a hunt, not a fix: the plugin ships with the engine but declares
`"EnabledByDefault": false`
(`Engine/Plugins/JsonBlueprintUtilities/JsonBlueprintUtilities.uplugin`), so every project has to opt
in through its own `.uproject`.

So the project file is read and the exact edit is printed:

```
export failed: ...
  Add JsonBlueprintUtilities to FPVSkylineMobile.uproject, then restart the editor.
  add this to FPVSkylineMobile.uproject:
    "Plugins": [
        { "Name": "JsonBlueprintUtilities", "Enabled": true }
    ]
```

Results carry it as a `pluginFix` field too, so a caller can apply the patch without parsing prose.

Three cases are distinguished, because they need different edits: **not declared** (add the entry),
**declared but `"Enabled": false`** (flip the field — adding a second entry would do nothing), and
**already enabled** (nothing to add; the message points at an editor restart instead, which is the
remaining reason a fallback can still report the plugin as missing).

## 4w. Data assets: two paths, one boundary

`ue_blueprint_export` reads event graphs, so a DataTable has nothing for it. That is not the same as
"the asset has no content", and the old message said so badly: it blamed "a data-only asset, an
interface, or an enum/struct blueprint". Measured on a real project, **113 of 120 sampled packages
were materials and textures** — not Blueprints at all — so the sentence pointed at the wrong thing.

### Headless: `extractAuthoringTable`

`@ue-shed/uasset-inspection-wasm` decodes a **DataTable** into an authoring-table snapshot (contract
`unreal-authoring` 2.1): rows, the row struct, parent tables, and each field as a typed value
(`bool`, `int`, `float`, `name`, `enum`, `object_ref`, `row_reference`, `vector`, `array`, `map`,
`struct`, `unsupported`). `ue_data_export action:export` normalises that and can render it as
Markdown, one block per row.

This path is written to the shipped contract and unit-tested against synthetic snapshots. **No
DataTable existed in either project available here**, so the wasm extraction itself was never
observed — only the normalisation and rendering that follow it.

### What the runtime cannot do

A DataAsset stores its values *in the package*, not in its class. The runtime reports
`package contains no supported DataTable export` for one, and `inspect` returns nothing at all for
the `UserDefinedEnum` assets tested. So neither a DataAsset nor an enum can be read headlessly with
the tools available here.

For a Blueprint-created DataAsset the shape would be in the Blueprint's `definition` (which the
existing parser reads), but **no such asset existed in the project either** — 901 packages scanned,
zero whose parent class derives from `DataAsset`.

### Two tools, because the two paths cost different things

The offline reader and the editor reader answer different questions at wildly different prices, so
they are separate tools rather than one action with a hidden fallback:

| tool | cost | reads |
| --- | --- | --- |
| `ue_data_export` | ~160 ms | what the **package stores**: properties serialised into it, DataTable rows |
| `ue_data_export_editor` | a session (~30–60 s) | every **reflected** property, including those left at their class default |

The difference is not padding. On the same asset the offline reader returned **4** properties and the
editor returned **7**: the three the editor added were never overridden, so they are not in the
package at all. Both answers are right; only one is free.

A hidden fallback would have made a 160 ms call occasionally take a minute, which is worse than
either. So when the offline path cannot read a package it does not start an editor — it names the
editor tool. And the editor tool resolves the asset path **before** starting the session, so a wrong
path fails in about a millisecond.

### Editor: the generic reader

`action:dump` runs a small Python script in a headless editor and walks the loaded asset's reflected
properties. This is the only path that sees stored values, and it works — verified on a real DataAsset:

```
class: AircraftPartRegistry · 7 properties
  battery_catalog = object_ref /Game/AircraftParts/Battery/DA_BatteryCatalog
  frame_catalog   = none
```

One bug came out of that run: an unset property was reported as `{"kind":"float","value":null}`
because Python's `None` fell into the numeric branch. It reads as "a number that failed to load",
which is a different and more alarming claim than "unset". `None` now has its own kind.

### A package's primary object is not its first object

`objects[0]` was wrong for two shapes that dominate real projects:

- A **Blueprint** package starts with the `Blueprint` asset, whose properties are its own internals
  (`ParentClass`, `UbergraphPages`, `SimpleConstructionScript`). The values a user set live on the
  class-default object named `Default__<Name>_C`.
- A **component-heavy** package can start with a component, so a Blueprint named `GroundCamera`
  reported `ArrowComponent` as its class.

The selection is now: the `Default__` object, else the `Blueprint` object, else `objects[0]`. For a
Blueprint the reported class is its **parent** — `GameModeBase`, `Character` — because "Blueprint"
is not an answer to "what is this". Verified on real assets:

```
MyGameMode.uasset    -> GameModeBase (Blueprint) · DefaultPawnClass = Pawn_ParentDrone_C
GroundCamera.uasset  -> Character (Blueprint)     · 7 class-default properties
DA_PartRegistry      -> AircraftPartRegistry      · 4 stored properties
```

Two rendering lessons came with it. A resolved reference carries `object_name` in its `fields`, and
printing the raw fields object buried a name inside thirty characters of JSON. And an *unresolved*
reference arrives as a bare import index, which rendered as `46` — indistinguishable from an integer
property. It is now `#46 (unresolved ObjectProperty)`.

### The constant across both

`inspect` reports `kind: 'UObject'` for almost everything; the **class path** is the discriminator.
And a package carries its primary asset plus every dependency, so reporting all classes produced a
wall of forty `MaterialExpression*` names. Only the primary class is named, with the rest counted.

## 4t. Three ways attribution was silently empty

The attribution feature was reported as "always 0/0/0". It had three separate causes, and only the
first was a display bug.

### 1. Nothing ever claimed a file

A claim was only created by an explicit `ue_workspace action:claim`. Nothing did, so every error was
`unowned` by construction: `mine` and `others` could not be non-zero no matter what the session did.

A write is the clearest possible statement of ownership, so **`ue_edit` now claims what it writes**
(`note: 'auto: written by ue_edit'`). Verified end to end: an edit claims the header, a deliberate
type error in it fails the build, and the result reads `✕ 编译失败 · 2 error · 你 2` with both errors
attributed to the calling session. Claims linger, so `action:release` still exists.

### 2. The counts were shown when there was nothing to count

A successful build has no errors, so 0/0/0 is correct — but printing it reads as "your changes were
not detected". The block is now shown only when `errorCount > 0`, and when every error is unowned it
says why: *"No session has claimed these files, so ownership is unknown."*

### 3. The wording counted the wrong thing

"你自己的变更" (your changes) made it look like a change tracker. It counts **errors by owner**, and
now says so.

## 4u. An editor this plugin did not start

The lease model only knows sessions it started. An editor opened from Explorer or by the AgentLink
bridge holds the project's DLLs and is invisible to `EngineGate`, so a build of that project would
run for minutes and then fail at link with LNK1104.

`ue_compile` now checks first. Windows `tasklist` gives image names and PIDs but **not** command
lines, and `wmic` is gone from current Windows 11, so the query is PowerShell CIM — a few hundred
milliseconds, skipped when nothing matches. The refusal reuses the busy shape with
`UE_EDITOR_OPEN`, names the pid, and offers the three ways out (close it, use `ue_editor_session`,
or `ignoreOpenEditor: true`).

Detection is best-effort: if the query fails the caller is told `available: false` and the build
proceeds. Refusing a build because a process query broke would be worse than the link error it was
meant to prevent.

## 4v. Compiler diagnostics are not UTF-8

MSVC localises its messages. On a Chinese Windows it writes **GBK**, and the capture decoded the
buffer as UTF-8 — so every compiler error arrived as replacement characters:

```
"Broken": δ֪д˵          ← what the tool reported
"Broken": 未知重写说明符   ← what the compiler said
```

`decodeProcessOutput` decides by proportion, because a *truncated* UTF-8 tail also fails strict
validation: a few bad bytes is a cut multi-byte character and the text is still UTF-8; many means the
bytes were never UTF-8, and GB18030 is tried. Both directions are tested, including the cut tail,
which must keep its text and lose exactly one character.

## 4s. Two leases, not one

The original model took **one exclusive lease per engine root** for everything. That is correct
for builds and wrong for editor sessions, and the difference is not academic: it meant an editor
session on `FPVSkyline` blocked a build of `FPVSkylineMobile`, which the engine does not require.

### What actually contends

| Resource | Held by | Why |
| --- | --- | --- |
| `engine:<root>` | **builds only** | UnrealBuildTool is single-instance per engine install: `BuildMode` declares `ToolModeOptions.SingleInstance` and the mutex name comes from the UBT assembly path (`UnrealBuildTool.cs:446`). Two builds against one engine serialize inside UBT regardless of project. |
| `project:<path>` | builds **and** editors | A running editor holds that project's `UnrealEditor-<Name>.dll`, so a build of *that* project cannot link (LNK1104). A build of a different project links different DLLs. |

So a build takes both; an editor takes only the project. `editor(A)` no longer blocks `build(B)`,
and `editor(A)` still blocks `build(A)`.

### Order: project first

Acquiring the engine first would mean a build blocked on its own project sits holding the engine
and stalls every other project. Taking the project first means a blocked caller holds nothing —
verified by a test that starts a blocked build and then asserts another project's build still
acquires the engine.

### A missing project must not open a hole

An editor with no `projectDir` takes **no** project lease. Left as written, a call site that
forgot to pass one would silently lose the LNK1104 protection. So when the project is absent the
editor falls back to the engine lease: coarse, but the safe direction. The old single-lease test
still passes for exactly that reason.

### What the busy answer says now

The message distinguishes the two cases, because the fix differs: *"an editor session is using this
project"* (wait, or build a different project) versus *"a build is building against this engine"*
(UBT is single-instance; wait or use another engine).

## 4r. Output schemas are enforced by the Host, and it caught two shipped bugs

A tool returns a value, and the Host validates it against the tool's declared `output.schema`
before the caller sees it. With `additionalProperties: false`, a returned key that is not declared
rejects the **whole call** with `returned invalid output`.

My unit tests called `execute` directly, so they never went through that check. Two tools shipped
with drifted returns:

| tool | what it returned | what the schema required |
| --- | --- | --- |
| `ue_compile` | an undeclared `meta` object | no `meta` — so every real call failed with `value.meta` |
| `ue_symbols` | `exists`, `members` from the new slot branch | `found` and `mode`, neither `exists` nor `members` |

The first one mattered: `meta` is what the chat card reads, so **every real `ue_compile` call in the
Host was failing** while the direct calls in this session succeeded. The second was a branch I added
without re-reading the schema it had to satisfy.

### `null` is not a string

The Host's check is a type check, so a declared `string` field that receives `null` fails just as
hard as an undeclared key:

```
ue_compile ❌ environmentChanged[].owner must be a string
```

Three sites sent `null` to say "unknown":

| where | field | fix |
| --- | --- | --- |
| `build-attribution.js` | `environmentChanged[].owner` — an unclaimed file | omit the key; the renderer prints `(unclaimed)` |
| `crash.js` | `crash.exitCode` on a dump with no code | omit the key |
| `editor-session.js` schema | `severity` declared twice | one declaration |

The schema authoring surface has no nullable type, and adding one would push the burden onto every
consumer. **Absence is the encoding for "unknown"**, and every renderer already branches on the
field being missing.

These were invisible because the arrays are empty in the normal case: `environmentChanged` only
appears when something changed, and `crash` only when something died. An empty array hides shape
bugs, so the test injects the edge values into a real result and validates that — the exact
`environmentChanged` item the field report showed.

### The guard

`defineTool` now validates its own output when `UE_CODE_PIPELINE_VALIDATE_OUTPUT=1`, naming the tool
instead of a bare `value.x` path. `test/output-schema.test.mjs` sets that flag and exercises every
tool that can run cheaply, plus the paths that only exist on failure:

- `ue_compile` — a real build, checking that `meta` is declared and its status is one of the four.
- `ue_editor_session` — a real five-second timeout, checking the timeout shape.
- `ue_symbols` — the engine-slot branch and a miss.
- `ue_slate_verify` — presets, evaluate, compare, audit, and a refused record.
- `ue_edit` — a dry run per structural action, including a missing-file failure.

A failure path is checked too: a tool that reports `success: false` must still satisfy its own
schema, because that is the output a user is most likely to hit when something is wrong.

**The lesson is mechanical:** a test that calls `execute` is not a test of what the user receives.
The Host's validation belongs in the suite, not in the field.

## 4q. The Slate loop, end to end, and what it proved

The whole chain was run for real against UE 5.8 in a scratch project
(`dsh-unreal/slate-probe`, kept as the working reference):

`scaffold_slate` → `capture_spec` → UBT build → headless automation → PNG → `record` → `audit`.

**Four defects were found only because it actually ran.** Each one would have shipped as a
plausible-looking feature.

### 1. `SLATE_BEGIN_ARGS` needs a body

```
SSlateProbe.h(15,5): error C2143: 缺少";"(在"}"的前面)
    SLATE_END_ARGS()
```

The macro ends with `FORCENOINLINE FArguments()` and no closing brace
(`Widgets/DeclarativeSyntaxSupport.h:63`), so the constructor's `{}` belongs to the caller. The
scaffold now emits it. **Every generated widget had this bug**, and no amount of reading the
scaffold would have caught it.

### 2. `SWidget` has no `Resize()`

The capture spec called `Root->Resize(...)`. It does not exist on `SWidget`; layout is driven by
the window. Removed, and the measurement now happens after the window owns the content.

### 3. A game module needs an entry point

```
游戏模块"SlateProbe"加载后无法被成功初始化
```

`IMPLEMENT_PRIMARY_GAME_MODULE` was missing, so the editor refused to initialise the module and
the automation queue never started. That is a property of *building a project*, not of the
plugin — but it is the kind of thing a caller will hit, so it belongs in the notes.

### 4. `-nullrhi` produces a black frame that reports success

This is the important one. `ue_verify` passes `-nullrhi` for determinism. Under it,
`TakeScreenshot` returns a **correctly sized, completely black** buffer and `true`. The first
successful run produced a 17,154-byte all-black PNG with `{"ready":true}`.

So "the capture call succeeded" is not evidence of content. The spec now scans the buffer for a
single colour and refuses **before writing the file**, naming the likely cause. Verified both ways
in the same project:

| run | result |
| --- | --- |
| `-nullrhi` (default) | test **fails**: *"The captured frame is a single colour, so it shows nothing. Run the editor without -nullrhi."* |
| `nullRhi: false` | test **passes**, 24,096-byte frame showing the generated `Audio` / `Video` rows |

`ue_verify` and `ue_editor_session` gained a `nullRhi` parameter (default true, because that is
the right default for everything that does not read pixels).

### What the frame proves

The captured PNG is a real Slate frame of the generated widget: window title `SlateCapture`, the
`Audio` and `Video` rows from the `vbox_list` preset, window chrome. `read_image` reported the same
`sha256:023ceccc…` that `action:record` bound into the audit record, so the "pass" is tied to pixels
that can be re-identified.

### Still not proven

- The geometry snapshot a `generate_spec` test emits has not been produced by a real run; only the
  capture spec ran.
- The scratch project is a minimal 6-file project. A real project's include order and module
  layout differ, and the duplicate-header defect in `FPVSkylineMobile` (two *different* classes in
  same-named headers, both included) blocks that project from compiling at all — unrelated to this
  work, and left untouched.

## 4p. Frame-bound verification

A screenshot alone is an album. A conclusion is only auditable when it is tied to the exact pixels it
was read from, so the artifact this layer produces is **frame + issues + content hash**, stored
together.

### What the installed engine actually provides

Every API below was read from `E:/Epic Games/UE_5.8`. Two of them are easy to get wrong:

| API | Fact |
| --- | --- |
| `FSlateApplication::TakeScreenshot(TSharedRef<SWidget>, TArray<FColor>&, FIntVector&)` | `SlateApplication.h:1074`; the doc comment says the buffer is **BGRA** |
| `ERGBFormat::BGRA` | `IImageWrapper.h:84` — *"is ERawImageFormat::BGRA8 and FColor"*, so the `FColor` array needs **no channel swap** |
| `FSlateApplication::ForceRedrawWindow(const TSharedRef<SWindow>&)` | `SlateApplication.h:1066` — the readiness primitive |
| `IImageWrapperModule::CompressImage(TArray64<uint8>&, EImageFormat, const FImageView&, int32)` | `IImageWrapperModule.h:67` |

**`USlateInspectorToolset` is still absent from this installation.** I searched
`Engine/Source/Runtime/SlateCore`, `Runtime/Slate`, and the `Developer`/`Editor` module lists; the only
Slate inspection module present is `SlateReflector`, which exposes navigation-event simulation alone.
A documentation page existing elsewhere does not change what this engine can link against.

### Readiness, not sleep

A frame taken before layout is a frame of the previous state. So the generated spec asserts what it
can observe — Slate initialised, window shown, `SlatePrepass` + `Resize` done, `GetDesiredSize()`
non-zero — then calls `ForceRedrawWindow`, and only then captures. A failed precondition writes a
status JSON with the reason and calls `AddError`, so a failure is a message rather than a black PNG.

### One issue shape

Deterministic checks report `expected`/`actual`; a vision read reports prose. Both normalise to
`{ severity, widgetHint, observation, suggestedFix, rule, frameHash }`, so a consumer does not branch
on which producer ran. The precise fields are kept alongside, not discarded.

### The audit binding

`ue_slate_verify action:record` hashes the PNG (`sha256:` of the bytes), stamps every issue with that
hash, and writes a record to `Saved/AgentScratch/slate-verifications/`. `action:audit` lists them,
filterable by frame hash. A verdict whose frame is gone is visibly not auditable, and a re-captured
frame with different pixels is a different frame.

### Why there is no vision call in the plugin

Judging a frame needs a vision model, and this plugin does not call one: an earlier constraint was
that tools hold no LLM logic, and a hidden model call would make the verdict depend on something the
caller cannot see. The seam is a file path — the plugin produces the PNG and the `frameHash`, and the
agent reads the image with whatever vision tool it has (here, `modlens_read_image`), then returns
issues in the same shape via `action:record`.

What has **not** been verified: the generated capture spec has never been compiled. Every API in it
was read from the installed engine, but the file as a whole has not been through a compiler, and no
frame has actually been captured in this session.

## 4n. What the user sees

A tool that reports only through the model is invisible: the user watches a transcript and cannot
tell a build that recovered on a retry from one that needs a decision. The plugin contributes two
things to the Web client: a header affordance, and a **keyed tool row** for its two long-running
tools.

### The rendering surface

`tool.call.toolview` is a keyed slot dispatched by **wire tool name**. Registering
`{ name: 'tool.call.toolview', key: 'ue_compile' }` replaces the generic row for that tool and
nothing else; an unclaimed name keeps the generic row, and a typo simply never renders. The
registration declares only `key` — that is all the slot's `registerOptions` defines.

The view receives the call at `preparing`, `start` and `result`. At `result` it gets
`ToolResultNode`, including `meta`.

### `meta` is projected, not returned

The Host builds a tool result as:

```js
let meta
if (tool.output.presentationMeta !== undefined) {
  meta = tool.output.presentationMeta(exec.arguments, value)   // ← the only channel
}
```

A `meta` key on the returned value is **ignored**. Returning it looked correct, passed every direct
`execute` test, and left the card permanently in its pre-result state: the transcript showed
"重试中" during the call and never resolved, and expanding it showed `0 / 0 / 0` because the
component fell back to empty counts.

The fix is a declared projection — `presentationMeta: (_args, value) => value.meta` — forwarded by
`tool-kit` so plugins can supply it.

**Two lessons, both about false confidence.** Calling `execute` in a test never exercises the Host's
result path, so both this and the `additionalProperties` bug were invisible to a green suite. And the
card's fallback label made the failure *look* like a normal transient state: a missing projection
rendered as "retrying", which is exactly what a user would wait out. It now reads
`已结束 · 无状态数据` — a result with no metadata is a defect, not a phase.

### Why the tool returns `meta`

The rendered text of a tool result is written for the model: prose it can act on. A card needs a
status, a count, an owner, a `file:line`. Re-parsing the rendered text for that would break every
time the wording changed.

So `ue_compile` and `ue_editor_session` return a `meta` object beside their value. The Host records
it on the `tool/result` event, `ToolResultNode.meta` hands it to the view, and the card reads it
directly. It is bounded — counts, the first twelve diagnostics, never a log — because it is stored
in the session log and replayed.

### Four states, not one red badge

| state | colour | meaning | what the user does |
| --- | --- | --- | --- |
| `ok` | success | a clean build | nothing |
| `recovered` | success + retry mark | succeeded after a retry | nothing; the retry count is visible |
| `others` | brand/info | every error belongs to another session | wait, or claim the file |
| `needs-action` | error | mine, unowned, timed out, or crashed | open it and act |

`others` is deliberately not red. A build that failed only because another session broke its own
file is not this session's problem, and colouring it as a failure is what teaches users to ignore
red.

`timedOut` and a crash are kept as separate readings of `needs-action`: one means the deadline was
too short, the other means the engine is unstable. Collapsing them into one red ✕ would hide which
question to ask. An `ensure` is reported separately again, because it is handled, not fatal.

## 4m. Source encoding and documentation

The failure mode here is not "the agent chose the wrong encoding". It is that **the encoding
changes without anyone noticing**. An LLM emits UTF-8; a UE project on a Chinese Windows install
is often GBK while the editor reads UTF-8. One write silently replaces every Chinese comment with
U+FFFD, and nothing fails to compile. With several agents taking turns, the encoding oscillates
between UTF-8, GBK and BOM'd UTF-8 and nobody owns it.

The reference project shows the drift already exists: **600 UTF-8 (no BOM) and 326 UTF-8 with
BOM** source files, with no `.editorconfig` stating which is correct.

### Transparent at the boundary

`src/lib/encoding.js` does one job: decode what the file *is*, encode back to what it *was*.

- **Read** — BOM first, then the UTF-16-without-BOM pattern (ASCII encoded as UTF-16 is valid
  UTF-8, so this must be checked before UTF-8 validation; it is the C4821 case), then strict
  UTF-8, then GB18030 / Shift-JIS / Big5 / EUC-KR.
- **Ambiguity is reported, not hidden.** GBK and Shift-JIS accept the same bytes, so the detected
  label carries a confidence and the alternatives. GBK content generally detects as `gb18030`
  (a superset), which round-trips byte-identically.
- **Write** — re-encode to the original label and BOM state. If the target cannot represent the
  new text, the write is **refused** (`UE_ENCODING_LOSSY`) instead of writing `?`. A silent
  substitution is exactly the corruption this layer exists to prevent.
- **Style** — line endings and indentation follow the file, not the agent: an agent writing LF
  into a CRLF file gets CRLF. Only leading whitespace is touched, and lines inside a raw string
  literal are skipped, because there the indentation is content.

### `.editorconfig` as the source of truth

`ue_workspace action:editorconfig` reports or writes one; `action:normalize_encoding` surveys
every source file's encoding and converts them to the declared charset (dry run by default —
converting rewrites every byte, so it should be reviewed).

The write guard refuses a file whose existing encoding contradicts the declaration. A claim about
encoding in a document is worthless; a gate is not.

### Documentation

Agents drop Doxygen comments when they rewrite a function, and format new ones inconsistently.
`ue_edit` does not police prose, it changes what is default:

- `add_ufunction` and `scaffold_class` emit a Doxygen block with the **real parameter names** and
  `TODO` placeholders, so the agent fills in rather than choosing a format.
- Every edit reports Doxygen blocks that existed before and no longer exist after. Moving a
  comment with its function is not a loss; deleting the text is. It warns, never blocks.

## 4l. Contracts, layered memory, and checks

A convention that lives only in someone's head is enforced by review, and review is what an
agent does not get. These three pieces turn a convention into something read *before* the work
and verified *after* it.

### Contracts (`ue_spec`)

Markdown with a frontmatter block under `Memory/contracts/<Module>.md`:

```yaml
module: Gameplay
depends: { allow: [Core, Engine], forbid: [UnrealEditor] }
interfaces:
  - kind: class
    name: UGameplayComponent
checks: [dependency-direction, interface-signature, naming]
```

The frontmatter parser is a deliberately small subset (scalars, flow lists, block lists,
list-of-maps) that **reports a line number** rather than guessing at anything else. A contract
that silently parsed wrong would make `ue_check` enforce rules nobody wrote.

### Checks (`ue_check`)

Five mechanical rules, each reporting a file, a line and a fix:

| rule | what it catches |
| --- | --- |
| `dependency-direction` | a module depending on something its contract forbids |
| `dependency-whitelist` | a project module outside the allowed set |
| `interface-signature` | a promised interface that no longer exists, or is declared but undefined |
| `naming` | a reflected type whose prefix contradicts its kind or base |
| `duplicate-declaration` | two headers with one name (UHT's hard failure), or a type declared twice |

A rule that cannot be evaluated reports `skipped` **with a reason**. A green check that never
ran is worse than a red one.

### Layered memory (`ue_memory`)

The single-file design had a failure mode that grows without bound: every fact in every
session's prompt until the memory stops fitting and stops being read. It is now two layers:

- `Memory/AGENT_HOT.md` — a short constitution, always injected, carrying the routing rule.
- `Memory/modules/<Module>.md` — details, read when that module is being changed.

Entries may record the **source file** they were learned from. When that file changes, the entry
is returned as `stale: true` and the prompt says "confirm before relying on it". Knowledge that
outlived the code it describes is the expensive kind of wrong.

The legacy `Tools/AGENT_MEMORY.md` is migrated into the hot layer on first read, so nothing
recorded before the split is lost.

`Memory/` is project state: `ue_workspace` classifies it as standard, and `harden` emits
`!Memory/` so a broad ignore rule cannot swallow it.

## 4k. Multi-agent attribution

The engine lease serializes builds. It does not answer the question that actually decides
whether parallel agents cooperate: **whose change is this error?** A flat error list invites
an agent to fix files another session is mid-way through, which hides that session's bug or
amplifies it.

Three behaviours, none of which change the build itself:

**Rule 1 — attribute the errors.** `ue_compile` returns `attribution` split into `mine`,
`others` (each with `owner`) and `unowned`, plus `instructions` saying what to do about each
non-empty group. The default action becomes "fix your own group".

**Rule 2 — a claim on a broken file must be crossed deliberately.** The write guard refuses a
write when the target is claimed by another session *and* that file appears in the last
build's errors, with a message naming the owner and the way to take the work over. A claim
alone is not a lock: only the combination of "they own it" and "their change is failing the
build" blocks.

**Rule 3 — report that the ground moved.** Before a build, `ue_compile` compares the current
file metadata against the snapshot taken at the last build and lists files outside this
session's write set that changed, with the owning session. A timeline signal, not a lock.
`environmentChanged[]`.

**Claims are not a new tool.** `claim` / `release` / `claims` are actions on `ue_workspace`,
so the tool count is unchanged. The table lives in `Saved/AgentScratch/claims.json`, so a
second DSH process can read it; it is a coordination hint, not a mutex.

**Two subtleties found by testing:**

1. Claiming a subdirectory must not delete a broader claim — doing so stripped the other
   session of every file it owned. Specificity decides ownership instead, and an exact-path
   claim is the only one that is replaced.
2. A Unreal build error rarely names the offending file: a UHT failure points at
   `Intermediate/...uhtmanifest` and puts the colliding headers inside the message. Without
   reading those paths back out, nothing would ever be attributable. `sourceFilesInMessage`
   recovers them, and the guard blocks the header the caller would actually edit rather than
   the intermediate file the diagnostic named.

**Limit, stated:** attribution depends on claims existing. A session that never claims
anything owns nothing, and every error about its files is reported as unowned.

## 5. Blueprint export: the fallback ladder and its decision logic

The earlier version said "fall back to the editor" without defining failure. It is now
explicit, and every step is reported.

```
assetPath
  │
  ├─ 0. resolve /Game/A/B → <project>/Content/A/B.uasset
  │     miss → reason=asset-not-found        (no editor session is spawned: a wrong
  │                                            path cannot be fixed by one)
  │
  ├─ 1. headless parse (WASM, no editor)
  │     ok with ≥1 node → source=uasset, exitCode=0
  │     failure is classified as one of:
  │       unsupported_version  → step 2
  │       failed (malformed / empty graph / non-Blueprint) → step 3
  │
  ├─ 2. resave once (ResavePackages) then re-parse headlessly
  │     Only package-version failures come here; a malformed node layout is not
  │     fixed by rewriting the asset.
  │     ok → source=uasset
  │
  └─ 3. editor fallback (Python + Json Blueprint Utilities)
        ok → source=editor, coverageGaps says pins/flows are unavailable
        Json Blueprint Utilities disabled → reason=json-plugin-missing
        session timed out              → reason=editor-timeout
        engine busy with a build       → reason=engine-busy
        otherwise                      → reason=editor-failed
```

`ladder[]` records each step with `{step, ok, detail}`, so a failure shows what was
tried and why each attempt did not answer. `reason` is a stable code so a caller can
branch on it instead of matching prose.

The editor fallback cannot recover pins: `UEdGraphPin` has no `UCLASS`, so Python
reflection reaches the node but not its pin array. `flows` stays empty and
`coverageGaps` states it. No execution order is ever invented.

## 6. uasset reader version support

`@ue-shed/uasset-inspection-wasm@0.34.1` is the headless reader. Measured on this
machine:

| Asset set | Result |
| --- | --- |
| `FPVSkylineMobile` (UE 5.8 project), 33 `BP_*` assets | 33/33 parsed, 5706 pins, 1757 links |
| `FPVSkyline` (UE 5.8 project), 92 `BP_*` assets | 88 parsed; failures were UE4-era saves and one non-Blueprint asset |

So UE 5.8 packages are supported. Packages saved by an older engine may be rejected as
`unsupported_version`; that failure is reported as its own reason and drives the resave
step, never a generic "parse failed". Reading those packages directly would require the
per-custom-version field skipping that CUE4Parse and the `rust-uasset` crate implement —
neither is reachable from a JS bundle, which is why the ladder exists.

## 7. Concurrency outside the engine lease

The engine lease covers builds and editors. Two other shared files needed their own
guarantee, because two DSH processes can still touch them at once:

- **Cache** (`Saved/AgentScratch/.ue-code-pipeline-cache`): written to
  `<name>.json.<pid>.tmp` then `rename`d, which is atomic within a volume. Two racing
  writers produce one complete file, never a torn one.
- **Memory** (`Tools/AGENT_MEMORY.md`): rewritten via temp + `rename`, and entries are
  deduplicated by text so two sessions adding the same fact cannot duplicate it. The
  format is append-only with stable ids, so a concurrent writer's entries are not lost —
  the last writer wins on the whole file, which is why the render is deterministic.

A cross-process lock on the memory file is *not* implemented. It would need a lock file
protocol, and the failure mode without it (one session's newest fact overwriting another
session's simultaneous append) is rare and recoverable by re-reading. Stated here rather
than claimed away.

## 8. Log reading

- Cursors are byte offsets into one file. If the file is **rotated** (live log renamed
  to a dated backup, a fresh file created), a cursor can point past the end. That is
  detected, `staleCursor: true` is returned, and the read restarts from the beginning
  with a note to re-`list`.
- A trailing **partial line** is withheld and `partialLinePending: true` is returned, so
  line boundaries stay honest while the editor writes.
- De-duplication compares lines with the `[timestamp][frame]` prefix stripped, collapses
  runs by default, and can aggregate across the whole slice.

## 9. Timeouts

Defaults: `compileTimeoutSeconds` 1200, `editorTimeoutSeconds` 600. A cold full build of
a large UE project routinely passes ten minutes and a batch commandlet passes five, so
the earlier 600/300 defaults could expire on a healthy build.

A build that consumed more than 80% of its deadline returns `nearTimeout: true`, which
warns before the wall instead of at it.

## 10. Known limits

- The engine lease is per DSH process. Two independent DSH processes fall back to UBT's
  own mutex, which still serializes builds but does not interlock build and editor.
- `ue_similar` indexes declarations only, so an override defined in a `.cpp`
  (`BeginPlay`, `Tick`) does not match a `member` search.
- The editor fallback cannot read pins (see §5).
- `ue_project` hazard detection reports duplicate header names and a missing
  `.gitignore`; it does not claim to find every project hazard.
- `-NoLiveCoding` is reported in `flags[]`; an older UBT that ignores it appears in
  `ignoredFlags[]` when UBT names the argument it did not understand.