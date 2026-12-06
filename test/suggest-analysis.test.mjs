/**
 * Compile suggestions and Blueprint risk analysis: both must name a concrete action,
 * and neither may invent a finding it cannot justify.
 */
import assert from 'node:assert/strict'
import { suggestFixes } from '../src/lib/compile-suggestions.js'
import { analyzeDocument } from '../src/bp/analysis.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const suggest = (entries) => suggestFixes({ errors: entries, outputText: '' })

// 1) unresolved external names the symbol and the Build.cs remedy
{
  const s = suggest([{ severity: 'error', code: 'LNK2019',
    message: 'unresolved external symbol "void __cdecl Foo(void)" referenced in function Main' }])
  assert.equal(s[0].rule, 'unresolved-external')
  assert.match(s[0].reason, /Foo/)
  assert.match(s[0].fix, /DependencyModuleNames/)
  ok('unresolved external points at the module dependency')
}

// 2) a missing include suggests the owning module when the path reveals it
{
  const s = suggest([{ severity: 'error', code: 'C1083',
    message: 'Cannot open include file: "Aero/Public/AeroMesh.h"' }])
  assert.equal(s[0].rule, 'missing-include')
  assert.equal(s[0].addToBuildCs, 'Aero')
  ok('a missing include names the module to add when the path reveals it')
}

// 3) a BOM-free duplicate header message produces the rename advice with both paths
{
  const s = suggest([{ severity: 'error',
    message: "Two headers with the same name is not allowed. 'E:/P/Public/Pawn/x.h' conflicts with 'E:/P/Public/x.h'" }])
  assert.equal(s[0].rule, 'uht-duplicate-header')
  assert.match(s[0].fix, /Pawn\/x\.h/)
  ok('duplicate header advice names both files')
}

// 4) unknown errors produce no suggestion rather than a generic one
{
  const s = suggest([{ severity: 'error', message: 'something entirely unfamiliar happened' }])
  assert.equal(s.length, 0, 'an unrecognised error yields no advice')
  ok('an unrecognised error yields no invented advice')
}

// 5) warnings alone never produce a suggestion
{
  const s = suggest([{ severity: 'warning', code: 'C4996', message: 'deprecated' }])
  assert.equal(s.length, 0)
  ok('warnings do not produce fix advice')
}

// 6) analysis flags work inside a per-frame chain
{
  const doc = {
    graphs: [{
      name: 'EventGraph',
      nodes: [
        { id: 'N1', type: 'event', name: 'ReceiveTick' },
        { id: 'N2', type: 'cast', name: 'Cast<APawn>' },
        { id: 'N3', type: 'spawn_actor', name: 'SpawnActor' },
      ],
      flows: { execution: ['N1->N2->N3'] },
    }],
  }
  const a = analyzeDocument(doc)
  const rules = a.risks.map((risk) => risk.rule)
  assert.ok(rules.includes('tick-expensive-node'))
  const cast = a.risks.find((risk) => risk.title.includes('Cast'))
  assert.equal(cast.severity, 'high')
  ok(`analysis flags ${a.risks.length} risk(s) inside Tick`)
}

// 7) analysis stays quiet on a clean graph
{
  const doc = {
    graphs: [{
      name: 'EventGraph',
      nodes: [
        { id: 'N1', type: 'event', name: 'BeginPlay' },
        { id: 'N2', type: 'call', name: 'Initialise' },
      ],
      flows: { execution: ['N1->N2'] },
    }],
  }
  const a = analyzeDocument(doc)
  assert.equal(a.risks.length, 0, 'a short BeginPlay chain is not a risk')
  ok('a clean graph produces no findings')
}

// 8) repeated casts of one type collapse into a single finding
{
  const doc = {
    graphs: [{
      name: 'G',
      nodes: [
        { id: 'N1', type: 'cast', name: 'Cast<APawn>' },
        { id: 'N2', type: 'cast', name: 'Cast<APawn>' },
      ],
      flows: { execution: ['N1->N2'] },
    }],
  }
  const a = analyzeDocument(doc)
  const repeated = a.risks.filter((risk) => risk.rule === 'repeated-cast')
  assert.equal(repeated.length, 1)
  assert.match(repeated[0].title, /× 2/)
  ok('repeated casts of one type produce one finding')
}

/*
 * UHT does not always name two different paths.
 *
 * For one real conflict in the reference project it prints the same path twice, so echoing its
 * message produced the advice "rename one of X / X" — which names nothing. The pair has to be
 * recovered from the project itself.
 */
{
  const { duplicateHeaderPair } = await import('../src/lib/compile-suggestions.js')
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const root = mkdtempSync(join(tmpdir(), 'ue-uht-'))
  const project = join(root, 'P')
  mkdirSync(join(project, 'Source', 'G', 'Public', 'Pawn'), { recursive: true })
  writeFileSync(join(project, 'Source', 'G', 'Public', 'Pawn', 'Thing.h'), '// a', 'utf8')
  writeFileSync(join(project, 'Source', 'G', 'Public', 'Thing.h'), '// b', 'utf8')

  // A message that names both files is used as-is.
  const both = "Two headers with the same name is not allowed. 'E:\\x\\Public\\Pawn\\Thing.h' conflicts with 'E:\\x\\Public\\Thing.h'"
  const fromMessage = duplicateHeaderPair(both, project)
  assert.equal(fromMessage.source, 'message')
  assert.equal(fromMessage.paths.length, 2)
  assert.notEqual(fromMessage.paths[0], fromMessage.paths[1])

  // A degenerate message is resolved from the project instead of being echoed back.
  const degenerate = "Two headers with the same name is not allowed. 'E:\\x\\Public\\Pawn\\Thing.h' conflicts with 'E:\\x\\Public\\Pawn\\Thing.h'"
  const fromProject = duplicateHeaderPair(degenerate, project)
  assert.equal(fromProject.source, 'project')
  assert.equal(fromProject.paths.length, 2, 'the real pair is found, not the repeated path')
  assert.ok(fromProject.paths.some((path) => path.endsWith('Pawn/Thing.h')))
  assert.ok(fromProject.paths.some((path) => path.endsWith('Public/Thing.h')))

  // With no project to consult, say so rather than invent a second path.
  const none = duplicateHeaderPair(degenerate, undefined)
  assert.equal(none.source, 'none')
  assert.equal(none.paths.length, 1)

  // Two conflicts in one build must both be reported. UHT files every one of them against the
  // manifest with no line, so a `rule|file|line` key silently merged them and dropped one.
  const { suggestFixes } = await import('../src/lib/compile-suggestions.js')
  const error = (name) => ({
    severity: 'error',
    file: 'Build.uhtmanifest',
    message: `Two headers with the same name is not allowed. 'E:\\x\\Public\\Pawn\\${name}.h' conflicts with 'E:\\x\\Public\\Pawn\\${name}.h'`,
  })
  const suggestions = suggestFixes({ errors: [error('One'), error('Two'), error('One')], outputText: '', projectDir: project })
  assert.equal(suggestions.length, 2, 'one suggestion per conflict, duplicates collapsed')

  rmSync(root, { recursive: true, force: true })
  ok('a degenerate UHT conflict is resolved from the project, and every conflict is reported')
}

console.log(`\n${checks} checks passed`)
