/**
 * Agent workspace tests: classification, dry-run default, move-not-delete, and the
 * tracked/ignored split between Tools/ and Saved/AgentScratch/.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  auditProject,
  classifyEntry,
  ensureWorkspace,
  executeCleanup,
  planCleanup,
  planIgnoreHardening,
  applyIgnoreHardening,
  workspacePaths,
} from '../src/lib/workspace.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const root = mkdtempSync(join(tmpdir(), 'ue-ws-test-'))
const project = join(root, 'Proj')
mkdirSync(join(project, 'Content', 'Maps'), { recursive: true })
mkdirSync(join(project, 'Source'), { recursive: true })
mkdirSync(join(project, 'tmp'), { recursive: true })
mkdirSync(join(project, 'Downloads'), { recursive: true })
writeFileSync(join(project, 'Proj.uproject'), '{}', 'utf8')
writeFileSync(join(project, 'tmp', 'scratch.py'), 'print(1)', 'utf8')
writeFileSync(join(project, 'tmp', 'dump.json'), '{}', 'utf8')
writeFileSync(join(project, '_build.log'), 'noise', 'utf8')
writeFileSync(join(project, 'figma.txt'), 'x', 'utf8')
writeFileSync(join(project, 'Content', 'Maps', 'L_Test.umap'), 'x', 'utf8')
writeFileSync(join(project, 'Content', 'Maps', 'stray.png'), 'x', 'utf8')
writeFileSync(join(project, '.gitignore'), 'Saved/*\nIntermediate/*\n', 'utf8')

// 1) classification: standard dirs are never touched
{
  assert.equal(classifyEntry(project, 'Content', true, false).kind, 'project-standard')
  assert.equal(classifyEntry(project, 'Source', true, false).kind, 'project-standard')
  assert.equal(classifyEntry(project, 'Content', true, false).safeToMove, false)
  ok('standard project directories are protected')
}

// 2) scratch-like names are movable
{
  const tmp = classifyEntry(project, 'tmp', true, false)
  assert.equal(tmp.kind, 'agent-scratch')
  assert.equal(tmp.safeToMove, true)
  const log = classifyEntry(project, '_build.log', false, false)
  assert.equal(log.kind, 'agent-scratch')
  ok('scratch directories and loose logs are identified as movable')
}

// 3) user media is reported but not movable
{
  const downloads = classifyEntry(project, 'Downloads', true, false)
  assert.equal(downloads.kind, 'user-data')
  assert.equal(downloads.safeToMove, false)
  ok('user data is reported but never moved')
}

// 4) unknown names are never moved
{
  const unknown = classifyEntry(project, 'SomeWeirdFolder', true, false)
  assert.equal(unknown.kind, 'unknown')
  assert.equal(unknown.safeToMove, false)
  ok('unrecognised entries are left alone')
}

// 5) workspace has distinct git semantics
{
  const made = ensureWorkspace(project)
  assert.ok(made.scratch.includes('Saved'))
  assert.ok(made.scratch.endsWith('AgentScratch'))
  assert.ok(!made.tools.includes('Saved'), 'Tools must live outside Saved so git tracks it')
  assert.ok(existsSync(join(made.tools, 'README.md')), 'tracked area gets an explanatory README')
  ok('scratch is under Saved (ignored), tools is outside it (tracked)')
}

// 6) audit finds scratch, pollution and ignore gaps
{
  const audit = await auditProject({
    projectDir: project,
    isIgnored: async (names) => {
      const set = new Set()
      for (const n of names) if (n === 'Content' || n === 'Source' || n === 'Saved' || n === 'Intermediate') set.add(n)
      return set
    },
  })
  assert.ok(audit.totals.entries >= 6)
  assert.ok(audit.entries.some((e) => e.name === 'tmp' && e.kind === 'agent-scratch'))
  assert.ok(audit.contentPollution.some((p) => p.path.endsWith('stray.png')), 'non-asset under Content is reported')
  assert.ok(!audit.contentPollution.some((p) => p.path.endsWith('L_Test.umap')), 'real assets are not reported')
  assert.ok(audit.totals.trackedRisky > 0, 'un-ignored scratch counts as risky')
  ok(`audit: ${audit.entries.length} entries, ${audit.contentPollution.length} polluted file(s)`)
}

// 7) cleanup plan moves only safe entries
{
  const audit = await auditProject({ projectDir: project, isIgnored: async () => new Set() })
  const plan = planCleanup({ projectDir: project, entries: audit.entries })
  const names = plan.moves.map((m) => m.name)
  assert.ok(names.includes('tmp'), 'scratch dir is planned for moving')
  assert.ok(names.includes('_build.log'), 'loose log is planned for moving')
  assert.ok(!names.includes('Content'), 'standard dir is not moved')
  assert.ok(!names.includes('Downloads'), 'user data is not moved')
  assert.ok(plan.skipped.some((s) => s.name === 'Downloads'))
  ok(`plan: ${plan.moves.length} move(s), ${plan.skipped.length} skipped`)
}

// 8) execute moves into quarantine and deletes nothing
{
  const audit = await auditProject({ projectDir: project, isIgnored: async () => new Set() })
  const plan = planCleanup({ projectDir: project, entries: audit.entries })
  const paths = workspacePaths(project)
  const result = executeCleanup(plan, paths.quarantine)

  assert.ok(result.moved.length > 0, 'something moved')
  assert.equal(existsSync(join(project, 'tmp')), false, 'source removed from the project')
  assert.ok(existsSync(join(paths.quarantine, 'tmp', 'scratch.py')), 'content preserved in quarantine')
  ok(`moved ${result.moved.length} entr(y/ies) to quarantine, nothing deleted`)
}

// 9) harden adds missing rules and keeps a backup
{
  const before = planIgnoreHardening(project)
  assert.ok(before.missing.length > 0, 'tmp/ and log rules are missing')

  const applied = applyIgnoreHardening(project, before.missing)
  assert.ok(applied.written.length > 0)
  assert.ok(existsSync(applied.backup), 'a .bak backup is kept')

  const text = readFileSync(join(project, '.gitignore'), 'utf8')
  assert.ok(text.includes('!Tools/'), 'Tools is explicitly un-ignored')
  assert.ok(text.includes('tmp/'))

  const after = planIgnoreHardening(project)
  assert.equal(after.missing.length, 0, 'no rules remain missing')
  ok('harden appends rules, keeps a backup, and un-ignores Tools')
}

rmSync(root, { recursive: true, force: true })
console.log(`\n${checks} checks passed`)
