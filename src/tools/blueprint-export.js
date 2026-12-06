/**
 * `ue_blueprint_export` — turn a Blueprint asset into AI-friendly structured data.
 *
 * This tool is the reading half of the C++-from-Blueprint workflow: the model
 * gets a graph it can translate, not a screenshot and not a T3D dump.
 *
 * ## Why the output looks the way it does
 *
 * A raw projection of a 1487-node blueprint is ~1.5 MB of JSON. Pasted into a
 * context window it displaces the code the model is supposed to write. So the
 * output is rebuilt from first principles around one question — *what does the
 * translator need to write equivalent C++?* — and everything that answers no is
 * dropped (positions, GUIDs, colors, flags, tooltips, reroute knots).
 *
 * The result is two views of one normalized document:
 *
 * - `n2c_json` — machine-shaped, for precision work.
 * - `markdown` — reading order, for understanding intent.
 *
 * and a third, cheap one via `summarizeOnly: true`, which exists because the
 * first step of a translation is almost always "what does this blueprint do,
 * roughly?" and paying full price for that question is what makes large
 * blueprints unusable.
 *
 * ## Resolution ladder
 *
 * 1. **Headless WASM parse** — no editor, sub-second, full fidelity including
 *    derived execution flows. Always tried first.
 * 2. **Resave, then re-parse** — a package saved by an older engine comes back
 *    from the parser as `unsupported_version`. The current editor can rewrite it
 *    in the current format, after which step 1 succeeds *with* execution flows.
 *    Strictly better than an editor export, so it is tried before one.
 * 3. **Editor fallback** — the last resort, and honest about it: it can read
 *    nodes and variables but not pins (see `editor-fallback.js`), so it returns
 *    no execution flow and says so in `coverageGaps`.
 *
 * @module unreal-agentkit/src/tools/blueprint-export
 */

// @ts-check

import { defineTool } from '../lib/tool-kit.js'
import { existsSync } from 'node:fs'
import { describeJsonPluginGap } from '../lib/uproject-plugins.js'
import { parseAssetReference, resolveAssetFile } from '../bp/asset-path.js'
import { parseBlueprintFile, countProjectionNodes, disposeParser } from '../bp/wasm-parser.js'
import { normalizeBlueprint, summarizeDocument, isSubstantive, normalizeGraph } from '../bp/normalize.js'
import { exportViaEditor, resavePackage, EDITOR_PIN_GAP } from '../bp/editor-fallback.js'
import { analyzeDocument } from '../bp/analysis.js'
import { renderMarkdown, renderSummaryMarkdown, truncate, MARKDOWN_LIMIT } from '../bp/markdown.js'

/** Character budget for the JSON rendering of a full export. */
const JSON_RENDER_LIMIT = 90_000

/**
 * Above this estimated size the render text starts recommending `summarizeOnly`,
 * so the model can decide before burning its context rather than after.
 */
const LARGE_EXPORT_TOKENS = 12_000

/** Tokens-per-character divisor for the rough estimate. */
const CHARS_PER_TOKEN = 3.5

/** Deadline for one editor-fallback session, in seconds. */
const FALLBACK_TIMEOUT_SECONDS = 300

/** Deadline for one resave session, in seconds. A single-package resave is fast. */
const RESAVE_TIMEOUT_SECONDS = 240

const DESCRIPTION = 'Export one Unreal Blueprint as AI-friendly structured data for C++ translation. '
  + 'Parses the .uasset headlessly (no editor launch) and derives execution flow from the graph\'s exec pin wiring — '
  + 'the thing a Blueprint-to-C++ agent cannot get anywhere else. '
  + 'Returns normalized types, variables with their UPROPERTY specifiers, per-graph node lists, and ordered execution chains. '
  + 'Use summarizeOnly:true for a cheap overview of a large blueprint.'

/**
 * @typedef {object} BlueprintExportDeps
 * @property {(request: {
 *   uprojectPath: string,
 *   commandlet?: string,
 *   pythonScript?: string,
 *   extraArgs?: string[],
 *   timeoutSeconds: number,
 * }) => Promise<{ success: boolean, exitCode: number, timedOut: boolean,
 *   durationMs?: number, stdoutTail?: string, stderrTail?: string, truncated?: boolean,
 *   residuals?: string[] }>} runEditorSession
 * @property {(message: string) => void} [log]
 */

/**
 * The canonical result of one export. Every field is required, because the output
 * schema declares them all and `additionalProperties: false` would reject a
 * missing one.
 *
 * @typedef {object} ExportResult
 * @property {boolean} success
 * @property {'n2c_json'|'markdown'} format
 * @property {object|string} data
 * @property {number} tokenEstimate
 * @property {number} exitCode
 * @property {string} stderrTail
 * @property {'uasset'|'editor'} source
 * @property {string} [error]
 * @property {string} [hint]
 * @property {{ graphs: number, nodes: number, execChains: number }} [stats]
 * @property {boolean} [truncated]
 */

/**
 * Register the tool on the plugin context.
 *
 * @param {any} ctx Cordis context; only `ctx.tools` is used.
 * @param {BlueprintExportDeps} deps
 * @returns {void}
 */
export function registerBlueprintExportTool(ctx, deps) {
  ctx.effect?.(() => () => disposeParser())

  ctx.tools.register(defineTool({
    name: 'ue_blueprint_export',
    description: DESCRIPTION,
    parameters: {
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file the asset belongs to.',
      },
      assetPath: {
        type: 'string',
        required: true,
        description: 'Asset reference, for example /Game/Weapons/BP_Rifle. '
          + 'Also accepts the editor\'s Copy Reference form (Blueprint\'/Game/...\'), an object path ending in .BP_Rifle, '
          + 'a .uasset path, or a bare asset name.',
      },
      format: {
        type: 'string',
        enum: ['n2c_json', 'markdown'],
        description: 'n2c_json (default) for precise structured data; markdown for reading the graph as ordered steps.',
      },
      includeInherited: {
        type: 'boolean',
        description: 'Also include the parent Blueprint\'s variables and graphs (default false). '
          + 'The child wins on a name collision. A native C++ parent adds nothing.',
      },
      summarizeOnly: {
        type: 'boolean',
        description: 'Return a per-graph overview instead of the full graph: node counts, entry points, called functions '
          + 'and variables. Costs roughly 5-10% of a full export — use it first on a large blueprint.',
      },
      includeAnalysis: {
        type: 'boolean',
        description: 'Add a risk analysis: expensive work in Tick, uncached casts, BeginPlay bloat, repeated calls. '
          + 'Defaults to false; use it before translating so the bad patterns are not copied into the C++.',
      },
      graph: {
        type: 'string',
        description: 'Export only this graph, matched case-insensitively against the graph name '
          + '(for example "EventGraph" or "BatteryDrain"). The cheapest way to read one part of a large blueprint.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          format: { type: 'string', enum: ['n2c_json', 'markdown'], required: true },
          data: { type: 'json', required: true },
          tokenEstimate: { type: 'integer', required: true },
          tokenEstimateMethod: { type: 'string' },
          exitCode: { type: 'integer', required: true },
          stderrTail: { type: 'string', required: true },
          source: { type: 'string', enum: ['uasset', 'editor'], required: true },
          reason: { type: 'string' },
          hint: { type: 'string' },
          error: { type: 'string' },
          analysis: {
            type: 'object',
            additionalProperties: false,
            properties: {
              summary: { type: 'string', required: true },
              risks: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    severity: { type: 'string', required: true },
                    rule: { type: 'string', required: true },
                    nodeId: { type: 'string' },
                    graph: { type: 'string' },
                    title: { type: 'string', required: true },
                    reason: { type: 'string', required: true },
                    fix: { type: 'string', required: true },
                  },
                },
              },
            },
          },
          pluginFix: {
            type: 'object',
            additionalProperties: false,
            properties: {
              file: { type: 'string', required: true },
              snippet: { type: 'string' },
              message: { type: 'string', required: true },
            },
          },
          ladder: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                step: { type: 'string', required: true },
                ok: { type: 'boolean', required: true },
                detail: { type: 'string' },
              },
            },
          },
          error: { type: 'string' },
          hint: { type: 'string' },
          stats: {
            type: 'object',
            additionalProperties: false,
            properties: {
              graphs: { type: 'integer' },
              nodes: { type: 'integer' },
              execChains: { type: 'integer' },
            },
          },
          truncated: { type: 'boolean' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderResult(/** @type {ExportResult} */ (value)) }],
    },
    isConcurrencySafe: () => true,
    timeoutMs: (RESAVE_TIMEOUT_SECONDS + FALLBACK_TIMEOUT_SECONDS + 60) * 1000,
    async execute(args) {
      return executeExport(args, deps)
    },
  }))
}

/**
 * @param {any} args
 * @param {BlueprintExportDeps} deps
 * @returns {Promise<ExportResult>}
 */
async function executeExport(args, deps) {
  const uprojectPath = typeof args?.uprojectPath === 'string' ? args.uprojectPath.trim() : ''
  if (uprojectPath.length === 0) {
    return failure('ASSET_INVALID', 'n2c_json', -1, '', 'uprojectPath is required')
  }
  // Every resolution step needs a real project: the `.uproject` locates Content/,
  // and the editor fallback opens exactly this file.
  if (!existsSync(uprojectPath)) {
    return failure(
      `uprojectPath does not exist: ${uprojectPath}`,
      'n2c_json',
      -1,
      '',
      'Pass the absolute path to the project\'s .uproject file.',
    )
  }

  const format = args?.format === 'markdown' ? 'markdown' : 'n2c_json'
  const includeInherited = args?.includeInherited === true
  const summarizeOnly = args?.summarizeOnly === true
  const includeAnalysis = args?.includeAnalysis === true
  const onlyGraph = typeof args?.graph === 'string' && args.graph.trim().length > 0
    ? args.graph.trim()
    : undefined

  /** @type {ReturnType<typeof parseAssetReference>} */
  let reference
  try {
    reference = parseAssetReference(args?.assetPath)
  } catch (error) {
    return failure(
      messageOf(error),
      format,
      -1,
      '',
      'assetPath must be a package path such as /Game/Folder/BP_Name',
    )
  }

  /** Trace of every step tried, so a failure explains itself. */
  /** @type {{ step: string, ok: boolean, detail?: string }[]} */
  const ladder = []

  const resolved = resolveAssetFile({ uprojectPath, reference })
  deps.log?.(`resolved ${reference.packagePath} -> ${resolved.uassetPath ?? '(not found)'}`)

  // A missing file is a caller mistake, not a parse failure: no amount of editor
  // work will make `/Game/Nope/BP_Missing` exist, so asking the editor would
  // burn a multi-minute session to reach the same answer.
  if (resolved.uassetPath === null) {
    return failure(
      `${resolved.reason ?? `no .uasset found for ${reference.packagePath}`} | tried: ${resolved.tried.join(', ')}`,
      format,
      -1,
      '',
      'Confirm the asset path (Content Browser: right-click the asset > Copy Reference) and that uprojectPath '
        + 'points at the project that owns it.',
      'uasset',
      'asset-not-found',
      [{ step: 'resolve-file', ok: false, detail: `tried: ${resolved.tried.join(', ')}` }],
    )
  }

  // ── Step 1: headless parse ────────────────────────────────────────────────
  /** @type {import('../bp/normalize.js').normalizeBlueprint|any} */
  let headless = null
  if (resolved.uassetPath !== null) {
    headless = await tryHeadless({ uprojectPath, reference, uassetPath: resolved.uassetPath, deps })
    ladder.push({
      step: 'headless-parse',
      ok: headless.kind === 'ok',
      detail: headless.kind === 'ok' ? undefined : `${headless.kind}: ${headless.message}`,
    })
    if (headless.kind === 'ok') {
      return buildResult({
        project: headless.project,
        assetPath: reference.packagePath,
        format,
        includeInherited,
        summarizeOnly,
        includeAnalysis,

        onlyGraph,
        exitCode: 0,
        stderrTail: '',
        source: 'uasset',
        uprojectPath,
        deps,
      })
    }
  }

  // ── Step 2: resave, then parse again ──────────────────────────────────────
  // Only an old package version is worth a resave: a missing file or an
  // unsupported node layout will not be fixed by rewriting the asset.
  if (headless !== null && headless.kind === 'unsupported_version') {
    deps.log?.(`resave attempt for ${reference.packagePath}`)
    const resave = await resavePackage({
      runEditorSession: deps.runEditorSession,
      uprojectPath,
      packagePath: reference.packagePath,
      timeoutSeconds: RESAVE_TIMEOUT_SECONDS,
    })
    if (!resave.success) ladder.push({ step: 'resave', ok: false, detail: resave.message })
    if (resave.success) {
      const reparsed = await tryHeadless({ uprojectPath, reference, uassetPath: /** @type {string} */ (resolved.uassetPath), deps })
      ladder.push({
        step: 'reparse-after-resave',
        ok: reparsed.kind === 'ok',
        detail: reparsed.kind === 'ok' ? undefined : `${reparsed.kind}: ${reparsed.message}`,
      })
      if (reparsed.kind === 'ok') {
        return buildResult({
          project: reparsed.project,
          assetPath: reference.packagePath,
          format,
          includeInherited,
          summarizeOnly,
          includeAnalysis,

          onlyGraph,
          exitCode: 0,
          stderrTail: '',
          source: 'uasset',
          uprojectPath,
          deps,
        })
      }
    }
    deps.log?.(`resave did not help: ${resave.message}`)
  }

  // ── Step 3: editor fallback ───────────────────────────────────────────────
  const fallback = await exportViaEditor({
    runEditorSession: deps.runEditorSession,
    uprojectPath,
    packagePath: reference.packagePath,
    assetPath: reference.packagePath,
    timeoutSeconds: FALLBACK_TIMEOUT_SECONDS,
    log: deps.log,
  })

  ladder.push({
    step: 'editor-fallback',
    ok: fallback.success && fallback.projection !== null,
    detail: fallback.success ? undefined : fallback.message,
  })
  if (fallback.success && fallback.projection !== null) {
    return buildResult({
      project: fallback.projection,
      assetPath: reference.packagePath,
      format,
      includeInherited,
      summarizeOnly,
      includeAnalysis,

      onlyGraph,
      exitCode: fallback.exitCode,
      stderrTail: fallback.stderrTail,
      source: 'editor',
      uprojectPath,
      deps,
    })
  }

  // ── Nothing worked: report the ladder that was tried ──────────────────────
  const reasons = []
  if (resolved.uassetPath === null) {
    reasons.push(resolved.reason ?? `no .uasset found for ${reference.packagePath}`)
    reasons.push(`tried: ${resolved.tried.join(', ')}`)
  } else if (headless !== null && headless.kind !== 'ok') {
    reasons.push(headless.message)
  }
  if (fallback.message.length > 0) reasons.push(fallback.message)
  // Only blame the plugin when the plugin is what stopped us. On a package that parsed cleanly with no
  // graphs, the missing plugin is irrelevant and naming it sends the caller down the wrong path.
  //
  // "Enable the plugin" is not actionable on its own: it ships with the engine, is disabled by
  // default, and lives in the .uproject. So the project file is read and the exact edit is reported —
  // including the case where it *is* enabled and the editor just needs a restart.
  let pluginGap
  if (fallback.jsonPluginAvailable === false && (headless === null || headless.kind !== 'no-graph')) {
    pluginGap = describeJsonPluginGap(uprojectPath)
    reasons.push(`Json Blueprint Utilities is not available to the editor: ${pluginGap.message}`)
    if (pluginGap.snippet !== undefined) reasons.push(`add to ${pluginGap.file}: ${pluginGap.snippet.replace(/\s+/g, ' ')}`)
  }

  const hint = headless !== null && headless.kind === 'no-graph'
    // Nothing is broken; the asset is the wrong kind. Say so, and say what to try instead.
    ? 'nothing failed: this package has no Blueprint graphs to export. Point assetPath at a Blueprint '
      + '(BPActor, BPWidget, BPInterface…), or use ue_navigate / ue_symbols for the C++ side of this asset.'
    : headless !== null && headless.kind === 'unsupported_version'
      ? 'This asset was saved by an older engine and could not be resaved. Open it in the editor and save it once, '
        + 'then export again for a full graph with execution flows.'
      : 'Run ue_editor_session with the same uprojectPath to see why the editor cannot start, '
        + 'or confirm the asset path with a Content Browser Copy Reference.'

  // Choose the most actionable reason rather than the last one that happened.
  // Order matters: the reason a caller acts on should be the one that explains the outcome. A
  // package that parsed cleanly and simply has no graphs is not a missing-plugin problem, and
  // sending the user to enable Json Blueprint Utilities would not help — the editor fallback cannot
  // export a material either.
  let reason = 'export-failed'
  if (headless !== null && headless.kind === 'no-graph') reason = 'no-graph'
  else if (headless !== null && headless.kind === 'unsupported_version') reason = 'unsupported-version'
  else if (fallback.jsonPluginAvailable === false) reason = 'json-plugin-missing'
  else if (fallback.timedOut === true) reason = 'editor-timeout'
  else if (fallback.busy !== undefined) reason = 'engine-busy'
  else if (headless !== null && headless.kind === 'failed') reason = 'parse-failed'
  else if (fallback.success === false) reason = 'editor-failed'

  const result = failure(reasons.join(' | '), format, fallback.exitCode, fallback.stderrTail, hint, 'editor', reason, ladder)
  if (pluginGap !== undefined) {
    result.pluginFix = {
      file: pluginGap.file,
      ...(pluginGap.snippet === undefined ? {} : { snippet: pluginGap.snippet }),
      message: pluginGap.message,
    }
  }
  return result
}

/**
 * One headless attempt, classifying the outcome for the resolution ladder.
 *
 * @param {object} options
 * @param {string} options.uprojectPath
 * @param {import('../bp/asset-path.js').AssetReference} options.reference
 * @param {string} options.uassetPath
 * @param {BlueprintExportDeps} options.deps
 * @returns {Promise<
 *   { kind: 'ok', project: import('../bp/types.js').BlueprintProjection } |
 *   { kind: 'unsupported_version', message: string } |
 *   { kind: 'failed', message: string }
 * >}
 */
async function tryHeadless(options) {
  const outcome = await parseBlueprintFile(options.uassetPath)
  options.deps.log?.(`headless parse ${options.uassetPath}: status=${outcome.status} failure=${outcome.failure || 'none'}`)

  if (outcome.projection === null) {
    if (outcome.failure === 'unsupported_version') {
      return { kind: 'unsupported_version', message: outcome.message }
    }
    return { kind: 'failed', message: outcome.message }
  }

  const nodes = countProjectionNodes(outcome.projection)
  if (nodes === 0) {
    // The old message blamed "a data-only asset, an interface, or an enum/struct blueprint". Measured
    // against a real project, most zero-graph packages are not Blueprints at all — materials,
    // textures and meshes dominate — so that sentence pointed the caller at the wrong thing. Report
    // what the parser saw instead of guessing the asset kind.
    const records = outcome.projection.blueprints ?? []
    const status = typeof outcome.projection.status === 'string' ? outcome.projection.status : 'unknown'
    const diagnostics = (outcome.projection.diagnostics ?? [])
      .map((entry) => entry.message)
      .filter((message) => typeof message === 'string' && message.length > 0)
      .slice(0, 2)

    return {
      kind: 'no-graph',
      message: `the package parsed as ${status} with ${records.length} record(s) and 0 graphs`
        + (diagnostics.length === 0 ? '' : `; parser said: ${diagnostics.join('; ')}`)
        + '. Expected for anything that is not a Blueprint — a material, texture, mesh, data asset, '
        + 'enum, struct or interface has no event graph to export, so this tool cannot read its data '
        + 'either. If you expected a graph, confirm the path points at a Blueprint.',
    }
  }
  return { kind: 'ok', project: outcome.projection }
}

/**
 * Normalize, optionally summarize, and package one successful export.
 *
 * @param {object} options
 * @param {import('../bp/types.js').BlueprintProjection} options.project
 * @param {string} options.assetPath
 * @param {'n2c_json'|'markdown'} options.format
 * @param {boolean} options.includeInherited
 * @param {boolean} options.summarizeOnly
 * @param {string|undefined} [options.onlyGraph] Restrict the export to one named graph.
 * @param {number} options.exitCode
 * @param {string} options.stderrTail
 * @param {'uasset'|'editor'} options.source
 * @param {string} options.uprojectPath
 * @param {BlueprintExportDeps} options.deps
 * @returns {Promise<ExportResult>}
 */
async function buildResult(options) {
  const record = options.project.blueprints?.[0]
  if (record === undefined) {
    return failure(
      'the parser returned no blueprint record',
      options.format,
      options.exitCode,
      options.stderrTail,
      '',
      options.source,
    )
  }

  /** @type {import('../bp/types.js').N2cDocument|null} */
  let parent = null
  if (options.includeInherited) {
    parent = await loadParentDocument(record, options.assetPath, options.uprojectPath, options.deps, options.source)
  }

  const { document, stats } = normalizeBlueprint({
    record,
    assetPath: options.assetPath,
    includeInherited: options.includeInherited && parent !== null,
    parent,
    source: options.source,
  })

  // A single-graph request is applied after normalization so the graph keeps the
  // ids it would have had in the full export: a caller can compare one graph
  // across two calls and the `N` numbers mean the same thing.
  if (options.onlyGraph !== undefined) {
    const wanted = options.onlyGraph.toLowerCase()
    const matched = document.graphs.filter((graph) => graph.name.toLowerCase() === wanted)
    if (matched.length === 0) {
      const available = document.graphs.map((graph) => graph.name).slice(0, 20)
      return failure(
        `no graph named "${options.onlyGraph}" in this blueprint`,
        options.format,
        options.exitCode,
        options.stderrTail,
        `Available graphs: ${available.join(', ')}${document.graphs.length > available.length ? ` (+${document.graphs.length - available.length} more)` : ''}`,
        options.source,
      )
    }
    document.graphs = matched
    document.stats = {
      source: options.source,
      graphs: matched.length,
      nodes: matched.reduce((sum, graph) => sum + graph.nodes.length, 0),
      execChains: matched.reduce((sum, graph) => sum + graph.flows.execution.length, 0),
    }
    stats.graphs = document.stats.graphs
    stats.nodes = document.stats.nodes
    stats.execChains = document.stats.execChains
  }

  if (!isSubstantive(document)) {
    return failure(
      'the blueprint has no graphs with nodes and declares no variables; '
        + 'there is nothing to translate (this is normal for a data-only or marker asset)',
      options.format,
      options.exitCode,
      options.stderrTail,
      '',
      options.source,
    )
  }

  if (options.summarizeOnly) {
    const summary = summarizeDocument(document)
    const data = options.format === 'markdown'
      ? renderSummaryMarkdown(summary).text
      : summary
    const text = options.format === 'markdown' ? /** @type {string} */ (data) : JSON.stringify(data)
    return {
      success: true,
      format: options.format,
      data,
      tokenEstimate: estimateTokens(text),
      tokenEstimateMethod: TOKEN_ESTIMATE_METHOD,
      exitCode: options.exitCode,
      stderrTail: options.stderrTail,
      source: options.source,
      stats,
      // The risk list belongs with the overview most of all: knowing what to avoid is
      // exactly what a caller deciding how to translate needs first.
      ...(options.includeAnalysis === true ? { analysis: analyzeDocument(document) } : {}),
    }
  }

  if (options.format === 'markdown') {
    const rendered = renderMarkdown(document)
    return {
      success: true,
      format: 'markdown',
      data: rendered.text,
      tokenEstimate: estimateTokens(rendered.text),
      tokenEstimateMethod: TOKEN_ESTIMATE_METHOD,
      exitCode: options.exitCode,
      stderrTail: options.stderrTail,
      source: options.source,
      stats,
      ...(rendered.truncated ? { truncated: true } : {}),
    }
  }

  return {
    success: true,
    format: 'n2c_json',
    data: document,
    tokenEstimate: estimateTokens(JSON.stringify(document)),
    tokenEstimateMethod: TOKEN_ESTIMATE_METHOD,
    ...(options.includeAnalysis === true ? { analysis: analyzeDocument(document) } : {}),
    exitCode: options.exitCode,
    stderrTail: options.stderrTail,
    source: options.source,
    stats,
  }
}

/**
 * Parse the parent blueprint so `includeInherited` can merge it in.
 *
 * A native parent (`/Script/Engine.Character`) has nothing to merge: its members
 * are already in the engine headers the translator includes. A missing or
 * unparseable parent is not an error either — the child export stands on its own
 * and the gap is visible in the result.
 *
 * @param {import('../bp/types.js').BlueprintRecord} record
 * @param {string} assetPath
 * @param {string} uprojectPath
 * @param {BlueprintExportDeps} deps
 * @param {'uasset'|'editor'} source
 * @returns {Promise<import('../bp/types.js').N2cDocument|null>}
 */
async function loadParentDocument(record, assetPath, uprojectPath, deps, source) {
  const parentClass = record.definition?.parent_class
  if (typeof parentClass !== 'string' || parentClass.length === 0) return null
  // `/Script/...` is native C++: nothing to parse, and pretending otherwise
  // would emit duplicate members.
  if (/^\/(Script|Engine)\//i.test(parentClass)) return null

  const parentAssetPath = parentClass.split('.')[0]
  /** @type {import('../bp/asset-path.js').AssetReference} */
  let reference
  try {
    reference = parseAssetReference(parentAssetPath)
  } catch {
    return null
  }
  /** Trace of every step tried, so a failure explains itself. */
  /** @type {{ step: string, ok: boolean, detail?: string }[]} */
  const ladder = []

  const resolved = resolveAssetFile({ uprojectPath, reference })
  if (resolved.uassetPath === null) {
    deps.log?.(`parent ${parentAssetPath} not found on disk; exporting the child only`)
    return null
  }
  const outcome = await tryHeadless({ uprojectPath, reference, uassetPath: resolved.uassetPath, deps })
  if (outcome.kind !== 'ok') {
    deps.log?.(`parent ${parentAssetPath} could not be parsed; exporting the child only`)
    return null
  }
  const parentRecord = outcome.project.blueprints?.[0]
  if (parentRecord === undefined) return null
  const normalized = normalizeBlueprint({
    record: parentRecord,
    assetPath: parentAssetPath,
    includeInherited: false,
    source,
  })
  void assetPath
  return normalized.document
}

/**
 * Rough token estimate for a block of text.
 * @param {string} text
 * @returns {number}
 */
/** How `tokenEstimate` is derived, reported so a caller does not treat it as exact. */
export const TOKEN_ESTIMATE_METHOD = `chars/${CHARS_PER_TOKEN}`

/**
 * @param {string} text
 * @returns {number}
 */
function estimateTokens(text) {
  return Math.ceil(text.length / CHARS_PER_TOKEN)
}

/**
 * Build a failed result with every schema field present.
 *
 * @param {string} message
 * @param {'n2c_json'|'markdown'} format
 * @param {number} exitCode
 * @param {string} stderrTail
 * @param {string} hint
 * @param {'uasset'|'editor'} [source] Which path produced this failure. Defaults to
 *   `uasset`, which is right whenever the editor was never reached.
 * @returns {ExportResult}
 */
/**
 * A failed export.
 *
 * `reason` is a stable code so a caller can branch on it instead of matching prose,
 * and `ladder` records every step that was tried with its own outcome. An agent that
 * gets `unsupported-version` knows the asset is too old for the reader; one that gets
 * `json-plugin-missing` knows to enable a plugin. A bare message would leave both
 * guessing.
 *
 * @param {string} message
 * @param {string} format
 * @param {number} exitCode
 * @param {string} stderrTail
 * @param {string} hint
 * @param {string} [source]
 * @param {string} [reason]
 * @param {{ step: string, ok: boolean, detail?: string }[]} [ladder]
 */
function failure(message, format, exitCode, stderrTail, hint, source = 'uasset', reason = 'unknown', ladder = []) {
  /** @type {ExportResult} */
  const result = {
    success: false,
    format,
    data: format === 'markdown' ? '' : { schema: 'n2c/v1', error: message },
    tokenEstimate: 0,
    exitCode,
    stderrTail,
    source,
    reason,
    error: message,
  }
  if (hint.length > 0) result.hint = hint
  if (ladder.length > 0) result.ladder = ladder
  return result
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function messageOf(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Render the model-facing text for one result.
 *
 * This is the only thing most turns actually read, so it carries the three
 * things a caller needs to decide its next step: what was produced, how big it
 * is, and — when it is big — the cheaper alternative.
 *
 * @param {ExportResult} value
 * @returns {string}
 */
export function renderResult(value) {
  if (value.success !== true) {
    const lines = [`export failed: ${value.error ?? 'unknown error'}`]
    if (value.stderrTail.trim().length > 0) lines.push(`  stderr: ${value.stderrTail.trim().slice(-1200)}`)
    if (typeof value.hint === 'string' && value.hint.length > 0) lines.push(`  do this: ${value.hint}`)
    // "Enable the plugin" is a hunt; the snippet is a fix. Show it here so the caller does not have
    // to re-read the project file to find out where and how.
    const fix = /** @type {any} */ (value).pluginFix
    if (fix !== undefined) {
      lines.push(`  ${fix.message}`)
      if (typeof fix.snippet === 'string' && fix.snippet.length > 0) {
        lines.push(`  add this to ${fix.file}:`)
        for (const line of fix.snippet.split('\n')) lines.push(`    ${line}`)
      }
    }
    return lines.join('\n')
  }

  const stats = value.stats ?? { graphs: 0, nodes: 0, execChains: 0 }
  // The label must not overstate what came back: only the Python fallback is
  // pin-blind, so only it may be described as having no execution flow.
  const sourceLabel = value.source === 'uasset'
    ? 'headless .uasset parse'
    : 'editor fallback (no execution flow — see coverageGaps)'

  const header = [
    `blueprint export · ${value.format} · ${stats.graphs} graph(s) · ${stats.nodes} node(s) · `
      + `${stats.execChains} exec chain(s) · ≈${value.tokenEstimate} tokens · ${sourceLabel}`,
  ]

  // Tell the caller, before it reads anything, that a cheaper view exists. This
  // is what keeps a 1487-node blueprint from displacing the code being written.
  if (value.tokenEstimate > LARGE_EXPORT_TOKENS) {
    header.push(
      `  This blueprint is large (≈${value.tokenEstimate} tokens across ${stats.graphs} graph(s)). `
        + 'Call again with summarizeOnly:true for an overview, or graph:"<name>" to export one graph.',
    )
  }

  let body
  if (value.format === 'markdown') {
    body = typeof value.data === 'string' ? value.data : ''
    if (body.length > MARKDOWN_LIMIT) body = truncate(body, MARKDOWN_LIMIT).text
  } else {
    let json
    try {
      json = JSON.stringify(value.data, null, 1)
    } catch (error) {
      json = `{"schema":"n2c/v1","error":"result could not be serialized: ${messageOf(error)}"}`
    }
    if (json.length > JSON_RENDER_LIMIT) {
      body = `${truncate(json, JSON_RENDER_LIMIT).text}\n`
        + '[structured `data` field holds the complete document; this text view is capped. '
        + 'Use summarizeOnly:true, or format:markdown for a readable view.]'
    } else {
      body = json
    }
  }

  if (value.truncated === true) {
    header.push('  (the document itself was truncated at its format limit; the summary view is unaffected)')
  }
  return `${header.join('\n')}\n\n${body}`
}

export { EDITOR_PIN_GAP, normalizeGraph }
