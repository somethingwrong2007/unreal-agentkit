/**
 * Structured C++ edits for Unreal headers and Build.cs files.
 *
 * An agent editing a header with plain text replacement has to get several things right
 * that the compiler then judges: the reflection macro must sit exactly before the
 * declaration, the member must be inside the class body and under an access specifier,
 * `*.generated.h` must be the last include, and a Build.cs array must stay valid C# with
 * no duplicates.
 *
 * Those are formatting rules with one correct answer, so the agent should not be spending
 * reasoning on them. These primitives take intent ("add a float Health, replicated") and
 * produce the correct text. Everything returns the new text plus what it did, so a caller
 * can review before writing.
 *
 * @module unreal-agentkit/lib/edit
 */

// @ts-check

import { docSkeleton, paramNames, compareDocBlocks } from './doxygen.js'

/**
 * @typedef {object} EditPlan
 * @property {boolean} changed Whether the text differs from the input.
 * @property {string} text The resulting text.
 * @property {string[]} notes What was done, or why nothing was.
 */

/**
 * Locate a class body by name.
 *
 * @param {string} text
 * @param {string} className
 * @returns {{ bodyStart: number, bodyEnd: number, generatedBodyEnd: number } | null}
 */
export function findClassBody(text, className) {
  // The export macro sits between the keyword and the name, and the base list may wrap.
  const declaration = new RegExp(
    `\\b(?:class|struct)\\s+(?:[A-Z_][A-Z0-9_]*_API\\s+)?${escapeRegExp(className)}\\b[^{;]*\\{`,
  )
  const match = declaration.exec(text)
  if (match === null) return null

  const bodyStart = match.index + match[0].length - 1
  const bodyEnd = matchBrace(text, bodyStart)
  if (bodyEnd < 0) return null

  // `GENERATED_BODY()` is the anchor every reflected class has.
  const generated = /GENERATED_BODY\s*\(\s*\)\s*/.exec(text.slice(bodyStart, bodyEnd))
  const generatedBodyEnd = generated === null ? bodyStart + 1 : bodyStart + generated.index + generated[0].length

  return { bodyStart, bodyEnd, generatedBodyEnd }
}

/**
 * Splice a member into a class body, after GENERATED_BODY() and under an access specifier.
 *
 * Placement is deterministic on purpose: always directly after the reflection macro,
 * always under `public:` if no specifier is already there. A cleverer placement (before the
 * closing brace, in the last section) would put a new member in whatever private block
 * happened to be last, which is a silent surprise.
 *
 * @param {string} text
 * @param {object} options
 * @param {string} options.className
 * @param {string} options.macro The `UPROPERTY(...)` or `UFUNCTION(...)` line.
 * @param {string} options.declaration The declaration line.
 * @returns {EditPlan & { insertAt?: number }}
 */
export function insertMember(text, options) {
  const body = findClassBody(text, options.className)
  if (body === null) {
    return { changed: false, text, notes: [`class ${options.className} was not found in this file`] }
  }

  const tail = text.slice(body.generatedBodyEnd)

  // Where the member lands decides its access. `class` defaults to private, so a member
  // placed directly after GENERATED_BODY() but before the file's own `public:` would be
  // private. Skipping past an immediate access specifier puts it in the section the header
  // already intends; when there is none, one is added.
  const specifier = /^(\s*\n?\s*)(public|protected|private)\s*:/.exec(tail)
  /** @type {string[]} */
  const notes = []
  /** @type {number} */
  let insertAt
  /** @type {string} */
  let specifierLine = ''

  if (specifier !== null) {
    insertAt = body.generatedBodyEnd + specifier[0].length
    notes.push(`inserted under the existing ${specifier[2]}: specifier`)
  } else {
    insertAt = body.generatedBodyEnd
    specifierLine = 'public:\n'
    notes.push('added a public: specifier so the member is reachable')
  }

  // A caller adding only a declaration (an override, say) passes an empty macro; emitting the blank
  // line it would produce leaves a stray gap in the class body.
  const macroLine = options.macro !== undefined && options.macro.length > 0 ? `${options.macro}\n` : ''
  const insertion = `\n${specifierLine}${macroLine}${options.declaration}\n`
  return {
    changed: true,
    text: `${text.slice(0, insertAt)}${insertion}${text.slice(insertAt)}`,
    notes,
    insertAt,
  }
}

/**
 * Add a `UPROPERTY` member.
 *
 * @param {string} text
 * @param {object} options
 * @param {string} options.className
 * @param {string} options.type e.g. `float`, `TArray<AActor*>`.
 * @param {string} options.name
 * @param {string} [options.specifiers] Comma-separated, e.g. `EditAnywhere, BlueprintReadWrite, Replicated`.
 * @param {string} [options.category]
 * @param {string} [options.defaultValue]
 * @returns {EditPlan}
 */
export function addUProperty(text, options) {
  const specifiers = buildSpecifiers(options.specifiers, options.category)
  const macro = `\tUPROPERTY(${specifiers})`
  const declaration = `\t${normalizeType(options.type)} ${options.name}${options.defaultValue === undefined ? '' : ` = ${options.defaultValue}`};`
  const plan = insertMember(text, { className: options.className, macro, declaration })
  if (!plan.changed) return plan

  const notes = [...plan.notes, `added UPROPERTY ${options.type} ${options.name}`]
  return { ...plan, notes }
}

/**
 * Add a `UFUNCTION` declaration, and optionally a definition stub.
 *
 * @param {string} text
 * @param {object} options
 * @param {string} options.className
 * @param {string} options.name
 * @param {string} [options.returnType] Defaults to `void`.
 * @param {string} [options.params] e.g. `float Amount, bool bIgnoreArmor`.
 * @param {string} [options.specifiers]
 * @param {string} [options.category]
 * @returns {EditPlan}
 */
export function addUFunction(text, options) {
  const specifiers = buildSpecifiers(options.specifiers, options.category)
  const returnType = normalizeType(options.returnType ?? 'void')
  const params = (options.params ?? '').trim()

  // Unreal's own convention is a Doxygen block above every UFUNCTION: it is what the blueprint
  // tooltip shows, so an undocumented function is an undocumented interface. Generating the
  // template means the agent fills it in rather than deciding a format each time.
  const doc = docSkeleton({
    brief: options.brief ?? `TODO: describe ${options.name}`,
    params: paramNames(params),
    indent: '',
    ...(returnType === 'void' ? {} : { returns: 'TODO: describe the return value' }),
  })
  // Indent the whole block uniformly: the declaration sits at one tab inside the class body.
  const macro = `${doc.split('\n').map((line) => `\t${line}`).join('\n')}\n\tUFUNCTION(${specifiers})`
  const declaration = `\t${returnType} ${options.name}(${params});`
  const plan = insertMember(text, { className: options.className, macro, declaration })
  if (!plan.changed) return plan
  return { ...plan, notes: [...plan.notes, `added UFUNCTION ${returnType} ${options.name}(${params}) with a Doxygen skeleton`] }
}

/**
 * Build the definition stub for a UFUNCTION, for the .cpp side.
 *
 * @param {object} options
 * @param {string} options.className
 * @param {string} options.name
 * @param {string} [options.returnType]
 * @param {string} [options.params]
 * @returns {string}
 */
export function functionStub(options) {
  const returnType = normalizeType(options.returnType ?? 'void')
  const params = (options.params ?? '').trim()
  const body = returnType === 'void' ? '\t// TODO: implement\n' : `\treturn ${defaultReturn(returnType)};\n`
  return `\n${returnType} ${options.className}::${options.name}(${params})\n{\n${body}}\n`
}

/**
 * Insert an `#include`, keeping Unreal's conventional order.
 *
 * The rule that actually matters is that the file's own `*.generated.h` is last; the rest
 * is convention. This places a new include before any generated header, deduplicates, and
 * refuses to add a second generated include for a different file.
 *
 * @param {string} text
 * @param {object} options
 * @param {string} options.include Path as written inside the quotes.
 * @returns {EditPlan}
 */
export function addInclude(text, options) {
  const target = options.include.trim()
  if (target.length === 0) return { changed: false, text, notes: ['no include path was given'] }

  const existing = [...text.matchAll(/^\s*#\s*include\s+"([^"]+)"/gm)].map((match) => match[1])
  if (existing.includes(target)) {
    return { changed: false, text, notes: [`${target} is already included`] }
  }

  const lines = text.split(/\r?\n/)
  const isGenerated = /\.generated\.h$/.test(target)

  if (isGenerated) {
    const otherGenerated = lines.findIndex((line) => /^\s*#\s*include\s+"[^"]*\.generated\.h"/.test(line))
    if (otherGenerated >= 0) {
      return {
        changed: false,
        text,
        notes: [
          `this file already includes a generated header; a header may only include its own. `
          + `Add ${target} where that type is used instead.`,
        ],
      }
    }
  }

  // Find the last include line, so the new one lands with the others.
  let lastInclude = -1
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*#\s*include\s+"/.test(lines[i])) lastInclude = i
  }

  if (lastInclude < 0) {
    // No includes yet: put it after the `#pragma once` if present, else at the top.
    const pragma = lines.findIndex((line) => /^\s*#\s*pragma\s+once\s*$/.test(line))
    const at = pragma >= 0 ? pragma + 1 : 0
    const next = [...lines.slice(0, at), '', `#include "${target}"`, ...lines.slice(at)]
    return {
      changed: true,
      text: next.join('\n'),
      notes: [`added #include "${target}"${pragma >= 0 ? ' after #pragma once' : ' at the top'}`],
    }
  }

  // A generated header must stay last, so it is inserted just before the existing one.
  let insertAt = lastInclude + 2
  if (!isGenerated) {
    const generatedIndex = lines.findIndex((line) => /^\s*#\s*include\s+"[^"]*\.generated\.h"/.test(line))
    if (generatedIndex >= 0) insertAt = generatedIndex
  }

  const next = [...lines.slice(0, insertAt), `#include "${target}"`, ...lines.slice(insertAt)]
  return {
    changed: true,
    text: next.join('\n'),
    notes: [`added #include "${target}"${isGenerated ? ' as the generated header' : ' before the generated header'}`],
  }
}

/**
 * Generate a header and source pair for a new reflected class.
 *
 * @param {object} options
 * @param {string} options.className
 * @param {string} options.parentClass
 * @param {string} [options.module]
 * @param {string} [options.baseInclude] Defaults to the parent's conventional header.
 * @param {boolean} [options.withTick] Add Tick and its Super call.
 * @returns {{ header: string, source: string, notes: string[] }}
 */
export function scaffoldClass(options) {
  const className = options.className
  const parent = options.parentClass
  const module = options.module ?? ''
  const api = module.length > 0 ? `${module.toUpperCase()}_API ` : ''
  const baseInclude = options.baseInclude ?? defaultIncludeFor(parent)
  const notes = []

  // The class name carries its own prefix in Unreal; do not add one.
  if (!/^[AUFI][A-Z]/.test(className)) {
    notes.push(`the name does not start with A/U/F/I; Unreal convention expects a prefix such as A for an actor`)
  }

  const tick = options.withTick === true
  const header = [
    '#pragma once',
    '',
    '#include "CoreMinimal.h"',
    ...(baseInclude === null ? [] : [`#include "${baseInclude}"`]),
    `#include "${className}.generated.h"`,
    '',
    ...docSkeleton({ brief: `TODO: describe ${className}`, indent: '' }).split('\n'),
    'UCLASS()',
    `class ${api}${className} : public ${parent}`,
    '{',
    '\tGENERATED_BODY()',
    '',
    'public:',
    `\t${className}();`,
    '',
    ...(tick
      ? [
        docSkeleton({ brief: 'TODO: describe what happens each frame', params: ['DeltaSeconds'], indent: '' })
          .split('\n').map((line) => `\t${line}`).join('\n'),
        '\tUFUNCTION(BlueprintCallable, Category = "Setup")',
        '\tvirtual void Tick(float DeltaSeconds) override;',
        '',
      ]
      : []),
    'protected:',
    docSkeleton({ brief: 'TODO: describe what happens when this actor starts', indent: '' })
      .split('\n').map((line) => `\t${line}`).join('\n'),
    '\tvirtual void BeginPlay() override;',
    '};',
    '',
  ].join('\n')

  const source = [
    `#include "${className}.h"`,
    '',
    `${className}::${className}()`,
    '{',
    '\tPrimaryActorTick.bCanEverTick = true;',
    '}',
    '',
    `void ${className}::BeginPlay()`,
    '{',
    '\tSuper::BeginPlay();',
    '}',
    '',
    ...(tick
      ? [
        `void ${className}::Tick(float DeltaSeconds)`,
        '{',
        '\tSuper::Tick(DeltaSeconds);',
        '}',
        '',
      ]
      : []),
  ].join('\n')

  return { header, source, notes }
}

/**
 * Add or remove a module dependency in a `*.Build.cs`.
 *
 * @param {string} text
 * @param {object} options
 * @param {string} options.module Module name to add.
 * @param {'public'|'private'} [options.scope] Defaults to private.
 * @returns {EditPlan}
 */
export function addModuleDependency(text, options) {
  const module = options.module.trim()
  if (module.length === 0) return { changed: false, text, notes: ['no module name was given'] }

  const scope = options.scope === 'public' ? 'public' : 'private'
  const listName = scope === 'public' ? 'PublicDependencyModuleNames' : 'PrivateDependencyModuleNames'
  const otherName = scope === 'public' ? 'PrivateDependencyModuleNames' : 'PublicDependencyModuleNames'

  // Already present anywhere? A duplicate would not break the build, but it is noise.
  const presentInList = new RegExp(`${listName}\\s*\\.\\s*AddRange\\s*\\(\\s*new\\s+string\\s*\\[\\s*\\]\\s*\\{([^}]*)\\}`, 's')
  const listMatch = presentInList.exec(text)
  const otherMatch = new RegExp(`${otherName}\\s*\\.\\s*AddRange\\s*\\(\\s*new\\s+string\\s*\\[\\s*\\]\\s*\\{([^}]*)\\}`, 's').exec(text)

  /** @type {(block: string|undefined) => string[]} */
  const namesOf = (block) => block === undefined ? [] : [...block.matchAll(/"([^"]+)"/g)].map((match) => match[1])

  if (namesOf(listMatch?.[1]).includes(module) || namesOf(otherMatch?.[1]).includes(module)) {
    return { changed: false, text, notes: [`${module} is already a dependency`] }
  }

  if (listMatch === null) {
    // No AddRange block: append an Add call, which is always valid C#.
    const anchor = new RegExp(`${listName}\\s*\\.\\s*Add\\s*\\(`)
    if (anchor.test(text)) {
      const next = text.replace(anchor, `${listName}.Add("${module}");\n\t\t${listName}.Add(`)
      return { changed: true, text: next, notes: [`added ${listName}.Add("${module}")`] }
    }
    // Nothing to anchor to: place it after the constructor's opening line.
    const constructor = /\{\s*\n(\s*)/.exec(text)
    const at = constructor === null ? text.length : constructor.index + constructor[0].length
    const line = `${listName}.AddRange(new string[] { "${module}" });\n`
    return {
      changed: true,
      text: `${text.slice(0, at)}${line}${text.slice(at)}`,
      notes: [`created a ${listName} entry for ${module}`],
    }
  }

  // Rebuild the array sorted: Unreal's own templates keep these alphabetical, and a stable
  // order keeps diffs readable.
  const existing = namesOf(listMatch[1])
  const merged = [...new Set([...existing, module])].sort((a, b) => a.localeCompare(b))
  const rebuilt = `new string[] { ${merged.map((entry) => `"${entry}"`).join(', ')} }`
  const blockStart = listMatch.index + listMatch[0].indexOf('new string[]')
  const blockLength = listMatch[0].length - listMatch[0].indexOf('new string[]')
  const next = `${text.slice(0, blockStart)}${rebuilt}${text.slice(blockStart + blockLength)}`

  return {
    changed: true,
    text: next,
    notes: [`added ${module} to ${listName} (sorted, deduplicated)`],
  }
}

/**
 * @param {string|undefined} specifiers
 * @param {string|undefined} category
 * @returns {string}
 */
function buildSpecifiers(specifiers, category) {
  /** @type {string[]} */
  const parts = []
  for (const part of (specifiers ?? '').split(',')) {
    const trimmed = part.trim()
    if (trimmed.length === 0) continue
    if (/^category\s*=/i.test(trimmed)) {
      parts.push(trimmed)
      continue
    }
    parts.push(trimmed)
  }
  if (category !== undefined && category.length > 0 && !parts.some((part) => /^category\s*=/i.test(part))) {
    parts.push(`Category = "${category}"`)
  }
  if (parts.length === 0) parts.push('BlueprintReadWrite')
  return parts.join(', ')
}

/**
 * @param {string} type
 * @returns {string}
 */
function normalizeType(type) {
  return type.trim().replace(/\s+/g, ' ')
}

/**
 * @param {string} returnType
 * @returns {string}
 */
function defaultReturn(returnType) {
  if (returnType === 'bool') return 'false'
  if (/^(?:int|int32|int64|uint8|float|double|size_t)$/.test(returnType)) return '0'
  if (returnType.endsWith('*')) return 'nullptr'
  return '{}'
}

/**
 * @param {string} parent
 * @returns {string|null}
 */
function defaultIncludeFor(parent) {
  if (/Actor$/.test(parent)) {
    return /^A/.test(parent) || parent === 'AActor'
      ? 'GameFramework/Actor.h'
      : `GameFramework/${parent}.h`
  }
  if (/Component$/.test(parent)) return 'Components/ActorComponent.h'
  if (/^UObject$/.test(parent)) return null
  if (/^UGameInstanceSubsystem$|Subsystem$/.test(parent)) return 'Subsystems/GameInstanceSubsystem.h'
  return null
}

/**
 * @param {string} text
 * @param {number} openIndex
 * @returns {number}
 */
function matchBrace(text, openIndex) {
  let depth = 0
  for (let i = openIndex; i < text.length; i += 1) {
    const c = text[i]
    if (c === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i)
      i = end < 0 ? text.length : end
      continue
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end < 0 ? text.length : end + 1
      continue
    }
    if (c === '"') {
      i += 1
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\') i += 1
        i += 1
      }
      continue
    }
    if (c === '{') depth += 1
    else if (c === '}') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * @param {string} value
 * @returns {string}
 */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Warn about documentation that a planned edit removes.
 *
 * Deleting a comment is sometimes right; doing it without noticing is the problem. This is
 * reported, never blocked.
 *
 * @param {string} before
 * @param {string} after
 * @returns {string[]} Human-readable warnings.
 */
export function documentationWarnings(before, after) {
  const { lost } = compareDocBlocks(before, after)
  /** @type {string[]} */
  const warnings = []
  for (const block of lost.slice(0, 8)) {
    warnings.push(
      `this edit removes a Doxygen comment at line ${block.startLine} ("${block.summary}"). `
      + 'If the behaviour it documented still holds, keep the comment.',
    )
  }
  if (lost.length > 8) warnings.push(`... and ${lost.length - 8} more Doxygen comment(s) removed.`)
  return warnings
}
