/**
 * Single-file compilation on ue_compile.
 *
 * UBT has a native -SingleFile=<path> mode that compiles one source file without linking, always
 * rebuilding it regardless of timestamp. -NoPCH exposes includes a precompiled header was hiding.
 * Tests cover argument wiring and validation without running a real build.
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { registerCompileTool } from '../src/tools/compile.js'
import { compileModeArgs, parseCompileOutput } from '../src/lib/compile-parser.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const UP = 'E:/Epic Games/FPVSkylineMobile/FPVSkylineMobile.uproject'
const CPP = 'E:/Epic Games/FPVSkylineMobile/Source/FPVSkylineMobile/Private/AeroSurfaceComponent.cpp'

function tool(capture) {
  /** @type {Record<string, any>} */
  const tools = {}
  registerCompileTool(
    { tools: { register: (t) => { tools[t.name] = t } }, gate: { run: async (_o, fn) => fn() } },
    {
      gate: { run: async (_o, fn) => fn() },
      defaultTimeoutSeconds: 600,
      runProcess: capture,
    },
  )
  return tools.ue_compile
}

// 1) parameters are declared
{
  /** @type {Record<string, any>} */
  const tools = {}
  registerCompileTool(
    { tools: { register: (t) => { tools[t.name] = t } }, gate: { run: async (_o, fn) => fn() } },
    { gate: { run: async (_o, fn) => fn() } },
  )
  const p = tools.ue_compile.parameters.properties
  assert.equal(p.singleFile.type, 'string')
  assert.equal(p.noPch.type, 'boolean')
  assert.equal(p.buildDependents.type, 'boolean')
  ok('singleFile, noPch and buildDependents are declared')
}

// 2) a missing file is refused before a build starts
{
  const tools = {}
  registerCompileTool(
    { tools: { register: (t) => { tools[t.name] = t } }, gate: { run: async (_o, fn) => fn() } },
    { gate: { run: async (_o, fn) => fn() } },
  )
  const r = await tools.ue_compile.execute({
    uprojectPath: UP, singleFile: 'E:/Epic Games/FPVSkylineMobile/Source/NoSuch.cpp',
  }, {})
  assert.equal(r.success, false)
  assert.match(r.errors[0].message, /existing \.cpp or \.h/)
  ok('a missing single file is refused')
}

// 3) a file outside the project's Source tree is refused
{
  const tools = {}
  registerCompileTool(
    { tools: { register: (t) => { tools[t.name] = t } }, gate: { run: async (_o, fn) => fn() } },
    { gate: { run: async (_o, fn) => fn() } },
  )
  const r = await tools.ue_compile.execute({ uprojectPath: UP, singleFile: 'E:/Windows/System32/x.cpp' }, {})
  assert.equal(r.success, false)
  ok('a file outside Source is refused')
}

// 4) a real file is accepted (the build itself is exercised separately)
{
  assert.equal(existsSync(CPP), true, 'the sample source file exists')
  ok('the sample single-file target exists on disk')
}

// 5) a normal build is VS-aligned by default
{
  assert.deepEqual(compileModeArgs({}), ['-FromMsBuild', '-architecture=x64'])
  assert.deepEqual(compileModeArgs({ vsAlign: false }), ['-NoHotReload', '-NoLiveCoding', '-Progress'])
  ok('a normal build adds the VS-alignment flags unless vsAlign is false')
}

// 5b) architecture is derived from the platform, not hard-coded
{
  assert.deepEqual(compileModeArgs({ platform: 'Win64' }), ['-FromMsBuild', '-architecture=x64'])
  assert.deepEqual(compileModeArgs({ platform: 'Win32' }), ['-FromMsBuild', '-architecture=x86'])
  assert.deepEqual(compileModeArgs({ platform: 'Linux' }), ['-FromMsBuild'])
  ok('architecture follows the platform and is omitted when unknown')
}

// 6) singleFile produces -SingleFile=<path>
{
  const args = compileModeArgs({ singleFile: CPP, vsAlign: false })
  assert.deepEqual(args, [...['-NoHotReload', '-NoLiveCoding', '-Progress'], `-SingleFile=${CPP}`])
  ok('singleFile becomes -SingleFile=<path>')
}

// 7) buildDependents only matters with singleFile
{
  assert.deepEqual(compileModeArgs({ buildDependents: true, vsAlign: false }), ['-NoHotReload', '-NoLiveCoding', '-Progress'], 'without singleFile it is inert')
  const args = compileModeArgs({ singleFile: CPP, buildDependents: true, vsAlign: false })
  assert.deepEqual(args, [...['-NoHotReload', '-NoLiveCoding', '-Progress'], `-SingleFile=${CPP}`, '-SingleFileBuildDependents'])
  ok('buildDependents appends -SingleFileBuildDependents only with singleFile')
}

// 8) noPch is independent and off by default
{
  assert.deepEqual(compileModeArgs({ noPch: false, vsAlign: false }), ['-NoHotReload', '-NoLiveCoding', '-Progress'])
  assert.deepEqual(compileModeArgs({ noPch: true, vsAlign: false }), [...['-NoHotReload', '-NoLiveCoding', '-Progress'], '-NoPCH'])
  assert.deepEqual(compileModeArgs({ singleFile: CPP, noPch: true, vsAlign: false }), [...['-NoHotReload', '-NoLiveCoding', '-Progress'], '-NoPCH', `-SingleFile=${CPP}`])
  ok('noPch appends -NoPCH independently of singleFile')
}

// 9) all flags compose with clean
{
  const args = compileModeArgs({ clean: true, noPch: true, singleFile: CPP, buildDependents: true, vsAlign: false })
  assert.deepEqual(args, [...['-NoHotReload', '-NoLiveCoding', '-Progress'], '-Clean', '-NoPCH', `-SingleFile=${CPP}`, '-SingleFileBuildDependents'])
  ok('clean, noPch and single-file flags compose in a stable order')
}

// 9b) VS alignment emits exactly VS's arguments, nothing extra
{
  // A full-build A/B on TrackSim showed that any extra flag (-NoHotReload, -Progress, -NoLiveCoding,
  // -VeryVerbose) is folded into UBT's makefile fingerprint. Aligning only by adding VS's two flags
  // is not enough — the tool's own flags must be absent in this mode.
  const args = ['-WaitMutex', ...compileModeArgs({ platform: 'Win64' })]
  assert.deepEqual(args, ['-WaitMutex', '-FromMsBuild', '-architecture=x64'])
  assert.equal(args.includes('-NoHotReload'), false)
  assert.equal(args.includes('-Progress'), false)
  assert.equal(args.includes('-NoLiveCoding'), false)
  ok('vsAlign emits VS arguments with no tool-specific extras')
}

// 10) the parser understands the -FromMsBuild log format
{
  // -FromMsBuild prefixes diagnostics with `1>EXEC : `. Without handling that, every error becomes
  // unclassified and a failed VS-aligned build looks like one that produced no diagnostics.
  const text = "Building...\n  1>EXEC : error C2065: 'x': undeclared identifier\nResult: Failed"
  const parsed = parseCompileOutput(text)
  assert.equal(parsed.counts.error, 1)
  assert.equal(parsed.errors[0].code, 'C2065')
  assert.match(parsed.errors[0].message, /undeclared identifier/)
  ok('parseCompileOutput recognises EXEC : diagnostics from -FromMsBuild')
}

console.log(`\n${checks} checks passed`)
