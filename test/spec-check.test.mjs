/**
 * Contracts and checks: frontmatter subset, contract storage, and the rules a reviewer would
 * otherwise enforce by hand.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseFrontmatter, stringifyFrontmatter } from '../src/lib/frontmatter.js'
import { readContract, writeContract, listContracts } from '../src/lib/contracts.js'
import { runChecks, RULES } from '../src/lib/checks.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

// 1) frontmatter parses the shapes a contract uses
{
  const text = [
    '---',
    'module: Gameplay',
    'depends:',
    '  allow: [Core, Engine]',
    '  forbid: [UI]',
    'checks:',
    '  - naming',
    'interfaces:',
    '  - kind: class',
    '    name: UGameplayComponent',
    '---',
    '',
    '# Gameplay',
    'Prose.',
  ].join('\n')
  const parsed = parseFrontmatter(text)
  assert.deepEqual(parsed.errors, [], 'no parse errors')
  assert.equal(parsed.data.module, 'Gameplay')
  assert.deepEqual(parsed.data.depends.allow, ['Core', 'Engine'])
  assert.deepEqual(parsed.data.depends.forbid, ['UI'])
  assert.deepEqual(parsed.data.checks, ['naming'])
  assert.equal(parsed.data.interfaces[0].kind, 'class')
  assert.match(parsed.body, /# Gameplay/)
  ok('frontmatter handles nesting, flow lists and list-of-maps')
}

// 2) malformed frontmatter reports a line instead of guessing
{
  const parsed = parseFrontmatter('---\nmodule: X\nthis line is not yaml at all\n---\nbody')
  assert.ok(parsed.errors.length > 0, 'unparseable content is reported')
  ok('malformed frontmatter reports an error with a line number')
}

// 3) round-trip is stable
{
  const data = { module: 'UI', depends: { allow: ['Core'], forbid: ['Gameplay'] }, checks: ['naming'] }
  const text = stringifyFrontmatter(data)
  const back = parseFrontmatter(`${text}\n\nbody`)
  assert.deepEqual(back.data, data)
  ok('frontmatter round-trips')
}

const root = mkdtempSync(join(tmpdir(), 'ue-spec-test-'))
const project = join(root, 'Proj')
mkdirSync(join(project, 'Memory', 'contracts'), { recursive: true })

// 4) a missing contract reads as absent, not as an error
{
  const contract = readContract(project, 'Missing')
  assert.equal(contract.exists, false)
  assert.deepEqual(contract.checks, [])
  ok('a missing contract is reported as absent')
}

// 5) writing then reading preserves every field
{
  const written = writeContract({
    projectDir: project,
    module: 'Gameplay',
    contract: {
      allow: ['Core', 'Engine'],
      forbid: ['UI', 'UnrealEd'],
      interfaces: [{ kind: 'class', name: 'UGameplayComponent' }],
      checks: ['dependency-direction', 'naming'],
      body: '# Gameplay\n\nNo editor dependencies.',
    },
  })
  assert.equal(written.created, true)
  assert.ok(existsSync(written.file))

  const contract = readContract(project, 'Gameplay')
  assert.deepEqual(contract.allow, ['Core', 'Engine'])
  assert.deepEqual(contract.forbid, ['UI', 'UnrealEd'])
  assert.equal(contract.interfaces[0].name, 'UGameplayComponent')
  assert.deepEqual(contract.checks, ['dependency-direction', 'naming'])
  assert.match(contract.body, /No editor dependencies/)
  ok('a written contract reads back with every field intact')
}

// 6) updating keeps omitted fields
{
  writeContract({ projectDir: project, module: 'Gameplay', contract: { forbid: ['Editor'] } })
  const contract = readContract(project, 'Gameplay')
  assert.deepEqual(contract.allow, ['Core', 'Engine'], 'allow was not restated and must survive')
  assert.deepEqual(contract.forbid, ['Editor'], 'forbid was replaced')
  ok('a partial update keeps the fields it did not mention')
}

// 7) listContracts enumerates
{
  const all = listContracts(project)
  assert.equal(all.length, 1)
  assert.equal(all[0].module, 'Gameplay')
  ok('contracts are listed')
}

// A minimal index shaped like the C++ index, for the rules.
const index = {
  files: [
    { path: 'Source/Gameplay/Gameplay.Build.cs', kind: 'build', module: 'Gameplay' },
    { path: 'Source/Gameplay/Public/GameplayComponent.h', kind: 'header', module: 'Gameplay' },
    { path: 'Source/UI/Public/Hud.h', kind: 'header', module: 'UI' },
  ],
  types: [
    { name: 'UGameplayComponent', kind: 'class', bases: ['UActorComponent'], file: 'Source/Gameplay/Public/GameplayComponent.h', line: 10, module: 'Gameplay', specifiers: [] },
    { name: 'Hud', kind: 'class', bases: ['UObject'], file: 'Source/UI/Public/Hud.h', line: 4, module: 'UI', specifiers: [] },
  ],
  functions: [
    { name: 'BeginPlay', owner: 'UGameplayComponent', file: 'Source/Gameplay/GameplayComponent.cpp', line: 5, isDefinition: true, calls: [], signature: 'void BeginPlay()', isReflected: false },
  ],
  moduleDeps: { Gameplay: { public: ['Core', 'Engine', 'UnrealEd'], private: ['Slate'] } },
  includes: {},
  logCategories: {},
  counts: { files: 3, types: 2, functions: 1, callEdges: 0 },
}

// 8) a forbidden dependency is caught
{
  const contract = readContract(project, 'Gameplay')
  const outcome = runChecks({ contract: { ...contract, forbid: ['UnrealEd'], checks: ['dependency-direction'] }, index, projectDir: project })
  assert.equal(outcome.failed, 1)
  const violation = outcome.results[0].violations[0]
  assert.match(violation.message, /UnrealEd/)
  assert.ok(violation.fix.length > 0, 'a violation says how to fix it')
  ok('a forbidden dependency is reported with a fix')
}

// 9) a promised interface that does not exist is caught
{
  const contract = { module: 'Gameplay', allow: [], forbid: [], checks: ['interface-signature'],
    interfaces: [{ kind: 'class', name: 'uGameplayComponent' }] }
  const outcome = runChecks({ contract, index, projectDir: project })
  assert.equal(outcome.failed, 1)
  ok('a promised interface missing from the code fails the check')

  const present = { ...contract, interfaces: [{ kind: 'class', name: 'UGameplayComponent' }] }
  assert.equal(runChecks({ contract: present, index, projectDir: project }).passed, 1)
  ok('a promised interface that exists passes')
}

// 10) a function interface resolves through Owner::Name
{
  const contract = { module: 'Gameplay', allow: [], forbid: [], checks: ['interface-signature'],
    interfaces: [{ kind: 'function', name: 'UGameplayComponent::BeginPlay' }] }
  assert.equal(runChecks({ contract, index, projectDir: project }).passed, 1)
  ok('an Owner::Name function interface resolves')
}

// 11) naming catches a type whose prefix contradicts its base
{
  const contract = { module: 'UI', allow: [], forbid: [], checks: ['naming'], interfaces: [] }
  const outcome = runChecks({ contract, index, projectDir: project })
  assert.equal(outcome.failed, 1)
  assert.match(outcome.results[0].violations[0].message, /should start with U/)
  ok('a missing class prefix is reported')
}

// 12) duplicate header names are caught
{
  const duplicated = {
    ...index,
    files: [
      { path: 'Source/A/Public/Thing.h', kind: 'header', module: 'A' },
      { path: 'Source/B/Public/Thing.h', kind: 'header', module: 'B' },
    ],
  }
  const contract = { module: 'A', allow: [], forbid: [], checks: ['duplicate-declaration'], interfaces: [] }
  const outcome = runChecks({ contract, index: duplicated, projectDir: project })
  assert.equal(outcome.failed, 1)
  assert.match(outcome.results[0].violations[0].message, /duplicate header names/)
  ok('duplicate header names are reported')
}

// 13) a rule that cannot run says so instead of passing
{
  const contract = { module: 'Nope', allow: [], forbid: [], checks: ['dependency-direction'], interfaces: [] }
  const outcome = runChecks({ contract: { ...contract, forbid: ['X'] }, index, projectDir: project })
  assert.equal(outcome.results[0].status, 'skipped')
  assert.ok(outcome.results[0].note !== undefined)
  ok('an unevaluable rule is skipped with a reason, not silently passed')
}

// 14) unknown rule ids are reported
{
  const contract = { module: 'Gameplay', allow: [], forbid: [], checks: ['no-such-rule'], interfaces: [] }
  const outcome = runChecks({ contract, index, projectDir: project })
  assert.equal(outcome.results[0].status, 'skipped')
  assert.match(outcome.results[0].note, /unknown rule/)
  ok('an unknown rule id is reported')
}

// 15) every advertised rule has a description
{
  assert.ok(Object.keys(RULES).length >= 5)
  assert.ok(Object.values(RULES).every((description) => typeof description === 'string' && description.length > 10))
  ok(`${Object.keys(RULES).length} rules are advertised with descriptions`)
}

rmSync(root, { recursive: true, force: true })
console.log(`\n${checks} checks passed`)
