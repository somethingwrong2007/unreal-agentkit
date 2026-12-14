# unreal-agentkit

Twenty-one tools that let an AI agent **build, read, verify and edit Unreal Engine C++ and Blueprints
without keeping the editor open**.

It is a [DeepSeek Harness](https://github.com/deepseek-ai) bundle plugin. Every tool works headlessly:
no MCP server, no live editor session, no T3D dumps, no LLM calls inside the tools.

The full inventory is [below](#the-tools).

## Why it exists

Translating Unreal gameplay from Blueprint to C++ is mostly waiting. Compiling to find a typo,
opening the editor to read what a Blueprint does, guessing at an engine signature and learning the
truth from the compiler.

The tools attack that directly:

- **compile** returns diagnostics already decoded, grouped by file, and — when a build fails with no
  diagnostic at all — says so instead of reporting success.
- **navigate / read_symbol** answer "where is this and who calls it" in milliseconds from a cached
  index, so the agent stops grepping.
- **ue_api** reads the engine headers, because a confident wrong API is worse than no API. It also
  answers *no*: `SWidget::Resize` reports "SWidget declares no member named Resize".
- **blueprint_export** parses the `.uasset` directly for the graph and its execution flow, which is
  the one thing a screenshot cannot give.
- **edit** encodes the shapes with exactly one correct form (an interface's dual class, a dynamic
  delegate's macro suffix, the three places a replicated property must appear), and **claims** every
  file it writes so a later build can attribute errors back to the change that caused them.

## The tools

Twenty-one tools, grouped by what you reach for them to do.

**Build and run** — everything runs headless; nothing needs an editor open.

| tool | what it does |
| --- | --- |
| `ue_compile` | Build one target with UnrealBuildTool, return structured diagnostics (file, line, code), group them by file, and detect a module whose dependency is missing. Decodes GBK compiler output, and says so when a build fails with no diagnostic at all. |
| `ue_editor_session` | Run `UnrealEditor-Cmd` for one commandlet or one Python script, with the script path checked before the engine is started. |
| `ue_verify` | Run automation tests headlessly and return a pass/fail list with the runtime errors that failed them. |
| `ue_log` | Read the project's logs: list files, read a slice with a resumable byte cursor, follow the live log, or summarise what repeats. |

**Understand the C++** — a cached symbol index, so the agent stops grepping.

| tool | what it does |
| --- | --- |
| `ue_project` | One call for the shape of a project: modules, targets, engine, plugins, obvious hazards. |
| `ue_symbols` | The reflected surface of a type: parent class, every `UPROPERTY`/`UFUNCTION` with specifiers, includes to copy. |
| `ue_navigate` | Definition, every reference classified read/write, callers to depth 5, inheritance chain, and what breaks if a file changes. |
| `ue_read_symbol` | One symbol's body plus its callers' signatures — the impact of an edit without reading the file. |
| `ue_similar` | Prior art: which existing classes already solve a similar problem, ranked with reasons. |

**Write the C++**

| tool | what it does |
| --- | --- |
| `ue_edit` | Structural edits with Unreal's rules built in: `UPROPERTY`, `UFUNCTION`, includes in the right position, class scaffolding, Slate widgets, module dependencies — plus presets for the shapes with one correct form: interfaces, delegates, log categories, replicated properties, DataTable rows. Claims every file it writes. |
| `ue_spec` | Read or write a module contract: what it may depend on, what it promises. |
| `ue_check` | Verify a module against its contract and report each violation with file and line. |

**Look up the engine**

| tool | what it does |
| --- | --- |
| `ue_api` | The exact signature, declaring header and module for an engine type or member, read from the installed engine — including the negative answer: *"`SWidget` declares no member named `Resize`"*. |

**Read assets**

| tool | what it does |
| --- | --- |
| `ue_data_export` | Read a DataTable or any package's stored properties **without an editor**, in about 160 ms. |
| `ue_data_export_editor` | The same question answered by loading the asset in a headless editor — slower, and the only path that also lists properties left at their class default. |
| `ue_blueprint_export` | A Blueprint's graph as data for C++ translation: normalised types, variables with their specifiers, per-graph nodes, and execution flows derived from exec-pin wiring. |
| `ue_asset_op` | Create, duplicate or move assets and save them. |
| `ue_asset_refs` | Who references an asset, and clearing the redirectors a move left behind. |

**Verify what it looks like**

| tool | what it does |
| --- | --- |
| `ue_slate_verify` | Judge a Slate layout from a resolved snapshot instead of opening the editor: clipping, fill pairing, padding, visibility chains. `audit_args` statically finds `SLATE_ARGUMENT` fields a widget's constructor forgets to initialise. |
| `ue_material_audit` | Read a material's parameters, blend and shading mode, and the node chains behind opacity, emissive and the rest; reports whether a `MaterialFunctionCall` makes it inherit behaviour, and what an instance overrides. |
| `ue_umg_export` | Export a Widget Blueprint's hierarchy as compact JSON, offline and sub-second — widget classes, FText and authored properties from the `.uasset`. `withGeometry`/`withImage` request live Slate bounds and a rendered PNG, which stock UE Python cannot provide (`WidgetBlueprint.WidgetTree` is guarded); they report that limit plainly when no project plugin exposes them. |
| `ue_plugins` | Discover which plugins a project actually runs — project-owned and engine plugins, effective enabled state including EnabledByDefault, where each comes from and why. Offline; compact by default, with find/summary/verbose. |
| `ue_asset_search` | Search assets offline: `find` matches .uasset/.umap names and paths without parsing (fast over 28k files); `classes` parses candidates in one batch and matches the classes inside each package. |
| `ue_editor_process` | List running Unreal Editors and the projects they hold, or close one with WM_CLOSE + verified exit. Force needs `force:true`; `trusted:true` lets a caller that launched the editor skip the ownership gate. |
| `ue_migrate_assets` | Move Unreal assets between projects offline: read each package's /Game/ dependencies and copy the assets, optionally following the whole dependency chain, preserving Content-relative paths so references stay valid. No editor needed. |

**Remember**

| tool | what it does |
| --- | --- |
| `ue_memory` | Durable facts about the project, in a hot file that is always injected and per-module cold files read on demand. |
| `ue_workspace` | Where agent work lives: audit stray files, init the scratch area, and claim paths so build errors can be attributed. |

## Install

As a DSH bundle, from this repository:

```bash
pnpm add "unreal-agentkit@git+https://github.com/somethingwrong2007/unreal-agentkit.git"
```

or link a checkout you are working on:

```jsonc
// profile package.json
{
  "dependencies": { "unreal-agentkit": "link:E:/path/to/unreal-agentkit" },
  "dsh": { "profile": { "bundles": ["unreal-agentkit"] } }
}
```

Then restart the Host. All twenty-seven tools appear as `ue_*`.

## Requirements

| | |
| --- | --- |
| OS | Windows (the build and editor paths are Windows first) |
| Engine | Unreal Engine 5.x, located through the project's `EngineAssociation` |
| Project | a real `.uproject` — the tools resolve modules, targets and the engine from it |
| Python | optional. The offline asset reader runs on the Python that ships with the Host; without one, only that tool degrades, and it says so |

No editor needs to be running. The tools that do need one (`ue_editor_session`, `ue_asset_op`,
`ue_asset_refs`, `ue_data_export_editor`, `ue_verify`, and `ue_blueprint_export`'s fallback) start
their own headless session and stop it again.

## What is verified, and what is not

This matters more than a feature list, so it is stated plainly.

Verified against a real UE 5.8 install and real projects:

- compile with structured, GBK-decoded diagnostics, including the "failed with no diagnostic" case
- symbol index, navigation, impact analysis, prior-art search, contract checks
- Slate scaffold → capture spec → headless automation → a real rendered PNG (24 KB, asserted non-uniform)
- Blueprint export with execution flow derived from exec-pin wiring
- offline DataAsset reads through a vendored parser, in ~160 ms, with no editor
- engine API lookup including the negative answers
- five boilerplate presets applied to one actor and **compiled**: `Result: Succeeded`

Not verified, and stated as such in the code:

- the headless **DataTable** export path is written to the shipped contract and unit-tested against
  synthetic snapshots, but no project available here contained a DataTable, so the extraction was
  never observed
- the geometry half of `ue_slate_verify` (`generate_spec`) has never run end to end

## Repository layout

```
index.js            tool registration
client.js           optional DSH Web UI cards for ue_compile / ue_editor_session
src/tools/          one module per tool, plus the Python scripts that run inside the editor
src/lib/            the pieces the tools share: gate, claims, encoding, engine API, presets
src/bp/             Blueprint package parsing and normalisation
vendor/             third-party code, see vendor/uasset_read/NOTICE.md
docs/DESIGN.md      why each decision is what it is
docs/DETAIL.md      the contracts: schemas, lease model, failure reasons
test/               322 assertions across 30 suites, run with `node test/<name>.test.mjs`
```

## Licensing

MIT for this project's own code — see [LICENSE](LICENSE).

### One dependency has an unresolved licence

`vendor/uasset_read` (used by `ue_data_export`, and by nothing else) is third-party code. At the
commit vendored here the upstream repository has **no `LICENSE` file and no `license` field in
`pyproject.toml`**, so its terms are not stated anywhere a reader can check.

It is vendored because the alternative was asking every installer to `pip install` something and pin a
Python version — and the Host already ships an interpreter, so this path costs an installer nothing.

**If you redistribute this repository or publish it to a registry, resolve that licence first.** The
full status, what is in the tree, and how to remove the dependency are in [NOTICE](NOTICE). Removing
it is a two-line change: delete `vendor/`, drop `vendor` from `files` in `package.json`, and
`ue_data_export` degrades to naming `ue_data_export_editor` instead.

The rest of the repository is unencumbered.