/**
 * Multi-agent attribution: claims, error grouping by owner, the cross-write guard, and the
 * pre-build change signal.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  claimPaths, releaseClaims, releaseAutoClaims, readClaims, ownerOf, inWriteSet, claimCovers, normalizeClaimPath,
} from '../src/lib/claims.js'
import {
  attributeErrors, recordBuild, detectExternalChanges, blocksWrite, snapshotFiles,
} from '../src/lib/build-attribution.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const root = mkdtempSync(join(tmpdir(), 'ue-claim-test-'))
const project = join(root, 'Proj')
mkdirSync(join(project, 'Source', 'Game', 'Combat'), { recursive: true })
mkdirSync(join(project, 'Source', 'Game', 'UI'), { recursive: true })
writeFileSync(join(project, 'Source', 'Game', 'Combat', 'Weapon.cpp'), 'int A;', 'utf8')
writeFileSync(join(project, 'Source', 'Game', 'UI', 'Hud.cpp'), 'int B;', 'utf8')

// 1) path normalisation and coverage
{
  assert.equal(normalizeClaimPath('.\\Source\\Game\\'), 'Source/Game')
  assert.equal(claimCovers('Source/Game/Combat/', 'Source/Game/Combat/Weapon.cpp'), true)
  assert.equal(claimCovers('Source/Game/Combat', 'Source/Game/UI/Hud.cpp'), false)
  ok('claim coverage matches directory prefixes, not just exact files')
}

// 2) the most specific claim wins
{
  releaseClaims({ projectDir: project, session: 'A' })
  releaseClaims({ projectDir: project, session: 'B' })
  claimPaths({ projectDir: project, session: 'A', paths: ['Source/'] })
  claimPaths({ projectDir: project, session: 'B', paths: ['Source/Game/Combat/'] })
  const table = readClaims(project)
  assert.equal(ownerOf(table, 'Source/Game/Combat/Weapon.cpp')?.session, 'B')
  assert.equal(ownerOf(table, 'Source/Game/UI/Hud.cpp')?.session, 'A')
  ok('the most specific claim owns a file')
}

// 3) write-set membership
{
  const table = readClaims(project)
  assert.equal(inWriteSet(table, 'B', 'Source/Game/Combat/Weapon.cpp'), true)
  assert.equal(inWriteSet(table, 'A', 'Source/Game/Combat/Weapon.cpp'), false, 'a narrower claim excludes the wider one')
  ok('write-set membership respects the specific owner')
}

// 4) errors are grouped by owner, with instructions
{
  const table = readClaims(project)
  const attribution = attributeErrors({
    errors: [
      { file: join(project, 'Source/Game/Combat/Weapon.cpp'), line: 3, message: 'error in B territory' },
      { file: join(project, 'Source/Game/UI/Hud.cpp'), line: 9, message: 'error in A territory' },
      { file: 'Engine/Generated.cpp', line: 1, message: 'no owner' },
    ],
    claims: table,
    session: 'A',
    toProjectPath: (file) => file.replace(project + '\\', '').replace(project + '/', '').replace(/\\/g, '/'),
  })

  assert.equal(attribution.mine.length, 1, 'the error under A own claim is mine')
  assert.equal(attribution.others.length, 1, 'the error under B claim is theirs')
  assert.equal(attribution.others[0].owner, 'B')
  assert.ok(attribution.instructions.some((text) => /Do not edit/.test(text)))
  ok(`attribution: ${attribution.mine.length} mine, ${attribution.others.length} theirs, ${attribution.unowned.length} unowned`)
}

// 5) the guard stays quiet until a build actually blames the file
{
  const table = readClaims(project)
  const before = blocksWrite({ projectDir: project, claims: table, session: 'A', path: 'Source/Game/Combat/Weapon.cpp' })
  assert.equal(before.blocked, false, 'a claim alone is not a lock')

  recordBuild({
    projectDir: project,
    session: 'B',
    snapshots: {},
    errorFiles: ['Source/Game/Combat/Weapon.cpp'],
  })
  const after = blocksWrite({ projectDir: project, claims: table, session: 'A', path: 'Source/Game/Combat/Weapon.cpp' })
  assert.equal(after.blocked, true)
  assert.equal(after.owner, 'B')
  ok('a claim only blocks writes once that session change is failing the build')
}

// 6) the owner is never blocked from its own file
{
  const table = readClaims(project)
  const own = blocksWrite({ projectDir: project, claims: table, session: 'B', path: 'Source/Game/Combat/Weapon.cpp' })
  assert.equal(own.blocked, false)
  ok('the claim holder can always edit its own files')
}

// 7) taking over a claim is explicit and visible
{
  const result = claimPaths({ projectDir: project, session: 'A', paths: ['Source/Game/Combat/'] })
  assert.ok(result.takenOver.some((entry) => entry.from === 'B'), 'the takeover names the previous owner')
  const table = readClaims(project)
  assert.equal(ownerOf(table, 'Source/Game/Combat/Weapon.cpp')?.session, 'A')
  assert.equal(blocksWrite({ projectDir: project, claims: table, session: 'A', path: 'Source/Game/Combat/Weapon.cpp' }).blocked, false)
  ok('claiming a file takes it over and clears the block')
}

// 8) the pre-build change signal reports files outside the write set
{
  // Clean slate: A owns Combat, B owns UI, so a change to UI is genuinely external to A.
  releaseClaims({ projectDir: project, session: 'A' })
  releaseClaims({ projectDir: project, session: 'B' })
  claimPaths({ projectDir: project, session: 'A', paths: ['Source/Game/Combat/'] })
  claimPaths({ projectDir: project, session: 'B', paths: ['Source/Game/UI/'] })

  const files = ['Source/Game/Combat/Weapon.cpp', 'Source/Game/UI/Hud.cpp']
  const before = snapshotFiles(project, files)
  recordBuild({ projectDir: project, session: 'A', snapshots: before, errorFiles: [] })

  writeFileSync(join(project, 'Source/Game/UI/Hud.cpp'), 'int B; int changed;', 'utf8')
  const table = readClaims(project)
  const changes = detectExternalChanges({
    projectDir: project,
    session: 'A',
    claims: table,
    current: snapshotFiles(project, files),
  })

  const hud = changes.find((entry) => entry.path === 'Source/Game/UI/Hud.cpp')
  assert.ok(hud !== undefined, 'a file changed outside the write set is reported')
  assert.equal(hud.owner, 'B', 'the change names the session that owns the file')
  ok(`change signal: ${hud.path} — session ${hud.owner}`)
}

// 9) releasing drops claims without touching others
{
  releaseClaims({ projectDir: project, session: 'A' })
  const table = readClaims(project)
  assert.equal(table.claims.some((claim) => claim.session === 'A'), false)
  ok('release removes only this session claims')
}

// 10) an implicit claim is released once a build proves the file healthy; a stated one is not
{
  releaseClaims({ projectDir: project, session: 'A' })
  releaseClaims({ projectDir: project, session: 'B' })
  claimPaths({
    projectDir: project, session: 'A',
    paths: ['Source/Game/Combat/Weapon.cpp'], note: 'auto: written by ue_edit',
  })
  claimPaths({
    projectDir: project, session: 'A',
    paths: ['Source/Game/UI/Hud.cpp'], note: 'I am mid-refactor here',
  })

  const result = releaseAutoClaims({ projectDir: project, session: 'A' })
  assert.deepEqual(result.released, ['Source/Game/Combat/Weapon.cpp'])

  const table = readClaims(project)
  assert.equal(ownerOf(table, 'Source/Game/Combat/Weapon.cpp'), undefined, 'the implicit claim is gone')
  assert.equal(ownerOf(table, 'Source/Game/UI/Hud.cpp')?.session, 'A', 'a stated claim survives a build')
  ok('only implicit claims are released, and only the session own')
}

rmSync(root, { recursive: true, force: true })
console.log(`\n${checks} checks passed`)
