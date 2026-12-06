/**
 * Layered memory: hot/cold split, legacy migration, and staleness by source file.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  hotPath, modulePath, legacyPath, readMemoryFile, appendMemoryFile,
  readHot, withStaleness, listMemoryModules, routingHint, formatEntries,
} from '../src/lib/memory-layers.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const root = mkdtempSync(join(tmpdir(), 'ue-memlayers-test-'))
const project = join(root, 'Proj')
mkdirSync(join(project, 'Source', 'Game'), { recursive: true })
mkdirSync(join(project, 'Tools'), { recursive: true })
const sourceFile = join(project, 'Source', 'Game', 'A.cpp')
writeFileSync(sourceFile, 'int A;', 'utf8')

// 1) entries round-trip with their rationale
{
  const result = appendMemoryFile({
    file: hotPath(project),
    projectDir: project,
    title: 'Agent hot memory',
    additions: [
      { kind: 'convention', text: 'No editor dependencies', why: 'packaged builds strip them' },
      { kind: 'build', text: 'Editor target is ProjEditor' },
    ],
  })
  assert.equal(result.written, 2)
  assert.ok(existsSync(hotPath(project)))

  const read = readMemoryFile(hotPath(project))
  assert.equal(read.entries.length, 2)
  const convention = read.entries.find((entry) => entry.text === 'No editor dependencies')
  assert.equal(convention.why, 'packaged builds strip them')
  ok('hot entries round-trip with rationale')
}

// 2) ids stay unique across rewrites
{
  const before = readMemoryFile(hotPath(project)).entries.map((entry) => entry.id)
  appendMemoryFile({ file: hotPath(project), projectDir: project, additions: [{ kind: 'pitfall', text: 'A new pitfall' }] })
  const after = readMemoryFile(hotPath(project)).entries.map((entry) => entry.id)
  assert.equal(new Set(after).size, after.length, 'ids are unique')
  assert.ok(after.length === before.length + 1)
  ok('ids remain unique after an append')
}

// 3) duplicates are refused
{
  const result = appendMemoryFile({ file: hotPath(project), projectDir: project, additions: [{ kind: 'pitfall', text: 'A new pitfall' }] })
  assert.equal(result.written, 0)
  ok('a duplicate fact is not recorded twice')
}

// 4) cold memory is a separate file
{
  appendMemoryFile({
    file: modulePath(project, 'Game'),
    projectDir: project,
    title: 'Game module memory',
    additions: [{ kind: 'pitfall', text: 'Two headers share a name here' }],
  })
  assert.ok(existsSync(modulePath(project, 'Game')))
  assert.equal(readMemoryFile(modulePath(project, 'Game')).entries.length, 1)
  assert.equal(readMemoryFile(hotPath(project)).entries.some((entry) => entry.text.includes('share a name')), false)
  ok('cold memory lives in its own file')
}

// 5) modules are listed and the routing hint names them
{
  const modules = listMemoryModules(project)
  assert.deepEqual(modules, ['Game'])
  assert.match(routingHint(project), /Game/)
  ok('modules are listed and routed')
}

// 6) a source stamp is recorded
{
  appendMemoryFile({
    file: modulePath(project, 'Game'),
    projectDir: project,
    additions: [{ kind: 'decision', text: 'A.cpp owns the damage maths', sourceFile: 'Source/Game/A.cpp' }],
  })
  const entry = readMemoryFile(modulePath(project, 'Game')).entries
    .find((candidate) => candidate.text.includes('damage maths'))
  assert.equal(entry.sourceFile, 'Source/Game/A.cpp')
  assert.ok(typeof entry.sourceMtime === 'number' && entry.sourceSize === Buffer.byteLength('int A;'))
  ok('an entry records the file and metadata it came from')
}

// 7) changing the source marks the entry stale
{
  const entries = readMemoryFile(modulePath(project, 'Game')).entries
  assert.equal(withStaleness(project, entries).some((entry) => entry.stale === true), false, 'fresh now')

  writeFileSync(sourceFile, 'int A; int B;', 'utf8')
  const stale = withStaleness(project, readMemoryFile(modulePath(project, 'Game')).entries)
  const stamped = stale.find((entry) => entry.sourceFile !== undefined)
  assert.equal(stamped.stale, true, 'a changed source marks the entry stale')
  ok('a changed source marks the entry possibly stale')
}

// 8) a deleted source also marks it stale
{
  rmSync(sourceFile)
  const stale = withStaleness(project, readMemoryFile(modulePath(project, 'Game')).entries)
  assert.equal(stale.find((entry) => entry.sourceFile !== undefined).stale, true)
  ok('a missing source marks the entry stale')
  writeFileSync(sourceFile, 'int A;', 'utf8')
}

// 9) the legacy single file is migrated, not lost
{
  const other = join(root, 'Legacy')
  mkdirSync(join(other, 'Tools'), { recursive: true })
  writeFileSync(legacyPath(other), [
    '# Agent memory',
    '',
    '## convention',
    '',
    '- [M1] Recorded before the split',
    '',
  ].join('\n'), 'utf8')

  const hot = readHot(other)
  assert.equal(hot.exists, true)
  assert.equal(hot.migratedFrom, legacyPath(other))
  assert.ok(hot.entries.some((entry) => entry.text.includes('Recorded before the split')))
  assert.ok(existsSync(hotPath(other)), 'the hot file was written')
  ok('the legacy file is migrated into the hot layer')
}

// 10) prompt formatting carries the stale marker
{
  const formatted = formatEntries([
    { id: 'M1', kind: 'convention', text: 'x', stale: true, added: '' },
  ])
  assert.match(formatted, /possibly stale/)
  ok('the prompt text shows which entries are stale')
}

// 11) an empty memory formats to nothing
{
  const other = join(root, 'Empty')
  mkdirSync(other, { recursive: true })
  assert.equal(readHot(other).exists, false)
  assert.equal(formatEntries([]), '')
  ok('an empty project produces no prompt text')
}

// 12) the file stays plain, reviewable Markdown
{
  const text = readFileSync(hotPath(project), 'utf8')
  assert.match(text, /^# Agent/m)
  assert.match(text, /## convention/)
  assert.match(text, /- \[M\d+\]/)
  ok('the file is readable Markdown with stable entry ids')
}

rmSync(root, { recursive: true, force: true })
console.log(`\n${checks} checks passed`)
