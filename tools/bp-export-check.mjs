/**
 * Real-asset harness for `ue_blueprint_export`.
 *
 * Not a unit test: it wires the tool exactly as `index.js` does (stub `ctx`,
 * fake `runEditorSession`) and runs it against real `.uasset` files, then prints
 * the actual output so the numbers in the report are reproducible.
 *
 * Usage:
 *   node tools/bp-export-check.mjs <uprojectPath> [assetPath...]
 */

import { registerBlueprintExportTool } from '../src/tools/blueprint-export.js'
import { renderResult } from '../src/tools/blueprint-export.js'

/**
 * A registration context that captures the definition instead of publishing it.
 */
function makeContext() {
  /** @type {any} */
  const captured = { definition: null }
  return {
    captured,
    effect: () => () => {},
    tools: {
      register: (definition) => {
        captured.definition = definition
        return () => {}
      },
    },
  }
}

/**
 * An editor session stand-in that records calls and fails like a broken project
 * would, so the fallback ladder can be observed without launching Unreal.
 * @param {string} mode
 */
function makeRunner(mode) {
  /** @type {any[]} */
  const calls = []
  const runner = async (request) => {
    calls.push(request)
    if (mode === 'fail') {
      return {
        success: false,
        exitCode: 1,
        timedOut: false,
        durationMs: 1200,
        stdoutTail: 'LogInit: Display: Engine start up',
        stderrTail: 'LogWindows: Error: UnrealEditor-Cmd.exe needs to be rebuilt: it is out of date with the project binaries',
        truncated: false,
        residuals: [],
      }
    }
    return { success: true, exitCode: 0, timedOut: false, durationMs: 10, stdoutTail: '', stderrTail: '', truncated: false, residuals: [] }
  }
  return { runner, calls }
}

const [, , uprojectPath, ...assets] = process.argv
if (uprojectPath === undefined) {
  console.error('usage: node tools/bp-export-check.mjs <uprojectPath> [assetPath...]')
  process.exit(2)
}

for (const assetPath of assets.length > 0 ? assets : ['/Game/RealisticDrone/DroneCharacter/BP_RealisticDrone']) {
  for (const format of ['n2c_json', 'markdown']) {
    const ctx = makeContext()
    const { runner, calls } = makeRunner('fail')
    registerBlueprintExportTool(ctx, {
      runEditorSession: runner,
      log: (message) => process.stderr.write(`  [log] ${message}\n`),
    })

    const started = Date.now()
    const result = await ctx.captured.definition.execute(
      { uprojectPath, assetPath, format },
      {},
    )
    const elapsed = Date.now() - started

    console.log(`\n${'='.repeat(78)}`)
    console.log(`ASSET ${assetPath} · format=${format} · ${elapsed}ms · editor calls=${calls.length}`)
    console.log('='.repeat(78))
    console.log(`success=${result.success} source=${result.source} exitCode=${result.exitCode} `
      + `tokenEstimate=${result.tokenEstimate} stats=${JSON.stringify(result.stats)}`)
    if (result.error !== undefined) console.log(`error: ${result.error}`)
    if (result.hint !== undefined) console.log(`hint: ${result.hint}`)

    const rendered = renderResult(result)
    const lines = rendered.split('\n')
    console.log(`\n--- rendered (${lines.length} lines, ${rendered.length} chars) ---`)
    console.log(lines.slice(0, 60).join('\n'))
    if (lines.length > 60) console.log(`... (${lines.length - 60} more lines)`)

    if (result.format === 'markdown' && typeof result.data === 'string') {
      console.log('\n--- markdown execution-flow excerpt ---')
      const md = result.data
      const flowAt = md.indexOf('### Execution flow')
      if (flowAt >= 0) console.log(md.slice(flowAt, flowAt + 2200))
      else console.log('(no execution flow section)')
    }
    if (result.format === 'n2c_json' && result.success) {
      const doc = result.data
      console.log('\n--- n2c structural summary ---')
      console.log(`blueprint: ${JSON.stringify(doc.blueprint)}`)
      console.log(`variables: ${doc.variables.length}, first 5: ${JSON.stringify(doc.variables.slice(0, 5))}`)
      for (const graph of doc.graphs.slice(0, 3)) {
        console.log(`graph ${graph.name} [${graph.kind}] nodes=${graph.nodes.length} `
          + `chains=${graph.flows.execution.length} dataFlows=${graph.dataFlows.length}`)
        console.log(`  first nodes: ${JSON.stringify(graph.nodes.slice(0, 4))}`)
        console.log(`  execution: ${JSON.stringify(graph.flows.execution.slice(0, 4))}`)
        console.log(`  dataFlows: ${JSON.stringify(graph.dataFlows.slice(0, 3))}`)
      }
    }
  }
}

// ── summarizeOnly cost check ────────────────────────────────────────────────
{
  const assetPath = assets[0] ?? '/Game/RealisticDrone/DroneCharacter/BP_RealisticDrone'
  const ctx = makeContext()
  const { runner } = makeRunner('fail')
  registerBlueprintExportTool(ctx, { runEditorSession: runner })
  const full = await ctx.captured.definition.execute({ uprojectPath, assetPath, format: 'n2c_json' }, {})
  const brief = await ctx.captured.definition.execute(
    { uprojectPath, assetPath, format: 'n2c_json', summarizeOnly: true },
    {},
  )
  console.log(`\n${'='.repeat(78)}`)
  console.log(`SUMMARIZE ONLY · ${assetPath}`)
  console.log('='.repeat(78))
  console.log(`full: ${full.tokenEstimate} tokens · summary: ${brief.tokenEstimate} tokens `
    + `· ratio ${((brief.tokenEstimate / Math.max(1, full.tokenEstimate)) * 100).toFixed(1)}%`)
  console.log(JSON.stringify(brief.data, null, 1).slice(0, 1800))
}
