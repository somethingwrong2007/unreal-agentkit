/**
 * Change-set snapshots: diff, restore, quarantine of added files, and the refusal to
 * pretend a too-large file can be restored.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { takeSnapshot, diffSnapshot, rollbackSnapshot, listSnapshots } from '../src/lib/snapshot.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const root = mkdtempSync(join(tmpdir(), 'ue-snap-test-'))
const project = join(root, 'Proj')
mkdirSync(join(project, 'Source', 'Game'), { recursive: true })
writeFileSync(join(project, 'Source', 'Game', 'A.cpp'), 'int A() { return 1; }', 'utf8')
writeFileSync(join(project, 'Source', 'Game', 'B.cpp'), 'int B() { return 2; }', 'utf8')

// 1) snapshot records the scope only
{
  const snap = takeSnapshot({ projectDir: project, roots: ['Source'], label: 'round-1' })
  assert.equal(snap.files, 2)
  assert.equal(snap.skippedTooLarge.length, 0)
  assert.ok(existsSync(join(snap.dir, 'manifest.json')))
  ok('snapshot records the files under the given roots')
}

// 2) a clean tree shows no changes
{
  const id = listSnapshots(project)[0].id
  const diff = diffSnapshot({ projectDir: project, id })
  assert.equal(diff.modified.length, 0)
  assert.equal(diff.added.length, 0)
  assert.equal(diff.removed.length, 0)
  ok('an untouched tree diffs empty')
}

// 3) edits, additions and deletions are each classified
writeFileSync(join(project, 'Source', 'Game', 'A.cpp'), 'int A() { return 99; }', 'utf8')
writeFileSync(join(project, 'Source', 'Game', 'New.cpp'), 'int N() { return 3; }', 'utf8')
unlinkSync(join(project, 'Source', 'Game', 'B.cpp'))

{
  const id = listSnapshots(project)[0].id
  const diff = diffSnapshot({ projectDir: project, id })
  assert.deepEqual(diff.modified, ['Source/Game/A.cpp'])
  assert.deepEqual(diff.added, ['Source/Game/New.cpp'])
  assert.deepEqual(diff.removed, ['Source/Game/B.cpp'])
  ok('modified, added and removed files are distinguished')
}

// 4) a dry run changes nothing
{
  const id = listSnapshots(project)[0].id
  const before = readFileSync(join(project, 'Source', 'Game', 'A.cpp'), 'utf8')
  const result = rollbackSnapshot({ projectDir: project, id, apply: false })
  assert.equal(result.applied, false)
  assert.equal(readFileSync(join(project, 'Source', 'Game', 'A.cpp'), 'utf8'), before)
  assert.ok(result.restored.length >= 2, 'the plan lists what would be restored')
  ok('a dry-run rollback reports a plan and changes nothing')
}

// 5) applying restores content and quarantines additions
{
  const id = listSnapshots(project)[0].id
  const result = rollbackSnapshot({ projectDir: project, id, apply: true })

  assert.equal(result.applied, true)
  assert.equal(readFileSync(join(project, 'Source', 'Game', 'A.cpp'), 'utf8'), 'int A() { return 1; }',
    'modified file is restored to its snapshotted content')
  assert.equal(readFileSync(join(project, 'Source', 'Game', 'B.cpp'), 'utf8'), 'int B() { return 2; }',
    'deleted file is restored')
  assert.equal(existsSync(join(project, 'Source', 'Game', 'New.cpp')), false,
    'a file added after the snapshot leaves the tree')
  assert.equal(existsSync(join(result.quarantineDir, 'Source__Game__New.cpp')), true,
    'the added file is kept in quarantine, not deleted')
  ok('rollback restores changes and quarantines additions')
}

// 6) an unknown snapshot id is refused, not guessed
{
  assert.equal(diffSnapshot({ projectDir: project, id: 'nope' }), null)
  assert.equal(rollbackSnapshot({ projectDir: project, id: 'nope', apply: true }), null)
  ok('an unknown snapshot id returns null instead of guessing')
}

// 7) a too-large file is recorded but flagged as unrestorable
{
  const big = join(project, 'Source', 'Game', 'Big.bin')
  writeFileSync(big, Buffer.alloc(9 * 1024 * 1024, 1))
  const snap = takeSnapshot({ projectDir: project, roots: ['Source'], label: 'big' })
  assert.ok(snap.skippedTooLarge.some((path) => path.endsWith('Big.bin')),
    'a file past the cap is reported rather than silently skipped')

  writeFileSync(big, Buffer.alloc(9 * 1024 * 1024, 2))
  const id = listSnapshots(project)[0].id
  const diff = diffSnapshot({ projectDir: project, id })
  assert.ok(diff.notRestorable.some((path) => path.endsWith('Big.bin')),
    'the diff says which changes it cannot undo')
  ok('an over-cap file is reported as unrestorable, not silently ignored')
}

rmSync(root, { recursive: true, force: true })
console.log(`\n${checks} checks passed`)
