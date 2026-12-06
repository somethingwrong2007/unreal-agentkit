# Unreal AgentKit — contracts and mechanics

Headless Unreal orchestration for translating Blueprints into C++: build a target,
run a headless editor session, and export a Blueprint as data an agent can read.
No MCP client, no editor kept resident, no raw T3D.

## Tools

| Tool | Purpose |
| --- | --- |
| `ue_compile` | Build one Unreal target with UnrealBuildTool; returns structured diagnostics. |
| `ue_editor_session` | Run one `UnrealEditor-Cmd` commandlet or Python script; the process exiting ends the session. |
| `ue_blueprint_export` | Export a Blueprint as `n2c_json` or `markdown` with an execution-flow projection. |
| `ue_asset_op` | Create, duplicate or move an asset headlessly, then save it. |
| `ue_log` | List, read or follow Unreal logs — live and from earlier sessions — with repeat collapsing. |
| `ue_workspace` | Audit stray files and Content pollution, create the agent scratch/tools areas, and harden `.gitignore`. |
| `ue_symbols` | Report a type's reflected surface: parent, UPROPERTY/UFUNCTION specifiers, includes, module. |
| `ue_similar` | Find prior art: which existing classes already solve a similar problem, and why each matched. |
| `ue_memory` | Record and recall durable project knowledge so a later session does not rediscover it. |
| `ue_project` | One-call summary: modules, targets, engine, memory, cache and build hazards. |
| `ue_verify` | Run automation tests headlessly and return a structured pass/fail list. |
| `ue_asset_refs` | Who references an asset, and clear the redirectors a move left behind. |
| `ue_navigate` | Definition, references, callers, hierarchy and impact, from a C++ index instead of grep. |
| `ue_read_symbol` | One symbol's body plus its callers' signatures, instead of a whole file. |
| `ue_edit` | Structural edits: UPROPERTY/UFUNCTION, includes, class scaffold, Build.cs dependency. |
| `ue_spec` | Read or write a module contract: allowed dependencies, promised interfaces, required checks. |
| `ue_check` | Run a contract's checks and return pass/fail with the file and line of each violation. |

## Compile isolation between agents

There is one exclusive lease per **engine**, not per module. UnrealBuildTool is
single-instance per engine install (`BuildMode` declares `SingleInstance`, and its
mutex name comes from the UBT assembly path), so every build from one engine
serializes inside UBT regardless of project or module; a build also compiles every
module of its target, so a module is not a build scope.

Both operations ask for that one lease:

- `ue_compile` holds it as a **build**.
- `ue_editor_session`, `ue_asset_op` and the blueprint editor fallback hold it as an
  **editor** session.

So a build and an editor session cannot overlap — which is the real conflict, because
an editor session holds the module DLLs open and a concurrent link fails with LNK1104.
A waiting caller is queued and, if it times out, gets `UE_ENGINE_BUSY` naming the holder
instead of a link error. Different engines do run concurrently.

`module` remains a **label** in the result; it is not a lock key.

## Windows DLL locks and Live Coding

A running editor, or Live Coding holding the module DLLs, makes the link fail with
`LNK1104` on a `.dll`/`.pdb`. Builds pass `-NoLiveCoding` so a headless build does
not depend on the editor's patchable binaries, and a detected lock is retried with
backoff (3 attempts by default, disable with `retryOnDllLock: false`). The result
names the held file and the next action instead of surfacing a bare link error.

## Asset operations

`ue_asset_op` runs `EditorAssetLibrary` / `AssetTools` inside a headless editor
session. Measured behaviour, not assumed:

- **duplicate** copies in memory only. The tool always calls `save_asset`
  afterwards, because without it the package is absent from disk and no other asset
  can reference the copy. The source asset is left untouched.
- **move** goes through the asset tools, so dependents keep resolving; the old path
  stops resolving immediately. If a redirector does remain, the result says so.
- **create** needs a *concrete* class. `UDataAsset` and `UPrimaryDataAsset` are
  `UCLASS(abstract)`, and an instance of one is nulled out on save. Pass
  `assetClass` as a concrete Blueprint class path such as
  `/Game/Data/BP_MyData.BP_MyData_C`; passing `DataAsset` returns a clear error
  rather than a silent no-op.

## Memory: the amnesia fix

The most expensive failure is not a wrong edit but rediscovery: every session relearns
which target builds, which headers collide, why Live Coding is off, what was already
abandoned. `ue_memory` stores that in `Tools/AGENT_MEMORY.md` — inside the project,
tracked by git, plain Markdown, so a human can read and correct it in a diff.

Six kinds are recognised: `convention`, `pitfall`, `decision`, `build`, `asset`,
`dead-end`. Entries are append-only with stable ids and deduplicated by text, so two
sessions cannot silently clobber each other's notes. The file is capped at 400 entries,
dropping the oldest first.

The memory is also injected into the system prompt each session (a bounded summary),
so the agent starts already knowing the project instead of asking again.

## Concurrency outside the engine lease

Two more shared files can be touched by two DSH processes at once:

- **Cache** — written to a `.tmp` file beside the target then `rename`d, which is atomic
  within a volume, so a race leaves one complete file rather than a torn one.
- **Memory** — rewritten via temp + `rename`, with entries deduplicated by text so two
  sessions adding the same fact cannot duplicate it. A cross-process lock on the memory
  file is *not* implemented: the worst case is one session's newest append being
  replaced by another's, which is rare and recoverable by re-reading.

## Cache

`ue_symbols` and `ue_similar` scan every header, which costs about a second. Both are
cached under `Saved/AgentScratch/.ue-code-pipeline-cache`, keyed by a fingerprint of
each file's path, mtime and size — any edit invalidates the entry, so stale data is
never served. Measured on a real project: a warm `ue_similar` call is **87× faster**
(2359 ms → 27 ms).

## One-call compile

`ue_compile` needs only `uprojectPath`. It reads the project's own `Source/*.Target.cs`
to pick the Editor target, derives the platform and configuration, and takes the
engine's exclusive lease (see *Compile isolation* above). Pass `target` to override and
`errorsOnly: true` to drop warnings from the error list when the result goes straight
into a fix attempt — their count and one example still arrive in `warnings[]`.

Defaults: 1200 s for a build, 600 s for an editor session; a build that used over 80% of
its deadline returns `nearTimeout: true`.

The target string is split into separate argv entries: `Target Platform Configuration`
is three arguments to UnrealBuildTool, and passing it quoted makes UBT see one unknown
target and fail with almost no output.

## Prior art

`ue_similar` ranks the project's reflected types against what the caller is building
and explains every match: base class, specifier, member name, or free-text terms. It
exists because the common failure is not weak generation but guessing — a mechanic with
several valid Unreal implementations invites an invented one that violates local
convention. Showing the project's own precedent removes the guess.

The index covers declarations only, so an override defined in a `.cpp` (`BeginPlay`,
`Tick`) will not match a `member` search. That limit is stated rather than papered over.

## Write guard

A pre-execute gate denies agent writes into `Binaries/`, `Intermediate/`,
`DerivedDataCache/`, and non-asset files under `Content/`, plus loose files at the
project root.

`Saved/` is neither all-allowed nor all-denied, because it mixes engine state with the
agent's own scratch. The rule is a table, not a heuristic:

| Under `Saved/` | Verdict | Why |
| --- | --- | --- |
| `AgentScratch/` | allowed | the scratch area this plugin uses |
| `Logs/` | denied | the editor writes and rotates it; read it with `ue_log` |
| `Crashes/` | denied | written by the crash reporter |
| `Autosaves/`, `Config/`, `Collections/`, `Screenshots/`, `SaveGames/` | denied | engine or per-user state |
| anything else | denied | not the scratch area | Each denial names the path to use
instead (`Saved/AgentScratch/` or `Tools/`). It applies only inside a directory that
contains a `.uproject`, and allows anything it cannot prove wrong — a false denial
costs more than a stray file.

## Agent workspace

An agent with nowhere to write puts scripts in the project root and `Content/`, and
the project stops being readable. `ue_workspace` fixes that with two destinations
that differ in git semantics on purpose:

| Area | Path | Git |
| --- | --- | --- |
| Scratch | `Saved/AgentScratch/` | ignored (inside `Saved/`) |
| Tools | `Tools/` | **tracked** — kept scripts are reviewed and committed |

`audit` classifies every top-level entry (`agent-scratch`, `user-data`,
`project-standard`, `unknown`), measures it, reports whether git ignores it, and
lists non-asset files under `Content/` that confuse the asset pipeline. `clean`
moves only confidently-classified scratch into `<Project>_AgentQuarantine` beside
the project — never deletes, and is a dry run unless `apply: true`. Anything it
cannot explain is reported and left alone. `harden` appends the missing ignore
rules with a `.bak` backup and explicitly un-ignores `Tools/`.

## Why writing UE code is slow, and what this addresses

Published analysis of agent workflows on Unreal converges on the same cause: the
failure is a *context gap*, not weak generation. Much of what you must know about a
UE class is not in its header — UnrealHeaderTool consumes `UCLASS`/`UPROPERTY`
before the compiler runs and synthesises members into `*.generated.h` — so an agent
reading source cannot see the reflected surface and guesses specifiers and includes.

`ue_symbols` closes that gap: it reports the parent, every `UPROPERTY`/`UFUNCTION`
with its specifiers, the includes to copy, and the owning module. The other reported
causes are covered by the verification tools: slow iteration loops (`ue_compile`,
`ue_log`), Live Coding holding module DLLs (`-NoLiveCoding`), and no way to inspect a
Blueprint's graph (``ue_blueprint_export``).

## Logs

`ue_log` reads the log files an editor writes under `Saved/Logs` directly, so it
works while the editor runs and on sessions that already ended. Three actions:

- **list** — the live log, every dated backup, and crash-time logs, newest first.
- **read** — a slice from a byte cursor (`fromByte`), returning `nextByte` so a
  caller reads only new bytes on the next call.
- **tail** — follows the newest log; with no cursor it starts from a bounded window
  at the end so the first poll does not re-read a large file.

A byte cursor is only meaningful inside one file. If the log **rotates** (the live log
becomes a dated backup and a fresh file appears), a cursor can point past the end: that
is detected and reported as `staleCursor`, and the read restarts from the beginning with
a note to re-`list`. A trailing **partial line** is withheld and flagged
`partialLinePending`, so line boundaries stay honest while the editor is writing.

De-duplication is on by default and is the point: Unreal repeats a message far more
often than it says something new. Runs of the same line (the volatile
`[timestamp][frame]` prefix is ignored when comparing) collapse into one entry with
a `×N` count, and `aggregate: true` folds scattered repeats across the whole slice.
`stats` reports how many lines were scanned, filtered and collapsed, so the caller
can tell "quiet" from "hidden". Filters (`severity`, `contains`, `regex`) narrow
further. `ue_editor_session` and `ue_asset_op` return `logPath` so a caller knows
which file to follow next.

## Crash reports

When a tool spawns an editor and that session dies, the result carries a structured
`crash` record: kind, message, exit code, the crash report path, and a next step.
Detection combines log signatures (`=== Critical error: ===`, `Unhandled Exception`,
`Assertion failed`) with Windows NTSTATUS exit codes (access violation, stack
overflow, DLL failures) so a crash is caught even when the log tail was truncated.

Detection covers both platforms: Windows NTSTATUS codes (access violation, stack
overflow, DLL failures) and POSIX signals (SIGSEGV, SIGABRT, SIGBUS, SIGILL, SIGFPE), so
a Linux headless build that dies by signal is not mistaken for an ordinary non-zero
exit. The record also carries `stack[]`, frames pulled from the log text — the crash
report itself is XML plus a minidump, which an agent cannot read.

Two deliberate boundaries:

- A **timeout** is this plugin killing the process. That is reported as `timedOut`,
  never as a crash.
- An **ensure** is a handled assertion the editor survived. It is reported as an
  `ensure` warning, not a crash, so a normal-but-noisy run is not mislabelled.

Only sessions this plugin started are inspected. A crash of an editor the user was
running themselves is never scanned, attributed, or reported.

## Teardown

A timeout never just sends a signal. The session's process tree is killed
(`taskkill /PID <pid> /T /F` on Windows, the process group on POSIX), then the
plugin polls until no `UnrealEditor-Cmd` instance remains, so no stale
single-instance lock blocks the next launch. `timedOut` and `exitCode` are always
reported.

## Whose error is it

When several agents work in one project, the useful question after a failed build is not
"what broke" but "is this mine". `ue_compile` returns `attribution` split three ways:

- **mine** — files this session claimed. Fix these.
- **others** — files another session claimed, each carrying `owner`. The result says
  explicitly not to edit them: doing so hides or amplifies that session's bug.
- **unowned** — nobody claimed the file. Possibly environmental or left from an earlier change.

`instructions` restates what to do for each non-empty group, so an agent does not need to
understand multi-agent coordination — it reads the field.

A write into a file another session claimed **and** the last build blamed is refused by the
write guard, naming the owner and the way to take the work over. A claim by itself blocks
nothing.

`ue_compile` also reports `environmentChanged[]`: files outside your write set that changed
since the last build, with the session that owns them. That is a timeline signal before you
start reading errors, not a lock.

Claims are actions on `ue_workspace` (`claim`, `release`, `claims`) — no new tool. A claim on
a directory covers everything under it; the most specific claim owns a file.

## Navigation without grep

`ue_navigate` answers the four questions an agent actually asks — where is it, who uses it,
who calls it, what breaks if I change it — from a C++ index rather than a text search.

Why not grep: `GENERATED_BODY()`, `UFUNCTION` and `MyModule_API` make textual hits mostly
noise, so confirming one call site can take several files. Why not clangd: it needs
`compile_commands.json` and an index build that scales badly on a large Unreal tree. The
syntax-level index used here costs about half a second for a thousand files, needs no
build, and is cached.

**It is a lexical index and says so.** Every answer carries `limitations[]`: macro-generated
members are invisible, templates are matched textually, and overloads sharing a name are one
entry per spelling.

What it does that grep cannot: a mention inside a comment or a string is **not** reported as
a reference, because a mask pass blanks them before matching while preserving byte offsets.

`impact` is the pre-change check: given a header or a class, it returns the files that
include it and the classes that derive from it, split into must-change and may-change.

## Reading one symbol

`ue_read_symbol` returns a function's body plus the **signatures** of its callers — not
their bodies. Changing one function in a three-thousand-line file should not cost the whole
file in context.

## Structural edits

`ue_edit` applies the Unreal formatting rules so the agent does not have to: a `UPROPERTY`
or `UFUNCTION` lands under the access specifier that follows `GENERATED_BODY()` (with
`public:` added when there is none), a new include is inserted before the generated header,
duplicate includes and a second generated header are refused with reasons, `scaffold_class`
emits a header/source pair with the correct include order and `Super::` calls, and
`add_module_dependency` edits a `Build.cs` sorted and deduplicated.

These are formatting decisions with one correct answer; spending agent reasoning on them
buys nothing.

## Slate

`ue_edit action:scaffold_slate` generates a `SCompoundWidget` pair from one of five presets —
`vbox_list`, `hbox_toolbar`, `bordered_group`, `scroll_panel`, `split_panel` — with
`SLATE_BEGIN_ARGS`, correct `SNew`/`SAssignNew`, and `FMargin` in a valid arity. The generated pair
is scanned by the plugin's own rules before it is returned.

`ue_edit` also scans the planned text on a `dryRun` for six patterns that compile but misbehave:

- `SNew` stored in a `TSharedPtr` instead of a `TSharedRef`
- `SAssignNew` on a member that was never declared
- `ChildSlot[...]` without a widget
- `FillWidth(1)` / `FillHeight(1)` — they take a float
- `FillWidth` on a vertical slot, or `FillHeight` on a horizontal one
- `Padding` with three arguments

`ue_symbols` answers for `SVerticalBox::FSlot` and `SHorizontalBox::FSlot` from the members the
installed engine declares, with each member's argument type (`FillHeight` takes
`TAttribute<float>`, so `1` does not compile but `1.0f` does).

`ue_similar` returns `slatePriorArt`: existing widgets in the project that build a similar layout,
ranked by the Slate vocabulary they use rather than by type name.

`ue_slate_verify` judges a resolved snapshot without opening the editor — clipping, fill/axis
pairing, padding sanity, visibility chains, and text blocks too narrow for their content — and
compares two runs so an edit that changed nothing the assertions cover is reported as such.

The snapshot itself comes from a generated automation spec, because **`USlateInspectorToolset` is
not part of UE 5.8**: `SlateReflector` only simulates navigation events. And a Slate widget is not a
UObject, so the spec needs a `spawner` expression from the caller; the plugin cannot construct one
by class name.

## The capture loop, run for real

`scaffold_slate` → `capture_spec` → build → headless automation → PNG → `record` → `audit` was run
end to end against UE 5.8 in `dsh-unreal/slate-probe`.

It found four defects that reading the code had not:

| defect | symptom |
| --- | --- |
| `SLATE_BEGIN_ARGS` emitted without its `{}` | `C2143` at `SLATE_END_ARGS()` — every generated widget failed to compile |
| `SWidget::Resize` called | does not exist; layout is driven by the window |
| module had no `IMPLEMENT_PRIMARY_GAME_MODULE` | the editor refused to initialise the module |
| a capture under `-nullrhi` reported success | a correctly sized **all-black** PNG with `{"ready":true}` |

The last one is why the spec now scans for a single colour and refuses before writing the file.
Verified both ways: with `-nullrhi` the test fails and names the cause; with `nullRhi: false` it
passes and the frame shows the generated `Audio` / `Video` rows.

`ue_verify` and `ue_editor_session` take a `nullRhi` parameter, defaulting to true — the right
default for anything that does not read pixels, and the wrong one for anything that does.

## Capturing the result

`ue_slate_verify action:capture_spec` emits an automation spec that captures a Slate frame headlessly
using `FSlateApplication::TakeScreenshot`, and `action:record` binds an issue list to that PNG's
`sha256`, `action:audit` lists stored records.

The capture path asserts readiness instead of sleeping: Slate initialised, window shown, widget
prepped and resized, desired size non-zero, then `ForceRedrawWindow`, then capture. A failed
precondition writes a reason.

The `FColor` buffer is BGRA and the engine's `ERGBFormat::BGRA` is documented as *"BGRA8 and
FColor"*, so no channel swap is needed — that is the detail that turns a screenshot into a correct
PNG.

Issues from the deterministic checks and from a vision read normalise to one shape
(`severity` / `widgetHint` / `observation` / `suggestedFix` / `rule` / `frameHash`), so a verdict is
auditable: it says which frame it came from, and a re-captured frame with different pixels is a
different frame.

The plugin does not call a vision model. You read the PNG with a vision tool and return issues with
`action:record`; the plugin owns capture, hashing and the record.

## What the engine lock actually protects

Two resources, not one:

| Resource | Held by | Because |
| --- | --- | --- |
| `engine:<root>` | builds only | UnrealBuildTool is single-instance per engine install, so builds against one engine serialize even across projects |
| `project:<path>` | builds and editors | an editor holds its project's module DLLs, so a build of that project cannot link (LNK1104) |

An editor session on one project therefore no longer blocks a build of another. It still blocks a
build of its own project.

The project lease is taken first, so a build waiting behind its own editor holds nothing and does
not stall other projects. An editor with no project given falls back to the engine lease rather than
taking nothing — a missing argument must not silently remove the protection.

The busy message names which resource contended: *"an editor session is using this project"* is a
different problem from *"a build is building against this engine"*.

## Boilerplate presets

Five `ue_edit` actions cover shapes that have one correct form:

| action | writes |
| --- | --- |
| `add_interface` | `I<Name>.h` with the U/I dual class, plus `I<Name>.cpp` with the constructor definition |
| `add_table_row_struct` | `F<Name>.h` deriving `FTableRowBase`, including `Engine/DataTable.h` |
| `add_delegate` | a `DECLARE_DYNAMIC_MULTICAST_DELEGATE_*` at file scope, after the includes |
| `add_log_category` | `DECLARE_LOG_CATEGORY_EXTERN` in the header and `DEFINE_LOG_CATEGORY` in the paired `.cpp` |
| `add_replicated_property` | the `UPROPERTY(Replicated)` member, the override declaration, `Net/UnrealNetwork.h`, and the `DOREPLIFETIME` definition |

Two pairing rules are load-bearing: a header under `Public/` pairs with a `.cpp` under `Private/`
(not beside the header), and an interface always needs its constructor `.cpp` — the generated macro
declares that constructor without defining it, so a header alone fails at link.

Verified by applying all five to one actor in a scratch project and building it: `Result: Succeeded`.

## Looking up an engine API

`ue_api` answers "what does this engine call look like" before code is written against it, from the
installed engine's own headers rather than from memory:

| action | question |
| --- | --- |
| `symbol` | where is this type or namespace declared, and what does its comment say |
| `member` | which overloads does this type have for this function |
| `search` | which declaration mentions these words |

Resolution is on demand, not an index: file name first (most lookups land in ~20 ms), then a
declaration-shaped engine-wide search (~0.5 s) for types that share a header, then a bounded scan.
The modules a project's `Build.cs` files depend on are searched first.

Three negative answers are explicit, because each one was once a confident wrong answer:

- a **namespace** counts as a type (`ERawImageFormat`)
- a **forward declaration** is not a definition (`struct FImageView;`)
- a member is searched only in its owner's header, so `SWidget::Resize` reports *"declares no member
  named Resize"* instead of matching some other file that mentions `SWidget`

## Enabling the JSON Blueprint plugin

The editor fallback of `ue_blueprint_export` needs **Json Blueprint Utilities**, which ships with the
engine but is **disabled by default** — every project opts in through its `.uproject`. The failure
reads that file and prints the exact entry to add, and distinguishes three cases:

| state | what it tells you |
| --- | --- |
| not declared | the `Plugins` entry to paste |
| declared with `"Enabled": false` | flip that field — a second entry would do nothing |
| already enabled | nothing to add; restart the editor |

The patch is also returned as a `pluginFix` field, so a caller can apply it without reading prose.

## Data assets

Two tools, split by cost, not by convenience:

| tool | cost | reads |
| --- | --- | --- |
| `ue_data_export` | ~160 ms, no editor | what the package **stores**: serialised properties, DataTable rows |
| `ue_data_export_editor` | a headless editor session | every reflected property, including ones left at their class default |

On the same DataAsset the offline reader returned 4 properties and the editor 7 — the difference is
exactly the properties that were never overridden, which are not in the package. Neither is wrong;
one is free.

`ue_data_export` never starts an editor: when it cannot read a package it says so and names
`ue_data_export_editor`. The editor tool checks the asset path before starting a session, so a wrong
path fails in a millisecond instead of a minute.

It has three actions, and the split is about what each path can actually see:

| action | path | reads |
| --- | --- | --- |
| `export` | headless (wasm) | a **DataTable**: rows, row struct, typed fields |
| `inspect` | headless (wasm) | the primary asset's class — `/Script/Engine.Material`, `/Script/Foo.BarCatalog` |
| `dump` | headless editor (Python) | any asset's reflected properties, including a DataAsset's stored values |

`export` returns rows as Markdown blocks (one per row, fields in declared order) or as JSON. Values
render by kind: structs as `{ X=1 }`, arrays bounded with a `… N more` tail, object references as
their path, and an unset property as `None` — not as a zero.

For a Blueprint asset the reported class is its **parent** — `GameModeBase`, `Character` — and the
values come from the class-default object (`Default__<Name>_C`), because that is where a Blueprint
stores them. An unresolved object reference shows as `#46 (unresolved ObjectProperty)` rather than
as a bare number.

`dump` exists because a DataAsset keeps its values in the package. The wasm runtime decodes
DataTables only, so a project DataAsset needs the editor. Verified against
`/Game/AircraftParts/DA_PartRegistry`: `AircraftPartRegistry`, 7 properties, three of them object
references to catalog assets.

When a package is not a DataTable, the refusal names the class and says what to use instead —
`ue_symbols <ClassName>` for a C++ DataAsset's shape, `ue_blueprint_export` for graphs.

## Tool output schemas

The Host validates every tool result against the tool's declared output schema and rejects the call
when a returned key is not declared. Two tools had drifted returns that only failed there:

- `ue_compile` returned an undeclared `meta`, so every real call failed with `value.meta` — while
  direct `execute` calls in development succeeded.
- `ue_symbols` returned `exists`/`members` from its engine-slot branch, where the schema required
  `found`/`mode`.

`test/output-schema.test.mjs` now runs with `UE_CODE_PIPELINE_VALIDATE_OUTPUT=1`, which makes
`defineTool` validate its own output and name the tool. It exercises `ue_compile` with a real
build, `ue_editor_session` with a real timeout, the `ue_symbols` slot branch, every `ue_slate_verify`
action, a dry run of each `ue_edit` action, and a failing call — because the failure shape is the
output a user is most likely to see when something is wrong.

## Nullable fields in tool output

The Host type-checks every declared field, so `null` fails a `string` declaration exactly like an
undeclared key does — `ue_compile` reported `environmentChanged[].owner must be a string` for a file
nobody had claimed.

Unknown values are now encoded by **omitting the key**: `environmentChanged[].owner`,
`crash.exitCode`. Renderers branch on absence and print `(unclaimed)`.

That class of bug hides behind empty arrays — the field is only present when something changed, so
a normal run never sends an item through the validator. `test/output-schema.test.mjs` therefore
injects the edge values into a real result and validates the result: an unowned change, and a crash
with and without an exit code.

## What the user sees

`ue_compile` and `ue_editor_session` render as their own rows in the transcript, keyed by tool
name through the host's `tool.call.toolview` slot.

Collapsed, one line:

```
✕ 编译失败 · 3 error · 你 2 · sess-B × 1 · 42.0s
ℹ 错误属于其他会话 · 2 error · sess-B × 2
✓ 编译成功（重试后） · 3.1s · 重试 ×2
✕ 会话超时（进程已强杀） · 300.0s
```

Expanded: attribution counts with an owner chip per session, the first twelve diagnostics as
`severity · file:line · message` with the path clickable when the host offers a file handler, and a
one-line next action.

The card reads a bounded `meta` object the tool returns, which the host records on the tool/result
event — not a re-parse of the rendered text, which would break whenever the wording changed.

**States.** `ok`, `recovered` (succeeded on a retry), `others` (all errors belong to another
session — informational, not red), `needs-action`. A timeout and a crash are separate readings of
`needs-action`, and an `ensure` is reported as handled rather than as a crash.

## Encoding, line endings, indentation

The plugin decodes files by what they actually are and writes them back the same way, so an
agent's UTF-8/LF/space output cannot silently rewrite a GBK/CRLF/tab file.

| Situation | What happens |
| --- | --- |
| File is UTF-8 with a BOM | The BOM is kept |
| File is UTF-8 without a BOM | No BOM is added |
| File is GBK / GB18030 | Decoded for editing, re-encoded on write |
| File is UTF-16 without a BOM | Detected from NUL byte positions (the C4821 case) |
| Text cannot fit the target encoding | The write is **refused**, not written with `?` |
| Agent writes LF into a CRLF file | Written as CRLF |
| Agent writes spaces into a tab file | Written with tabs (raw strings excluded) |

`ue_workspace action:normalize_encoding` surveys the project and converts files to the charset
declared in `.editorconfig`, dry run by default. On the reference project the survey found 600
UTF-8 and 326 UTF-8-with-BOM files — the drift this is meant to stop.

The write guard refuses a file whose encoding contradicts `.editorconfig`, so the declaration is
enforced rather than merely documented.

## Documentation

`ue_edit` reports Doxygen blocks that an edit would delete (warning, not a block), and generates
skeletons with the real parameter names for `add_ufunction` and `scaffold_class`, so generated
documentation starts from the project's own format instead of the model's mood.

## Contracts

`ue_spec` stores a module contract as Markdown with frontmatter under
`Memory/contracts/<Module>.md`: which modules it may depend on (and which it must not), which
interfaces it promises, and which checks must pass. Read it before changing a module; write one
to turn a convention into something enforceable.

`ue_check` runs the mechanical part:

- `dependency-direction` — a dependency the contract forbids. A real example from this project:
  a gameplay module depending on `Slate`, which would drag editor-only code into a packaged build.
- `dependency-whitelist` — a project module outside the allowed set.
- `interface-signature` — a promised class or function that no longer exists, or is declared but
  never defined.
- `naming` — a reflected type whose prefix contradicts its kind or base (`Hud` deriving from
  `UObject` should be `UHud`).
- `duplicate-declaration` — two headers sharing a file name, which UnrealHeaderTool rejects, or a
  type declared twice.

Every violation carries a file, a line and a suggested fix. A rule that cannot run says
`skipped` and why, instead of passing.

## Memory, layered

`ue_memory` writes to two layers with different jobs:

| Layer | File | When it is read |
| --- | --- | --- |
| Hot | `Memory/AGENT_HOT.md` | always injected into the prompt |
| Cold | `Memory/modules/<Module>.md` | when that module is being changed |

The hot file also carries the routing rule naming the cold files, so an agent knows they exist.
`action:modules` lists them.

An entry can record the file it came from. When that file changes, the entry comes back with
`stale: true` and the prompt tells the agent to confirm before relying on it. The legacy
`Tools/AGENT_MEMORY.md` is migrated into the hot layer on first read.

## Conventions, measured

`ue_project` reports `conventions[]` with the evidence behind each: class prefixes checked
against each class's base, generated-header placement, `CoreMinimal.h` order, dependency
sorting, common specifiers and log categories. A sample too small to support a claim
produces nothing rather than a guess.

## Verification: does it still behave the same

A build proves the code compiles. It does not prove the translated C++ behaves like the
Blueprint, and `ue_verify` exists for exactly that gap: it runs Unreal's automation tests
headlessly (`-ExecCmds="Automation RunTests <filter>;Quit"` plus `-ReportExportPath`) and
returns the structured result — per test, its state, duration and assertion messages.

Two behaviours are deliberate:

- **Zero results is a failure**, reported as `no automation tests matched`. A verifier
  that treats an empty suite as success is worse than no verifier.
- **It reports, it does not judge.** Deciding what "equivalent" means belongs to the
  caller; the plugin only produces the signal.

## Asset references and redirectors

`ue_asset_refs` answers the two questions a move creates:

- **find_referencers** — `K2_GetReferencers` through the Asset Registry. The registry is
  editor-side, so this needs a session, but it is headless.
- **fixup_redirectors** — `ResavePackages -fixupredirects`, the supported unattended way
  to clear what a rename left behind (`-autocheckout` for source-controlled projects).
  Calling `FixupReferencers` from Python opens a dialog and cannot run unattended.

## Blueprint risk analysis

`ue_blueprint_export` with `includeAnalysis: true` reports what will hurt if translated
literally: expensive work inside a per-frame chain, repeated or per-frame casts, an
over-long BeginPlay chain, functions called many times, and execution cycles. Each finding
names the node, says why it is a risk, and says what to do differently. A translator that
copies a Blueprint's bad patterns into C++ has translated the problem.

## Change-set snapshot and rollback

`ue_workspace action:snapshot` records files under the given roots (default `Source`) with
their content; `action:rollback` restores what changed and moves files added since into
quarantine. It never deletes. Files above 8 MiB are recorded by path only and reported as
unrestorable rather than silently skipped. Use it around one translation round so a failed
attempt does not leave dirt for the next agent.

## Compile suggestions

`ue_compile` returns `suggestions[]` that name a concrete edit for the common Unreal
failure patterns: unresolved externals (which module to add), missing includes (with the
module inferred from the path), `generated.h` ordering, duplicate header names, `Build.cs`
C# errors, missing module rules, and unknown reflected members. An error it does not
recognise produces no suggestion rather than generic advice.

## Blueprint export ladder

Each step is reported in `ladder[]`, and a failure carries a stable `reason` so a caller
can branch on it instead of matching prose:

| reason | meaning | next action |
| --- | --- | --- |
| `asset-not-found` | no `.uasset` at that path | fix the asset path |
| `unsupported-version` | package saved by an older engine; resave did not help | open and save it once in the editor |
| `parse-failed` | package read but no usable graph | check it is a Blueprint, not a data asset |
| `json-plugin-missing` | editor fallback needs Json Blueprint Utilities | enable it, or fix the headless path |
| `editor-timeout` | the editor session exceeded its deadline | raise `timeoutSeconds` |
| `engine-busy` | a build held the engine | wait, or raise the wait |

`tokenEstimate` is `chars/3.5` — a heuristic, reported as `tokenEstimateMethod` so it is
not treated as exact.

## Blueprint export

The headless path reads the `.uasset` directly with
`@ue-shed/uasset-inspection-wasm` (no editor launch). If that fails, it falls back
to a headless editor session that exports through Json Blueprint Utilities, then
normalizes both sources through the same projection. `tokenEstimate` is reported so
an agent can decide whether to export one graph at a time.

## Settings

This build carries no `Config` schema, so there is nothing to fill in before use:
the engine is found automatically and the timeouts have workable defaults.

| Setting | How to change it | Default |
| --- | --- | --- |
| Engine root | `UE_ENGINE_ROOT` environment variable (the directory containing `Engine/`) | auto-resolved |
| Compile deadline | `ue_compile.timeoutSeconds` | 1200 s |
| Editor session deadline | `ue_editor_session.timeoutSeconds` / `ue_asset_op.timeoutSeconds` | 600 s |
| Engine-busy wait | `ue_compile.waitSeconds` (0 fails immediately) | 120 s |

Engine resolution order is `UE_ENGINE_ROOT`, then the `.uproject` `EngineAssociation`
matched against conventional install roots, then a single install found there. Set
`UE_ENGINE_ROOT` only when several engines are installed and the association is
ambiguous.

## Configuration

```yaml
- insert:
    - id: ue-code-pipeline
      name: '@local/ue-code-pipeline'
      config:
        engineRoot: 'E:/Epic Games/UE_5.8'   # optional
        compileTimeoutSeconds: 600
        editorTimeoutSeconds: 300
```

Without `engineRoot`, the engine is resolved from `UE_ENGINE_ROOT`, the
`.uproject` `EngineAssociation`, or a single install under a conventional root.

## Limits

- Compilation uses UnrealBuildTool only; it never drives a live editor or Live Coding.
- The module lock is per DSH process. Two independent DSH processes rely on UBT's own mutex.
- Export covers saved graph wiring; compiled behavior is not modelled.

### Reader version support

The headless reader handled **33/33** assets in a UE 5.8 project (5706 pins, 1757 links),
and 88/92 in a larger project — the four failures being UE4-era saves and one
non-Blueprint asset. UE 5.8 packages are supported; an older package is rejected as
`unsupported-version`, which is a distinct reason rather than a generic parse failure.

### Why some older assets cannot be read headlessly

`UEdGraphNode::Pins` is a bare `TArray<UEdGraphPin*>` with no `UPROPERTY()`, and
`UEdGraphPin` has no `UCLASS`. The engine serializes pins through a custom stream
gated by `FFrameworkObjectVersion` / `FBlueprintsObjectVersion`, so a package saved
by an older engine may carry a version the reader does not accept. The reader then
reports `unsupported_version` and this plugin resaves the asset once, which usually
brings it forward.

Reading those packages directly is possible in principle — implementations such as
CUE4Parse and the `rust-uasset` crate skip unknown fields per custom-version
segment — but no Node-side library does it, and neither is reachable from a JS
bundle without a native build. That is why the fallback ladder exists.

The editor fallback cannot recover pins either: Python reflection reaches
`UEdGraphNode` but not the pin array, so `flows` stays empty and `coverageGaps`
says so rather than inventing a chain.
