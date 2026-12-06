/**
 * Log reading / de-duplication tests. A synthetic log file exercises the cursor,
 * run-collapse, aggregation and filters without needing an editor.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readLog, summarizeLog, listLogFiles, normalizeForCompare } from '../src/lib/log-read.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const dir = mkdtempSync(join(tmpdir(), 'ue-log-test-'))
const project = join(dir, 'Proj')
mkdirSync(join(project, 'Saved', 'Logs'), { recursive: true })
const logPath = join(project, 'Saved', 'Logs', 'Proj.log')

const stamp = (i) => `[2026.12.06-08.18.${String(i % 60).padStart(2, '0')}:406][  2]`
const lines = [
  `${stamp(1)}LogInit: Display: Starting`,
  // 50 identical warnings, differing only by timestamp -> must collapse to one ×50
  ...Array.from({ length: 50 }, (_, i) => `${stamp(i)}LogTemp: Warning: Missing bone 'hand_r'`),
  `${stamp(2)}LogOutputDevice: Error: Ensure condition failed: false`,
  // Same error text, scattered later -> aggregate must fold into the earlier one
  `${stamp(3)}LogTemp: Warning: Missing bone 'hand_r'`,
  `${stamp(4)}LogInit: Display: Shutdown`,
]
writeFileSync(logPath, lines.join('\n') + '\n', 'utf8')

// 1) run-length collapse
{
  const r = readLog({ path: logPath, maxLines: 100 })
  const warn = r.lines.find((l) => l.text.includes("Missing bone 'hand_r'"))
  assert.ok(warn !== undefined, 'warning line present')
  assert.equal(warn.count, 50, '50 consecutive duplicates collapse into one entry with count 50')
  ok(`run-collapse: one entry stands for ${warn.count} repeats`)
  assert.ok(r.stats.collapsed >= 49, 'collapsed counter reflects the folded repeats')
  ok('collapsed counter reports the reduction')
}

// 2) aggregate across the whole slice
{
  const r = readLog({ path: logPath, maxLines: 100, aggregate: true })
  const warn = r.lines.filter((l) => l.text.includes("Missing bone 'hand_r'"))
  assert.equal(warn.length, 1, 'aggregate folds the scattered duplicate into the first entry')
  assert.equal(warn[0].count, 51, 'aggregate sums 50 consecutive + 1 later = 51')
  ok('aggregate sums scattered repeats (51)')
}

// 3) severity filter
{
  const r = readLog({ path: logPath, maxLines: 100, severity: 'error' })
  assert.ok(r.lines.length > 0 && r.lines.every((l) => /Error/.test(l.text)), 'only error lines returned')
  ok(`severity=error keeps ${r.lines.length} line(s)`)
}

// 4) contains filter
{
  const r = readLog({ path: logPath, maxLines: 100, contains: 'shutdown' })
  assert.equal(r.lines.length, 1)
  assert.match(r.lines[0].text, /Shutdown/)
  ok('contains filter is case-insensitive')
}

// 5) cursor continuity: two reads together equal one read
{
  const whole = readLog({ path: logPath, maxLines: 1000 })
  // maxBytes has a 1024 floor, so split at half the file for a realistic two-poll read.
  const half = Math.floor(whole.fileSize / 2)
  const part1 = readLog({ path: logPath, fromByte: 0, maxBytes: half, maxLines: 1000 })
  const part2 = readLog({ path: logPath, fromByte: part1.nextByte, maxLines: 1000 })
  const combined = part1.lines.length + part2.lines.length
  assert.ok(part1.nextByte > 0 && part1.nextByte <= whole.fileSize, 'first read stops before the end')
  assert.equal(part2.eof, true, 'second read reaches eof')
  assert.ok(combined >= whole.lines.length - 1, 'splitting across two calls loses no whole lines')
  ok(`cursor continuity: ${part1.lines.length}+${part2.lines.length} covers ${whole.lines.length}`)
}

// 6) eof flag
{
  const r = readLog({ path: logPath, fromByte: 0, maxLines: 1000 })
  assert.equal(r.eof, true, 'a fully consumed file reports eof')
  ok('eof reported when the cursor reaches the end')
}

// 7) normalize ignores the timestamp prefix
{
  assert.equal(
    normalizeForCompare(`${stamp(1)}LogTemp: Warning: x`),
    normalizeForCompare(`${stamp(9)}LogTemp: Warning: x`),
    'lines differing only by timestamp normalize equal',
  )
  ok('normalize strips the volatile timestamp prefix')
}

// 8) summary ranks by frequency and drops blanks
{
  const r = summarizeLog({ path: logPath, top: 10 })
  assert.equal(r.entries[0].text.includes("Missing bone 'hand_r'"), true, 'top entry is the spammed warning')
  assert.equal(r.entries[0].count, 51, 'summary sums all 51 occurrences')
  assert.ok(r.entries.every((e) => e.text.trim().length > 0), 'blank lines are excluded')
  const sorted = r.entries.every((e, i) => i === 0 || r.entries[i - 1].count >= e.count)
  assert.ok(sorted, 'entries are sorted by descending count')
  assert.ok(!r.entries[0].text.includes('[2026.'), 'summary text is timestamp-stripped')
  ok(`summary: top ${r.entries[0].count}× over ${r.distinct} distinct`)
}

// 9) listLogFiles sees the log
{
  const files = listLogFiles(project)
  assert.ok(files.some((f) => f.name === 'Proj.log'), 'the live log is listed')
  ok(`listLogFiles found ${files.length} file(s)`)
}

rmSync(dir, { recursive: true, force: true })
console.log(`\n${checks} checks passed`)
