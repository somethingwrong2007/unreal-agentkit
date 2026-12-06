/**
 * Fix suggestions for common Unreal build failures.
 *
 * A structured diagnostic says *where* the build broke. It does not say *what to
 * change*, and Unreal's failure modes are heavily patterned: a missing entry in
 * `Build.cs`, a `generated.h` include that is not last, a reflection macro in the
 * wrong place. Each of those has one usual fix, and an agent that has to rediscover
 * it burns a build cycle to learn it.
 *
 * This module maps a diagnostic onto a suggestion only when the evidence supports it.
 * A suggestion that cannot name a file, a line or a concrete edit is not emitted —
 * "check your module dependencies" is noise, not help.
 *
 * @module unreal-agentkit/lib/compile-suggestions
 */

// @ts-check

import { discoverFiles } from './cpp-index.js'

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * @typedef {object} Suggestion
 * @property {string} rule Stable rule id.
 * @property {string} reason Why this diagnostic usually happens.
 * @property {string} fix The concrete change to make.
 * @property {string} [file] File the fix applies to.
 * @property {number} [line]
 * @property {string} [includeThis] An `#include` line to add, when that is the fix.
 * @property {string} [addToBuildCs] A module name to add to `Build.cs`.
 */

/**
 * Produce suggestions for a parsed build result.
 *
 * @param {object} input
 * @param {{ file?: string, line?: number, severity: string, message: string, code?: string }[]} input.errors
 * @param {string} input.outputText Full merged build output, for context a single line lacks.
 * @param {{ module?: string }[]} [input.modules] Module names present in the project.
 * @param {string} [input.projectDir] Used to resolve a conflict UHT reported ambiguously.
 * @returns {Suggestion[]}
 */
export function suggestFixes(input) {
  /** @type {Suggestion[]} */
  const out = []
  /** @type {Set<string>} */
  const seen = new Set()

  // The key must distinguish two errors of the same rule in the same file. UHT reports every
  // duplicate-name conflict against the manifest, with no line, so `rule|file|line` collapsed two
  // different conflicts into one and silently dropped the second. `subject` carries what the rule is
  // about when the location cannot.
  const add = (/** @type {Suggestion} */ suggestion, /** @type {string} */ subject = '') => {
    const key = `${suggestion.rule}|${suggestion.file ?? ''}|${suggestion.line ?? ''}|${subject}`
    if (seen.has(key)) return
    seen.add(key)
    out.push(suggestion)
  }

  for (const entry of input.errors) {
    if (entry.severity !== 'error') continue
    const message = entry.message
    const code = entry.code ?? ''

    // LNK2019 / unresolved external: a module dependency that is missing, or a
    // function that is declared but never defined.
    if (/unresolved external symbol/i.test(message) || code === 'LNK2019' || code === 'LNK2001') {
      // The symbol is quoted and contains spaces (`void __cdecl Foo(void)`); capture the
      // whole quoted form first and only fall back to a bare token.
      const symbol = /symbol\s+"([^"]+)"/.exec(message)?.[1]
        ?? /symbol\s+([^\s]+)/.exec(message)?.[1]
      add({
        rule: 'unresolved-external',
        reason: symbol === undefined
          ? 'A symbol is declared but no translation unit defines it, or the module that defines it is not linked.'
          : `The symbol ${symbol} is declared but nothing links its definition.`,
        fix: 'Either add the defining module to `PublicDependencyModuleNames`/`PrivateDependencyModuleNames` in the '
          + 'module\'s Build.cs, or implement the missing function in a .cpp that belongs to this module.',
        ...(entry.file === undefined ? {} : { file: entry.file }),
        ...(entry.line === undefined ? {} : { line: entry.line }),
      })
      continue
    }

    // LNK1104 on a .dll/.pdb: output contention, not a source problem.
    if (code === 'LNK1104' || /cannot open file.*\.(dll|pdb|lib|exp)/i.test(message)) {
      add({
        rule: 'output-locked',
        reason: 'A binary or PDB is held open by another process, usually a running editor or Live Coding.',
        fix: 'Close the editor or stop Live Coding, then build again. This plugin already passes -NoLiveCoding.',
      })
      continue
    }

    // C1083: an include that cannot be found.
    if (code === 'C1083' || /cannot open (?:include )?file/i.test(message)) {
      const header = /[Ff]ile[: ]+['"]?([^'"\s]+\.(?:h|hpp|inl))/.exec(message)?.[1]
        ?? /cannot open (?:include )?file[: ]+['"]?([^'"\s]+)/i.exec(message)?.[1]
      const moduleFromPath = header === undefined ? undefined : moduleHintFromInclude(header)
      add({
        rule: 'missing-include',
        reason: header === undefined
          ? 'A header was not found on any include path.'
          : `${header} is not on the include path of this module.`,
        fix: moduleFromPath === undefined
          ? 'Add the owning module to Build.cs dependencies, or fix the include path. A file in another module '
            + 'is only includable if that module is a dependency and the file is under its Public/.'
          : `Add "${moduleFromPath}" to this module's dependency lists in Build.cs.`,
        ...(entry.file === undefined ? {} : { file: entry.file }),
        ...(entry.line === undefined ? {} : { line: entry.line }),
        ...(moduleFromPath === undefined ? {} : { addToBuildCs: moduleFromPath }),
        ...(header === undefined ? {} : { includeThis: header }),
      })
      continue
    }

    // Generated header ordering: Unreal requires `X.generated.h` to be the last include.
    if (/expected.*generated\.h.*last|generated\.h.*must be.*last|must be the last include/i.test(message)) {
      add({
        rule: 'generated-header-order',
        reason: 'UnrealHeaderTool requires the file\'s own `*.generated.h` to be the final #include in the header.',
        fix: 'Move `#include "ThisFile.generated.h"` so it is the last include in the file, below every other include.',
        ...(entry.file === undefined ? {} : { file: entry.file }),
      })
      continue
    }

    // A missing generated.h entirely.
    if (/generated\.h.*not found|cannot open.*\.generated\.h/i.test(message)) {
      add({
        rule: 'missing-generated-header',
        reason: 'The reflected type declares a UCLASS/USTRUCT but the file never includes its generated header.',
        fix: 'Add `#include "ThisFile.generated.h"` as the final include, and confirm the type has GENERATED_BODY() '
          + 'as the first line of its body.',
        ...(entry.file === undefined ? {} : { file: entry.file }),
      })
      continue
    }

    // Duplicate header names break UHT for the whole build.
    if (/two headers with the same name|duplicate filenames/i.test(message)) {
      const pair = duplicateHeaderPair(message, input.projectDir)
      add({
        rule: 'uht-duplicate-header',
        reason: 'UnrealHeaderTool keys generated code by file name, so two headers sharing a name cannot coexist '
          + 'even in different folders.',
        fix: pair.source === 'message'
          ? `Rename or delete one of ${pair.paths[0]} / ${pair.paths[1]}; they differ only by folder.`
          : pair.source === 'project'
            // UHT reported one path twice, so the pair cannot be read out of its message. The files
            // that actually share the name are the answer, and naming them is the whole point of the
            // suggestion: "rename one of X / X" tells the caller nothing.
            ? `UnrealHeaderTool printed the same path twice, so its message does not name the conflict. `
              + `These project headers share the file name ${pair.paths[0].split('/').pop()}: `
              + `${pair.paths.join(' and ')}. Rename or delete all but one.`
            : `UnrealHeaderTool named ${pair.paths[0] ?? 'one header'} but reported the same path twice, so the `
              + 'conflicting pair could not be recovered. Search the project for headers with that file name.',
        ...(entry.file === undefined ? {} : { file: entry.file }),
      }, pair.paths[0] ?? message.slice(0, 60))
      continue
    }

    // Build.cs compile errors are C# inside the build system.
    if (/^CS\d{4}$/i.test(code)) {
      add({
        rule: 'build-rules-error',
        reason: 'An error inside a *.Build.cs file: these are C#, compiled by UnrealBuildTool before your game code.',
        fix: 'Fix the C# in the named Build.cs. A duplicate class name there usually means two modules declare the '
          + 'same class or namespace.',
        ...(entry.file === undefined ? {} : { file: entry.file }),
        ...(entry.line === undefined ? {} : { line: entry.line }),
      })
      continue
    }

    // Missing module rules file.
    if (/couldn't find module rules file|module rules file.*not found/i.test(message)) {
      add({
        rule: 'missing-module-rules',
        reason: 'A module is referenced but has no *.Build.cs, so UnrealBuildTool cannot construct it.',
        fix: 'Create the missing `Source/<Module>/<Module>.Build.cs`, or remove the stale module entry from the '
          + '.uproject and the referencing Build.cs.',
      })
      continue
    }

    // An identifier that UHT should have generated.
    if (code === 'C2065' || code === 'C2039') {
      add({
        rule: 'undeclared-reflected-member',
        reason: 'An identifier is unknown. When it is a reflected member, the usual cause is a missing include '
          + 'of the owning type\'s header, or a UPROPERTY/UFUNCTION that was never declared.',
        fix: 'Include the header that declares the type or member, and confirm the member carries UPROPERTY or '
          + 'UFUNCTION if it is meant to be reflected.',
        ...(entry.file === undefined ? {} : { file: entry.file }),
        ...(entry.line === undefined ? {} : { line: entry.line }),
      })
      continue
    }

    // Missing target rules: the .Target.cs does not declare the expected class.
    if (/expecting to find a type to be declared in a target rules named/i.test(message)) {
      add({
        rule: 'target-rules-mismatch',
        reason: 'The target file does not declare a class whose name matches the target being built.',
        fix: 'Inside `Source/<Name>.Target.cs`, declare `class <Name>Target : TargetRules` with a matching constructor, '
          + 'and make sure the file name matches the target name.',
      })
    }
  }

  return out
}

/**
 * Guess the owning module from an include path such as `MyModule/Public/Foo.h`.
 * @param {string} header
 * @returns {string|undefined}
 */
function moduleHintFromInclude(header) {
  const parts = header.replace(/\\/g, '/').split('/')
  if (parts.length < 2) return undefined
  // The convention is `<Module>/Public/...` or `<Module>/Classes/...`.
  const marker = parts.findIndex((part) => part === 'Public' || part === 'Classes' || part === 'Private')
  if (marker <= 0) return undefined
  const candidate = parts[marker - 1]
  return candidate.length > 0 ? candidate : undefined
}

/**
 * Group diagnostics by file, sorted by file then line.
 *
 * An agent that fixes one error per build pays a full compile for each. Grouping lets it
 * fix every error in one file before building again, which is where most of the wall-clock
 * saving in an edit-fix loop actually comes from.
 *
 * @param {{ file?: string, line?: number, severity: string, message: string, code?: string }[]} errors
 * @returns {{ file: string, errors: { line?: number, severity: string, code?: string, message: string }[] }[]}
 */
export function groupByFile(errors) {
  /** @type {Map<string, { line?: number, severity: string, code?: string, message: string }[]>} */
  const byFile = new Map()

  for (const entry of errors) {
    const file = entry.file ?? '(no file)'
    const list = byFile.get(file) ?? []
    list.push({
      ...(entry.line === undefined ? {} : { line: entry.line }),
      severity: entry.severity,
      ...(entry.code === undefined ? {} : { code: entry.code }),
      message: entry.message,
    })
    byFile.set(file, list)
  }

  return [...byFile.entries()]
    .map(([file, list]) => ({
      file,
      // Line order so a fix pass reads the file top to bottom in the compiler's order.
      errors: list.sort((a, b) => (a.line ?? 0) - (b.line ?? 0)),
    }))
    .sort((a, b) => b.errors.length - a.errors.length || a.file.localeCompare(b.file))
}

/**
 * Which Build.cs files a set of diagnostics points at.
 *
 * An unresolved external or a missing include is often a module dependency, and the fix
 * lives in a `*.Build.cs` the agent would otherwise have to find and read. Naming the
 * candidate modules saves that round trip.
 *
 * @param {{ message: string, code?: string, file?: string }[]} errors
 * @param {string[]} knownModules Module names present in the project.
 * @returns {string[]}
 */
export function moduleCandidates(errors, knownModules) {
  /** @type {Set<string>} */
  const out = new Set()
  const known = new Set(knownModules)

  for (const entry of errors) {
    if (entry.severity !== undefined && entry.severity !== 'error') continue
    const text = `${entry.file ?? ''} ${entry.message}`

    // `<Module>/Public/...` or `<Module>/Classes/...` inside a missing include.
    for (const match of text.matchAll(/([A-Za-z_]\w*)[\/\\](?:Public|Classes|Private)[\/\\]/g)) {
      if (known.has(match[1])) out.add(match[1])
    }
    // `MyGame_API` next to an unresolved symbol usually names the owning module.
    for (const match of text.matchAll(/\b([A-Z][A-Za-z0-9]+)_API\b/g)) {
      if (known.has(match[1])) out.add(match[1])
    }
  }
  return [...out]
}

/**
 * Module names a project declares, discovered from its directory layout.
 *
 * `Source/<Module>` and `Plugins/<Name>/Source/<Module>` are where a `*.Build.cs` lives,
 * so the directory names are the module names UBT will look for. Used to decide whether a
 * name in a diagnostic really is a module before attaching its Build.cs.
 *
 * @param {string} projectDir
 * @returns {string[]}
 */
export function discoverModuleNames(projectDir) {
  /** @type {Set<string>} */
  const names = new Set()

  const sourceDir = join(projectDir, 'Source')
  if (existsSync(sourceDir)) {
    for (const entry of safeDirs(sourceDir)) {
      if (existsSync(join(sourceDir, entry, `${entry}.Build.cs`))) names.add(entry)
    }
  }

  const pluginsDir = join(projectDir, 'Plugins')
  if (existsSync(pluginsDir)) {
    for (const plugin of safeDirs(pluginsDir)) {
      const pluginSource = join(pluginsDir, plugin, 'Source')
      if (!existsSync(pluginSource)) continue
      for (const module of safeDirs(pluginSource)) {
        if (existsSync(join(pluginSource, module, `${module}.Build.cs`))) names.add(module)
      }
    }
  }

  return [...names]
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function safeDirs(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return []
  }
}

/**
 * The pair of headers a UHT duplicate-name error is about.
 *
 * UHT does not always print two different paths. For one of the two real conflicts in the reference
 * project it printed the *same* path twice:
 *
 * ```
 * '...\Public\Pawn\Pawn_Fixwing.h' conflicts with '...\Public\Pawn\Pawn_Fixwing.h'
 * ```
 *
 * Echoing that back produced the useless advice "rename one of X / X". So when the message yields
 * fewer than two distinct paths, the project's own headers are searched by file name — they are the
 * authoritative answer to "which files is this about".
 *
 * @param {string} message
 * @param {string} [projectDir]
 * @returns {{ source: 'message'|'project'|'none', paths: string[] }}
 */
export function duplicateHeaderPair(message, projectDir) {
  // Every quoted header in the message, not just the first two: a degenerate message must not be
  // mistaken for a proper pair.
  const quoted = [...message.matchAll(/'([^']+\.h)'/g)].map((match) => match[1].replace(/\\/g, '/'))
  const distinct = [...new Set(quoted)]
  if (distinct.length >= 2) return { source: 'message', paths: distinct.slice(0, 2) }

  const sample = distinct[0]
  if (sample === undefined) return { source: 'none', paths: [] }

  if (projectDir !== undefined && projectDir.length > 0) {
    const name = sample.split('/').pop() ?? sample
    const found = headersNamed(projectDir, name)
    if (found.length >= 2) return { source: 'project', paths: found }
  }

  return { source: 'none', paths: [sample] }
}

/**
 * Project headers sharing one file name, relative and forward-slashed.
 *
 * Cached per project for the duration of the process: a build that hits UHT name conflicts reports
 * several of them, and walking Source/ each time would repeat the same work.
 *
 * @param {string} projectDir
 * @param {string} fileName
 * @returns {string[]}
 */
const headerNameCache = new Map()

function headersNamed(projectDir, fileName) {
  let index = headerNameCache.get(projectDir)
  if (index === undefined) {
    /** @type {Map<string, string[]>} */
    const byName = new Map()
    try {
      for (const file of discoverFiles(projectDir)) {
        if (file.kind !== 'header') continue
        const name = file.relative.split('/').pop() ?? file.relative
        const list = byName.get(name) ?? []
        list.push(file.relative)
        byName.set(name, list)
      }
    } catch {
      // An unreadable project simply yields no candidates.
    }
    index = byName
    headerNameCache.set(projectDir, index)
  }
  return index.get(fileName) ?? []
}
