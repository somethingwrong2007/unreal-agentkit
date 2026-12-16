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
import { compileModeArgs } from '../src/lib/compile-parser.js'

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

// 5) no flags for a normal build
{
  assert.deepEqual(compileModeArgs({}), [])
  ok('a normal build adds no mode flags')
}

// 6) singleFile produces -SingleFile=<path>
{
  const args = compileModeArgs({ singleFile: CPP })
  assert.deepEqual(args, [`-SingleFile=${CPP}`])
  ok('singleFile becomes -SingleFile=<path>')
}

// 7) buildDependents only matters with singleFile
{
  assert.deepEqual(compileModeArgs({ buildDependents: true }), [], 'without singleFile it is inert')
  const args = compileModeArgs({ singleFile: CPP, buildDependents: true })
  assert.deepEqual(args, [`-SingleFile=${CPP}`, '-SingleFileBuildDependents'])
  ok('buildDependents appends -SingleFileBuildDependents only with singleFile')
}

// 8) noPch is independent and off by default
{
  assert.deepEqual(compileModeArgs({ noPch: false }), [])
  assert.deepEqual(compileModeArgs({ noPch: true }), ['-NoPCH'])
  assert.deepEqual(compileModeArgs({ singleFile: CPP, noPch: true }), ['-NoPCH', `-SingleFile=${CPP}`])
  ok('noPch appends -NoPCH independently of singleFile')
}

// 9) all flags compose with clean
{
  const args = compileModeArgs({ clean: true, noPch: true, singleFile: CPP, buildDependents: true })
  assert.deepEqual(args, ['-Clean', '-NoPCH', `-SingleFile=${CPP}`, '-SingleFileBuildDependents'])
  ok('clean, noPch and single-file flags compose in a stable order')
}

console.log(`\n${checks} checks passed`)
