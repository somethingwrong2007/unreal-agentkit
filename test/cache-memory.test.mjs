/**
 * Cache and project-memory tests.
 *
 * The cache must never serve a stale entry, and memory must round-trip through
 * Markdown without accumulating formatting on every write.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readCache, writeCache, fingerprintFiles, clearCache, cacheStats } from '../src/lib/cache.js'
import { appendMemory, readMemory, memoryPath, formatMemoryForModel, MEMORY_KINDS } from '../src/lib/memory.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const root = mkdtempSync(join(tmpdir(), 'ue-cache-test-'))
const project = join(root, 'Proj')
mkdirSync(join(project, 'Source'), { recursive: true })
writeFileSync(join(project, 'Source', 'A.h'), 'UCLASS() class UA {};', 'utf8')
const fileA = join(project, 'Source', 'A.h')

// 1) a fingerprint changes when a file's metadata changes
{
  const first = fingerprintFiles([fileA])
  assert.equal(typeof first, 'string')
  // Same inputs give the same fingerprint.
  assert.equal(fingerprintFiles([fileA]), first, 'fingerprint is stable for unchanged inputs')
  ok('fingerprint is stable for unchanged inputs')

  writeFileSync(fileA, 'UCLASS() class UA { int X; };', 'utf8')
  const second = fingerprintFiles([fileA])
  assert.notEqual(second, first, 'editing a file must change the fingerprint')
  ok('editing a file invalidates the fingerprint')
}

// 2) a matching fingerprint hits, a changed one misses
{
  const fp = fingerprintFiles([fileA])
  writeCache({ projectDir: project, name: 'demo', fingerprint: fp, data: { value: 42 } })

  const hit = readCache({ projectDir: project, name: 'demo', fingerprint: fp })
  assert.equal(hit.hit, true)
  assert.equal(hit.data.value, 42)
  ok('cache hit returns the stored data')

  const miss = readCache({ projectDir: project, name: 'demo', fingerprint: 'different' })
  assert.equal(miss.hit, false, 'a changed fingerprint must not serve stale data')
  assert.equal(miss.data, null)
  ok('stale fingerprint is a miss, never stale data')
}

// 3) an absent cache is a miss, not an error
{
  const miss = readCache({ projectDir: project, name: 'never-written', fingerprint: 'x' })
  assert.equal(miss.hit, false)
  ok('missing cache entry is a clean miss')
}

// 4) stats and clear
{
  const stats = cacheStats(project)
  assert.ok(stats.some((entry) => entry.name === 'demo'))
  const removed = clearCache(project)
  assert.ok(removed >= 1)
  assert.equal(cacheStats(project).length, 0)
  ok(`cache stats and clear work (${removed} removed)`)
}

// 5) memory round-trips and is idempotent
{
  const first = appendMemory({
    projectDir: project,
    additions: [
      { kind: 'build', text: 'Editor target is ProjEditor', why: 'ue_compile defaults to it' },
      { kind: 'pitfall', text: 'Two headers share a name' },
    ],
  })
  assert.equal(first.written, 2)
  assert.ok(existsSync(memoryPath(project)))

  const read1 = readMemory(project)
  assert.equal(read1.entries.length, 2)
  // Rendering groups by kind, so order in the file is by kind, not by insertion.
  const buildEntry = read1.entries.find((entry) => entry.text === 'Editor target is ProjEditor')
  assert.ok(buildEntry !== undefined, 'the build fact is present')
  assert.equal(buildEntry.why, 'ue_compile defaults to it')
  assert.equal(buildEntry.kind, 'build')
  ok('memory entries round-trip with their rationale')

  // Rewriting without changes must not alter the file.
  const before = readFileSync(memoryPath(project), 'utf8')
  appendMemory({ projectDir: project, additions: [] })
  const after = readFileSync(memoryPath(project), 'utf8')
  assert.equal(after, before, 'rendering is idempotent when nothing is added')
  ok('re-rendering is idempotent')
}

// 6) duplicate facts are not recorded twice
{
  const result = appendMemory({
    projectDir: project,
    additions: [{ kind: 'build', text: 'Editor target is ProjEditor' }],
  })
  assert.equal(result.written, 0, 'the same fact is not stored twice')
  ok('duplicate facts are rejected')
}

// 7) a hand-edited file still loads
{
  const path = memoryPath(project)
  writeFileSync(path, [
    '# Agent memory',
    '',
    '## convention',
    '',
    '- [M1] hand written note',
    '- a note without an id',
    '',
  ].join('\n'), 'utf8')
  const read = readMemory(project)
  assert.ok(read.entries.length >= 2, 'entries without ids still load')
  assert.ok(read.entries.some((entry) => entry.text === 'hand written note'))
  ok('a hand-edited memory file still parses')
}

// 8) prompt formatting is compact and grouped
{
  const formatted = formatMemoryForModel(readMemory(project).entries)
  assert.ok(formatted.includes('convention:'))
  assert.ok(!formatted.includes('# Agent memory'), 'prompt text omits the document header')
  ok('prompt formatting is compact')
}

// 9) the cap keeps the newest entries
{
  const additions = Array.from({ length: 420 }, (_, i) => ({ kind: 'convention', text: `fact number ${i}` }))
  const result = appendMemory({ projectDir: project, additions })
  assert.ok(result.dropped > 0, 'the entry cap drops the oldest')
  const read = readMemory(project)
  assert.ok(read.entries.length <= 400)
  ok(`entry cap enforced (${result.dropped} oldest dropped)`)
}

rmSync(root, { recursive: true, force: true })
console.log(`\n${checks} checks passed`)
