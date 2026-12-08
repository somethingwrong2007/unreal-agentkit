/**
 * `ue_asset_search` — find .uasset files offline, by name/path or by the classes they contain.
 *
 * Two actions with very different costs:
 *
 * - `find`: walks the Content tree and matches file names/paths. No parsing, milliseconds, works on
 *   all 28,000 assets in the project.
 * - `classes`: parses each candidate with the vendored reader and matches class names. Parsing costs
 *   ~66 ms per file in a batch, so a name filter is the practical way to keep this bounded; a full
 *   project scan would take tens of minutes and is refused by default.
 *
 * Both are offline. No editor, no UBT, no compiled plugin in the project.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineTool } from '../lib/tool-kit.js'
import { inspectUproject } from '../lib/engine.js'
import { parserAvailable, resolvePython, VENDOR_DIR, runPython } from '../lib/uasset-offline.js'

const SCRIPT_PATH = fileURLToPath(new URL('./asset-search.py', import.meta.url))
const SCRIPT = readFileSync(SCRIPT_PATH, 'utf8')

/** Hard ceiling on parsed files per call. */
const MAX_PARSE = 2000

const DESCRIPTION = 'Search a project\'s assets offline: find .uasset/.umap files by name or path, '
  + 'or parse candidates and find those containing a given class. No editor needed. `find` walks the '
  + 'Content tree without parsing (fast); `classes` parses each candidate with the vendored reader, '
  + 'so pair it with a name filter and keep the candidate count bounded.'

/**
 * @param {any} ctx
 * @param {{ runPython?: any }} deps
 */
export function registerAssetSearchTool(ctx, deps) {
  ctx.tools.register(defineTool({
    name: 'ue_asset_search',
    description: DESCRIPTION,
    parameters: {
      uprojectPath: {
        type: 'string',
        required: true,
        description: 'Absolute path to the .uproject file.',
      },
      action: {
        type: 'string',
        required: true,
        enum: ['find', 'classes'],
        description: 'find: match asset file names and paths without parsing. classes: parse candidates '
          + 'and match the class names present in each package.',
      },
      name: {
        type: 'string',
        description: 'Case-insensitive substring to match in the asset file name, e.g. "WBP_" or "DA_Motor".',
      },
      path: {
        type: 'string',
        description: 'Case-insensitive substring to match in the path relative to Content, e.g. "MenuSystem/Menu".',
      },
      classNames: {
        type: 'array',
        items: { type: 'string' },
        description: 'For classes: class names to match, case-insensitively, e.g. ["CanvasPanel", "TextBlock"].',
      },
      extensions: {
        type: 'array',
        items: { type: 'string' },
        description: 'File extensions to search. Defaults to ["uasset", "umap"].',
      },
      limit: {
        type: 'number',
        description: 'Maximum results. Defaults to 50 for find, 200 for classes.',
      },
      maxCandidates: {
        type: 'number',
        description: `For classes: refuse to parse more than this many files (default 200, hard cap ${MAX_PARSE}).`,
      },
      includeObjects: {
        type: 'boolean',
        description: 'For classes: include object names from each matched package.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          project: { type: 'string' },
          results: { type: 'array', items: { type: 'object', additionalProperties: true } },
          resultCount: { type: 'integer' },
          scanned: { type: 'integer' },
          candidates: { type: 'integer' },
          reason: { type: 'string' },
          error: { type: 'string' },
          message: { type: 'string' },
          warnings: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderAssetSearch(value) }],
    },
    async execute(args, ctx) {
      let project
      try {
        project = inspectUproject(args.uprojectPath)
      } catch (error) {
        return {
          success: false, action: args.action ?? 'find', reason: 'bad-uproject',
          error: error instanceof Error ? error.message : String(error), results: [], warnings: [],
        }
      }

      const contentDir = join(project.projectDir, 'Content')
      if (!existsSync(contentDir)) {
        return {
          success: false, action: args.action ?? 'find', reason: 'no-content',
          error: `${contentDir} does not exist.`, results: [], warnings: [],
        }
      }

      /** @type {string[]} */
      let extensions = ['.uasset', '.umap']
      if (Array.isArray(args.extensions) && args.extensions.length > 0) {
        extensions = args.extensions
          .filter((ext) => typeof ext === 'string')
          .map((ext) => (ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`))
      }

      const nameNeedle = typeof args.name === 'string' ? args.name.toLowerCase() : ''
      const pathNeedle = typeof args.path === 'string' ? args.path.toLowerCase().replace(/\\/g, '/') : ''
      // withFileTypes avoids a statSync per entry — on a 28,000-file Content tree that is the whole
      // cost of a find. The path filter is applied during the walk so a non-matching subtree is never
      // entered at all; name matching happens here too, keeping candidates small before any parse.
      /** @type {string[]} */
      const candidates = []
      const walk = (dir, relPrefix) => {
        /** @type {any[]} */
        let entries
        try {
          entries = readdirSync(dir, { withFileTypes: true })
        } catch {
          return
        }
        for (const entry of entries) {
          const name = entry.name
          if (name.startsWith('.')) continue
          const rel = relPrefix.length === 0 ? name : `${relPrefix}/${name}`
          if (entry.isDirectory()) {
            // Only descend if the requested path could still match below here.
            if (pathNeedle.length === 0 || pathMatches(rel, pathNeedle)) walk(join(dir, name), rel)
            continue
          }
          if (!entry.isFile() || !extensions.includes(extOf(name))) continue
          if (nameNeedle.length > 0 && !name.toLowerCase().includes(nameNeedle)) continue
          if (pathNeedle.length > 0 && !pathMatches(rel, pathNeedle)) continue
          candidates.push(join(dir, name))
        }
      }
      walk(contentDir, '')

      if (args.action === 'find') {
        const limit = clamp(args.limit, 50, 2000)
        const results = candidates.slice(0, limit).map((file) => ({
          path: `/Game/${relative(contentDir, file).replace(/\\/g, '/').replace(/\.(uasset|umap)$/i, '')}`,
          file,
          name: basename(file),
          bytes: statSafe(file),
        }))
        return {
          success: true, action: 'find', project: project.absolute,
          results, resultCount: results.length, scanned: candidates.length,
          message: `${results.length} match(es) among ${candidates.length} candidate asset file(s).`,
        }
      }

      // classes: parse the candidates in one batch.
      const wanted = Array.isArray(args.classNames)
        ? args.classNames.filter((entry) => typeof entry === 'string' && entry.length > 0).map((entry) => entry.toLowerCase())
        : []
      if (wanted.length === 0) {
        return {
          success: false, action: 'classes', reason: 'no-class',
          error: 'classes needs classNames: at least one class name to match.',
          project: project.absolute, results: [], warnings: [],
        }
      }

      const hardCap = clamp(args.maxCandidates, 200, MAX_PARSE)
      if (candidates.length === 0) {
        return {
          success: true, action: 'classes', project: project.absolute,
          results: [], resultCount: 0, scanned: 0, candidates: 0,
          message: 'no candidate assets matched the name/path filters.',
        }
      }
      if (candidates.length > hardCap) {
        return {
          success: false, action: 'classes', reason: 'too-many-candidates',
          error: `${candidates.length} candidate(s) exceed the limit of ${hardCap}. `,
          project: project.absolute, results: [], scanned: candidates.length,
          candidates: candidates.length,
          hint: 'Narrow with name or path, or raise maxCandidates (hard cap ' + MAX_PARSE + ').',
        }
      }

      const probe = parserAvailable()
      if (!probe.available) {
        return {
          success: false, action: 'classes', reason: 'parser-unavailable',
          error: probe.message ?? 'the vendored parser is missing',
          project: project.absolute, results: [], warnings: [],
        }
      }

      const python = await resolvePython()
      if (python.path === null) {
        return {
          success: false, action: 'classes', reason: 'no-python',
          error: python.reason, project: project.absolute, results: [], warnings: [],
        }
      }

      const workDir = mkdtempSync(join(tmpdir(), 'ue-asset-search-'))
      const scriptPath = join(workDir, 'asset_search.py')
      const requestPath = join(workDir, 'request.json')
      const resultPath = join(workDir, 'result.json')
      writeFileSync(scriptPath, SCRIPT, 'utf8')
      writeFileSync(requestPath, JSON.stringify({
        files: candidates,
        resultPath,
        includeObjects: args.includeObjects === true,
      }), 'utf8')

      const run = await runPython(python.path, [scriptPath], {
        PYTHONPATH: VENDOR_DIR,
        UE_CODE_PIPELINE_REQUEST: requestPath,
        PYTHONIOENCODING: 'utf-8',
      }, 900000)

      if (!existsSync(resultPath)) {
        return {
          success: false, action: 'classes', reason: 'parser-failed',
          error: `the batch parser wrote no output${run.detail.length > 0 ? `: ${run.detail.slice(0, 300)}` : ''}`,
          project: project.absolute, results: [], warnings: [],
        }
      }

      /** @type {any} */
      let parsed
      try {
        parsed = JSON.parse(readFileSync(resultPath, 'utf8'))
      } catch (error) {
        return {
          success: false, action: 'classes', reason: 'unreadable-result',
          error: error instanceof Error ? error.message : String(error),
          project: project.absolute, results: [], warnings: [],
        }
      }

      /** @type {any[]} */
      const results = []
      /** @type {string[]} */
      const warnings = []
      const limit = clamp(args.limit, 200, MAX_PARSE)
      for (const entry of parsed.results ?? []) {
        const matched = (entry.classes ?? []).filter((name) => wanted.includes(String(name).toLowerCase()))
        if (matched.length === 0) continue
        results.push({
          path: `/Game/${relative(contentDir, entry.file).replace(/\\/g, '/').replace(/\.(uasset|umap)$/i, '')}`,
          file: entry.file,
          name: basename(entry.file),
          matchedClasses: matched,
          ...(Array.isArray(entry.objects) ? { objects: entry.objects } : {}),
          ...(Array.isArray(entry.errors) && entry.errors.length > 0 ? { errors: entry.errors } : {}),
        })
        if (results.length >= limit) break
      }
      const parseErrors = (parsed.results ?? []).filter((entry) => !entry.ok).length
      if (parseErrors > 0) warnings.push(`${parseErrors} file(s) could not be parsed and were skipped`)

      return {
        success: true, action: 'classes', project: project.absolute,
        results, resultCount: results.length,
        scanned: candidates.length, candidates: candidates.length, warnings,
        message: `${results.length} match(es) among ${candidates.length} parsed candidate(s).`,
      }
    },
  }))
}

function pathMatches(rel, needle) {
  const lower = rel.toLowerCase()
  if (lower.includes(needle)) return true
  // A directory prefix can match even when the full file path does not yet exist.
  return needle.startsWith(lower + '/')
}

/** File extension including the dot. */
function extOf(name) {
  const index = name.lastIndexOf('.')
  return index === -1 ? '' : name.slice(index).toLowerCase()
}

/** Clamp a numeric argument to a range. */
function clamp(value, fallback, maximum) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(1, Math.min(maximum, Math.floor(value)))
}

/** File size, or null when it cannot be read. */
function statSafe(file) {
  try {
    return statSync(file).size
  } catch {
    return null
  }
}

/**
 * @param {any} value
 * @returns {string}
 */
function renderAssetSearch(value) {
  if (value.success !== true) return `ue_asset_search: ${value.error ?? value.message ?? 'failed'}`
  const lines = [`${value.action} — ${value.resultCount ?? 0} result(s), ${value.scanned ?? 0} scanned`]
  for (const result of value.results ?? []) {
    const extra = result.matchedClasses
      ? ` [${result.matchedClasses.join(', ')}]`
      : result.bytes !== undefined && result.bytes !== null ? ` (${result.bytes} bytes)` : ''
    lines.push(`  ${result.path}${extra}`)
  }
  for (const warning of value.warnings ?? []) lines.push(`! ${warning}`)
  if (value.message !== undefined && (value.resultCount ?? 0) === 0) lines.push(value.message)
  return lines.join('\n')
}
