# unreal-agentkit

A [DeepSeek Harness](https://github.com/deepseek-ai) bundle for Unreal Engine projects. 27 tools, all prefixed `ue_*`. Most of them never open an editor.

The point is to cut the waiting out of Unreal C++ work: finding out why a build failed, where a symbol is defined, what an engine function is actually called, and what a Blueprint graph does.

No MCP server, no T3D dumps, no LLM calls inside the tools. A few tools need the engine and start their own headless session.

## Install

```bash
pnpm add "unreal-agentkit@git+https://github.com/somethingwrong2007/unreal-agentkit.git"
```

Or link a checkout you are editing:

```jsonc
// profile package.json
{
  "dependencies": { "unreal-agentkit": "link:E:/path/to/unreal-agentkit" },
  "dsh": { "profile": { "bundles": ["unreal-agentkit"] } }
}
```

Restart the Host afterwards.

## Requirements

| | |
| --- | --- |
| OS | Windows first; the build and editor paths assume it |
| Engine | UE 5.x, found through the project's `EngineAssociation` |
| Project | a real `.uproject`; modules, targets and engine root are resolved from it |
| Python | optional, only for the offline asset reader. Without it that one tool says so and the rest still work |

No editor needs to be running. These tools start and stop their own headless session: `ue_editor_session`, `ue_asset_op`, `ue_asset_refs`, `ue_data_export_editor`, `ue_verify`, and `ue_blueprint_export` on its fallback path.

Builds are serialized per engine. UBT is single-instance per engine install, so two `ue_compile` calls against the same engine queue up rather than run in parallel; a call that waits too long gets `UE_ENGINE_BUSY`.

## The tools

**Build and run**

| tool | what it does |
| --- | --- |
| `ue_compile` | Build a target with UBT. Returns file/line/code diagnostics, groups them by file, decodes GBK output, and says so when a build fails without emitting a diagnostic. Reports `buildState` and `UE_ENGINE_BUSY`. By default it invokes UBT with the same `-FromMsBuild` and `-architecture` flags Visual Studio uses, so agent and VS builds share a makefile fingerprint instead of repeatedly invalidating it (`vsAlign:false` opts out). `singleFile` compiles one file (no link, always rebuilt); `noPch` exposes includes a PCH was hiding. |
| `ue_editor_session` | Run `UnrealEditor-Cmd` with a commandlet or Python script. Checks the script path before starting the engine, because UE silently skips a missing script and exits 0. |
| `ue_verify` | Run automation tests headlessly with a pass/fail list and the runtime errors that failed them. |
| `ue_log` | List log files, read a slice with a resumable byte cursor, follow the live log, or summarise repeated messages. |
| `ue_editor_process` | List running Unreal Editors and which project each has open. Close one with WM_CLOSE and verify it exited. `force:true` escalates to `taskkill /F`; `trusted:true` skips the ownership check for an editor this caller started. |

**Read C++**

| tool | what it does |
| --- | --- |
| `ue_project` | Modules, targets, engine, plugins and obvious hazards in one call. |
| `ue_symbols` | A type's reflected surface: parent, `UPROPERTY`/`UFUNCTION` with specifiers, includes to copy. |
| `ue_navigate` | Definition, references by read/write, callers to depth 5, inheritance, and impact of changing a file. |
| `ue_read_symbol` | One function body and its callers' signatures, without reading the whole file. |
| `ue_similar` | Existing classes that solve a similar problem, ranked with reasons. |

**Write C++**

| tool | what it does |
| --- | --- |
| `ue_edit` | Structural edits with Unreal's rules applied: `UPROPERTY`, `UFUNCTION`, include placement, class scaffolding, Slate widgets, Build.cs dependencies. Includes presets for interfaces, delegates, log categories, replicated properties and DataTable rows. Claims every file it writes so later build errors can be attributed. |
| `ue_spec` | Read or write a module contract: what it may depend on and what it promises. |
| `ue_check` | Check a module against its contract, with file and line for each violation. |

**Engine API**

| tool | what it does |
| --- | --- |
| `ue_api` | Signature, declaring header and module for an engine type or member, read from the installed engine. Returns negative answers too, e.g. "`SWidget` declares no member named `Resize`". |

**Assets**

| tool | what it does |
| --- | --- |
| `ue_data_export` | Read a DataTable or any package's stored properties without an editor, in about 160 ms. |
| `ue_data_export_editor` | Same, through a headless editor. Slower, but the only path that lists properties left at their class default. |
| `ue_blueprint_export` | A Blueprint's graph as data: types, variables with specifiers, per-graph nodes, execution flow from exec-pin wiring. |
| `ue_asset_op` | Create, duplicate or move assets and save them. |
| `ue_asset_refs` | Find referencers of an asset and clear redirectors left by a move. |
| `ue_asset_search` | `find` matches .uasset/.umap names and paths by walking Content without parsing. `classes` parses a bounded set of candidates with the vendored reader and matches class names. |
| `ue_migrate_assets` | Copy assets between projects offline. Reads `/Game/` dependencies from each package, optionally follows the chain, and preserves Content-relative paths. `plan` writes nothing, `migrate` copies, `verify` checks the destination. |
| `ue_plugins` | Report which plugins a project actually runs, including default-on ones that are not declared. Offline. `summary` for counts, `find` by name, `verbose` for the full engine list. |

**Layout and visuals**

| tool | what it does |
| --- | --- |
| `ue_slate_verify` | Check a Slate layout from a snapshot for clipping, fill pairing, padding and visibility chains. `audit_args` finds `SLATE_ARGUMENT` fields a constructor leaves uninitialised. |
| `ue_material_audit` | Read a material's parameters and the node chains behind opacity, emissive and the rest. Reports `MaterialFunctionCall` use and the overrides on an instance. |
| `ue_umg_export` | Export a Widget Blueprint's hierarchy as compact JSON from the `.uasset`, offline. `withGeometry` and `withImage` need live Slate data, which stock UE Python cannot read (`WidgetBlueprint.WidgetTree` is guarded); they report that limit rather than returning an empty result. |

**Memory**

| tool | what it does |
| --- | --- |
| `ue_memory` | Durable notes about the project. A hot file is always injected; per-module files are read on demand. |
| `ue_workspace` | Audit stray files, set up the scratch area, and claim paths so build errors can be attributed. |

## What has and has not been exercised

Checked against a real UE 5.8 install:

- compile, including GBK decoding and the "failed with no diagnostic" case
- symbol index, navigation, impact analysis, prior-art search, contract checks
- Slate scaffold → capture spec → headless automation → rendered PNG
- Blueprint export with execution flow from exec-pin wiring
- offline DataAsset reads in about 160 ms
- engine API lookup, including negative answers
- five boilerplate presets applied to one actor and compiled (`Result: Succeeded`)
- asset migration into a temporary project, with 21 dependencies copied and verified

Not exercised here:

- the headless DataTable export path. It is unit-tested against synthetic snapshots, but no project available had a DataTable to try it on.
- `ue_slate_verify generate_spec` end to end.

## Layout

```
index.js            tool registration
client.js           optional Web UI cards for ue_compile / ue_editor_session
src/tools/          one module per tool, plus scripts that run inside the editor
src/lib/            shared pieces: gate, claims, encoding, engine API, presets
src/bp/             Blueprint package parsing
vendor/             third-party code, see vendor/uasset_read/NOTICE.md
docs/DESIGN.md      why decisions were made
docs/DETAIL.md      schemas, lease model, failure reasons
test/               416 assertions in 39 files; run node test/<name>.mjs
```

## Licensing

MIT for this project's own code, see [LICENSE](LICENSE).

`vendor/uasset_read` is third-party. At the commit vendored here, upstream has no `LICENSE` and no `license` field in `pyproject.toml`, so its terms are not stated anywhere. It is vendored because the alternative was making every installer run `pip install` and pin a Python version, while the Host already ships an interpreter.

Resolve that licence before redistributing or publishing. [NOTICE](NOTICE) records the status, what is in the tree, and how to remove the dependency. Removing it is three steps: delete `vendor/`, drop `vendor` from `files` in `package.json`; `ue_data_export` then degrades to pointing at `ue_data_export_editor`.
