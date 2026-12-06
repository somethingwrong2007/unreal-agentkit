/**
 * Automation test report parsing.
 *
 * Compiling proves a translation *can* build; it says nothing about whether it
 * behaves like the Blueprint it replaced. The only way to answer that is to run the
 * behaviour, which Unreal's automation framework can do headlessly and export.
 *
 * The report is written by `FJsonObjectConverter::UStructToJsonObjectString`, so field
 * names follow the UPROPERTY names with a lowercased first letter — but the converter's
 * casing is not a documented contract, so this parser accepts both spellings and both
 * enum encodings (name or ordinal). A report that cannot be parsed falls back to the
 * log lines the controller prints per test, because a missing file must not look like a
 * passing run.
 *
 * @module unreal-agentkit/lib/automation-report
 */

// @ts-check

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * `EAutomationState` ordinals (`Runtime/AutomationTest/Public/AutomationState.h`).
 */
const STATE_BY_ORDINAL = ['NotRun', 'InProcess', 'Fail', 'Success', 'Skipped']

/**
 * @typedef {object} TestOutcome
 * @property {string} name
 * @property {string} [path]
 * @property {'Success'|'Fail'|'NotRun'|'InProcess'|'Skipped'|'Unknown'} state
 * @property {number} [duration]
 * @property {number} errors
 * @property {number} warnings
 * @property {string[]} messages
 */

/**
 * @typedef {object} AutomationReport
 * @property {boolean} parsed Whether structured results were recovered.
 * @property {string} source 'report' | 'log'
 * @property {string} [reportPath]
 * @property {number} succeeded
 * @property {number} failed
 * @property {number} notRun
 * @property {number} skipped
 * @property {number} succeededWithWarnings
 * @property {number} totalDuration
 * @property {TestOutcome[]} tests
 */

/**
 * Parse a report directory produced by `-ReportExportPath`.
 *
 * @param {string} reportDir
 * @param {string} [logText] Used when the report is absent or unreadable.
 * @returns {AutomationReport}
 */
export function readAutomationReport(reportDir, logText) {
  const indexPath = join(reportDir, 'index.json')
  if (existsSync(indexPath)) {
    try {
      // Unreal writes the report with ForceUTF8, which emits a UTF-8 BOM. JSON.parse
      // rejects a leading BOM, and the failure would silently degrade to log parsing —
      // losing every assertion message. Strip it before parsing.
      const parsed = JSON.parse(stripBom(readFileSync(indexPath, 'utf8')))
      const report = fromIndexJson(parsed, indexPath)
      // An index with zero tests is not a pass: it means the filter matched nothing,
      // which is exactly the silent failure a verifier must not hide.
      if (report.tests.length > 0) return report
    } catch {
      // Fall through to the log.
    }
  }

  // Older runs and some configurations leave per-test files without an index.
  const perTest = readPerTestFiles(reportDir)
  if (perTest.length > 0) {
    return summarize(perTest, 'report', indexPath, '')
  }

  if (logText !== undefined && logText.length > 0) {
    const fromLog = parseTestLog(logText)
    if (fromLog.length > 0) return summarize(fromLog, 'log', undefined, '')
  }

  return emptyReport()
}

/**
 * @param {any} parsed
 * @param {string} path
 * @returns {AutomationReport}
 */
function fromIndexJson(parsed, path) {
  const rawTests = pick(parsed, 'tests') ?? []
  /** @type {TestOutcome[]} */
  const tests = []
  for (const raw of Array.isArray(rawTests) ? rawTests : []) {
    const name = String(pick(raw, 'testDisplayName') ?? pick(raw, 'fullTestPath') ?? '').trim()
    if (name.length === 0) continue
    const state = normalizeState(pick(raw, 'state'))
    const messages = []
    for (const entry of asArray(pick(raw, 'entries') ?? pick(raw, 'Entries'))) {
      const event = pick(entry, 'event') ?? entry
      const message = String(pick(event, 'message') ?? '').trim()
      const type = normalizeEventType(pick(event, 'type'))
      if (message.length === 0) continue
      if (type === 'error') messages.push(`error: ${message}`)
      else if (type === 'warning') messages.push(`warning: ${message}`)
    }
    tests.push({
      name,
      ...(pick(raw, 'fullTestPath') === undefined ? {} : { path: String(pick(raw, 'fullTestPath')) }),
      state,
      ...(typeof pick(raw, 'duration') === 'number' ? { duration: Number(pick(raw, 'duration')) } : {}),
      errors: toNumber(pick(raw, 'errors')) ?? messages.filter((line) => line.startsWith('error:')).length,
      warnings: toNumber(pick(raw, 'warnings')) ?? messages.filter((line) => line.startsWith('warning:')).length,
      messages,
    })
  }

  return summarize(tests, 'report', path, '')
}

/**
 * Unreal writes `<TestName>.json` per test in some configurations.
 * @param {string} reportDir
 * @returns {TestOutcome[]}
 */
function readPerTestFiles(reportDir) {
  if (!existsSync(reportDir)) return []
  /** @type {TestOutcome[]} */
  const out = []
  let entries
  try {
    entries = readdirSync(reportDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name === 'index.json') continue
    try {
      const raw = JSON.parse(stripBom(readFileSync(join(reportDir, entry.name), 'utf8')))
      const name = String(pick(raw, 'testDisplayName') ?? entry.name.replace(/\.json$/, ''))
      out.push({
        name,
        state: normalizeState(pick(raw, 'state')),
        errors: toNumber(pick(raw, 'errors')) ?? 0,
        warnings: toNumber(pick(raw, 'warnings')) ?? 0,
        messages: [],
      })
    } catch {
      // A file that is not a report is ignored.
    }
  }
  return out
}

/**
 * Recover per-test outcomes from the automation controller's log lines.
 *
 * This is the fallback that keeps a verifier honest when the JSON export did not
 * happen: without it, "no report" would be indistinguishable from "nothing failed".
 *
 * @param {string} text
 * @returns {TestOutcome[]}
 */
export function parseTestLog(text) {
  /** @type {TestOutcome[]} */
  const out = []
  const normalized = text.replace(/\r\n/g, '\n')

  // `Test Completed. Result={ Success } Name={ Automation.X } Path={ Automation.X }`
  const completed = /Test Completed\.\s*Result=\{\s*(\w+)\s*\}\s*Name=\{\s*([^}]+?)\s*\}(?:\s*Path=\{\s*([^}]+?)\s*\})?/g
  for (let match = completed.exec(normalized); match !== null; match = completed.exec(normalized)) {
    out.push({
      name: match[2].trim(),
      ...(match[3] === undefined ? {} : { path: match[3].trim() }),
      state: normalizeState(match[1]),
      errors: 0,
      warnings: 0,
      messages: [],
    })
  }

  // `Automation Test Failed - X` style lines carry the assertion text.
  if (out.length === 0) {
    const started = /LogAutomationController:.*(?:Running|Started).*?\[\s*([^\]]+)\s*\]/g
    for (let match = started.exec(normalized); match !== null; match = started.exec(normalized)) {
      out.push({ name: match[1].trim(), state: 'Unknown', errors: 0, warnings: 0, messages: [] })
    }
  }

  return out
}

/**
 * @param {TestOutcome[]} tests
 * @param {'report'|'log'} source
 * @param {string|undefined} reportPath
 * @param {string} _unused
 * @returns {AutomationReport}
 */
function summarize(tests, source, reportPath, _unused) {
  const count = (/** @type {TestOutcome['state'][]} */ state) =>
    tests.filter((test) => test.state === state).length

  return {
    parsed: true,
    source,
    ...(reportPath === undefined ? {} : { reportPath }),
    succeeded: count('Success'),
    failed: count('Fail'),
    notRun: count('NotRun') + count('Unknown'),
    skipped: count('Skipped'),
    succeededWithWarnings: tests.filter((test) => test.state === 'Success' && test.warnings > 0).length,
    totalDuration: tests.reduce((sum, test) => sum + (test.duration ?? 0), 0),
    tests,
  }
}

/**
 * @returns {AutomationReport}
 */
function emptyReport() {
  return {
    parsed: false,
    source: 'report',
    succeeded: 0,
    failed: 0,
    notRun: 0,
    skipped: 0,
    succeededWithWarnings: 0,
    totalDuration: 0,
    tests: [],
  }
}

/**
 * Remove a leading UTF-8 BOM, which `FFileHelper::SaveStringToFile(ForceUTF8)` writes.
 * @param {string} text
 * @returns {string}
 */
export function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * Accept a state as a name or an ordinal.
 * @param {unknown} value
 * @returns {TestOutcome['state']}
 */
export function normalizeState(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < STATE_BY_ORDINAL.length) {
    return /** @type {TestOutcome['state']} */ (STATE_BY_ORDINAL[value])
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    const byName = STATE_BY_ORDINAL.find((name) => name.toLowerCase() === trimmed.toLowerCase())
    if (byName !== undefined) return /** @type {TestOutcome['state']} */ (byName)
    const asNumber = Number(trimmed)
    if (Number.isInteger(asNumber) && asNumber >= 0 && asNumber < STATE_BY_ORDINAL.length) {
      return /** @type {TestOutcome['state']} */ (STATE_BY_ORDINAL[asNumber])
    }
  }
  return 'Unknown'
}

/**
 * @param {unknown} value
 * @returns {'error'|'warning'|'info'}
 */
function normalizeEventType(value) {
  if (typeof value === 'number') return value === 2 ? 'error' : value === 1 ? 'warning' : 'info'
  const text = String(value ?? '').toLowerCase()
  if (text.includes('error')) return 'error'
  if (text.includes('warning')) return 'warning'
  return 'info'
}

/**
 * Read a field under either casing the JSON converter may produce.
 * @param {any} object
 * @param {string} name
 * @returns {any}
 */
function pick(object, name) {
  if (object === null || typeof object !== 'object') return undefined
  if (name in object) return object[name]
  const capitalized = name.charAt(0).toUpperCase() + name.slice(1)
  if (capitalized in object) return object[capitalized]
  const lower = name.toLowerCase()
  for (const key of Object.keys(object)) {
    if (key.toLowerCase() === lower) return object[key]
  }
  return undefined
}

/**
 * @param {any} value
 * @returns {any[]}
 */
function asArray(value) {
  return Array.isArray(value) ? value : []
}

/**
 * @param {unknown} value
 * @returns {number|undefined}
 */
function toNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}