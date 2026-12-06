# unreal-agentkit

Twenty-one tools that let an AI agent **build, read, verify and edit Unreal Engine C++ and Blueprints
without keeping the editor open**.

It is a [DeepSeek Harness](https://github.com/deepseek-ai) bundle plugin. Every tool works headlessly:
no MCP server, no live editor session, no T3D dumps, no LLM calls inside the tools.

```
ue_compile     build one target, return structured diagnostics (file / line / code), not a wall of text
ue_navigate    where a symbol is defined, everywhere it is called, what inherits it — without grep
ue_api         the exact signature of an engine call, from the installed engine's own headers
ue_edit        structural C++ edits: UPROPERTY, UFUNCTION, interfaces, delegates, replication, Slate
ue_blueprint_export  a Blueprint's graph as data for C++ translation
```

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

Then restart the Host. All twenty-one tools appear as `ue_*`.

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

MIT for this project — see [LICENSE](LICENSE).

`vendor/uasset_read` is third-party and carries its own notice: see
[vendor/uasset_read/NOTICE.md](vendor/uasset_read/NOTICE.md). Read it before redistributing.