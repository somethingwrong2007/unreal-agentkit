/**
 * Boilerplate presets for Unreal C++: the shapes that have one correct answer.
 *
 * Each of these is something an agent re-derives from memory and gets wrong in a way the compiler
 * only reports later: the interface's dual-class form, a dynamic delegate's macro suffix and
 * parameter order, the pairing between `DECLARE_LOG_CATEGORY_EXTERN` and `DEFINE_LOG_CATEGORY`, the
 * three places a replicated property has to appear, the base class a DataTable row needs.
 *
 * The shapes are transcribed from the installed engine, not from memory:
 *
 * | fact | source |
 * | --- | --- |
 * | `DECLARE_DYNAMIC_MULTICAST_DELEGATE_TwoParams(Name, T1, N1, T2, N2)` — type then name | `Delegates/DelegateCombinations.h:62` |
 * | interfaces use `GENERATED_UINTERFACE_BODY()` / `GENERATED_IINTERFACE_BODY()` | `Engine/Classes/Interfaces/Interface_AsyncCompilation.h` |
 * | `DECLARE_LOG_CATEGORY_EXTERN(Name, DefaultVerbosity, CompileTimeVerbosity)` | `Logging/LogCategory.h:133` |
 * | `DOREPLIFETIME(Class, Property)` lives in `Net/UnrealNetwork.h` | `Net/UnrealNetwork.h:259` |
 * | `FTableRowBase` is in `Engine/DataTable.h` | `Engine/Classes/Engine/DataTable.h:33` |
 *
 * @module unreal-agentkit/lib/edit-presets
 */

// @ts-check

/** Suffix for the delegate macros, by parameter count. */
// The suffix carries its own separator: `DECLARE_DYNAMIC_MULTICAST_DELEGATE` for none, then
// `_OneParam`, `_TwoParams`, … A missing underscore produces `...DELEGATETwoParams`, which is not a macro.
const PARAM_SUFFIX = ['', '_OneParam', '_TwoParams', '_ThreeParams', '_FourParams', '_FiveParams', '_SixParams', '_SevenParams', '_EightParams', '_NineParams']

/**
 * A reflected interface header.
 *
 * Two classes are required: `U<Name>` derives from `UInterface` and exists only so the reflection
 * system can see the type, and `I<Name>` is the one implementers inherit. Unreal's own interfaces use
 * `GENERATED_UINTERFACE_BODY()` / `GENERATED_IINTERFACE_BODY()` for them.
 *
 * A `BlueprintNativeEvent` function is declared once; the implementer supplies `<Name>_Implementation`.
 * Declaring a `virtual ... = 0` alongside it is the mistake this preset exists to prevent.
 *
 * @param {object} options
 * @param {string} options.className `IRocket` or `Rocket`.
 * @param {string} [options.module]
 * @param {string} [options.category]
 * @param {{ name: string, params?: string, returns?: string }[]} [options.functions]
 * @returns {string}
 */
export function interfaceHeader(options) {
  const ifaceName = options.className.startsWith('I') ? options.className : `I${options.className}`
  const uName = `U${ifaceName.slice(1)}`
  const category = options.category ?? 'Interface'
  const functions = (options.functions ?? []).filter((fn) => typeof fn?.name === 'string' && fn.name.length > 0)

  const lines = [
    '#pragma once',
    '',
    '#include "CoreMinimal.h"',
    '#include "UObject/Interface.h"',
    `#include "${ifaceName}.generated.h"`,
    '',
    'UINTERFACE(MinimalAPI, Blueprintable)',
    `class ${uName} : public UInterface`,
    '{',
    '\tGENERATED_UINTERFACE_BODY()',
    '};',
    '',
    `class ${ifaceName}`,
    '{',
    '\tGENERATED_IINTERFACE_BODY()',
    '',
    'public:',
  ]

  if (functions.length === 0) {
    lines.push('\t// TODO: declare the interface functions here.')
  }
  for (const fn of functions) {
    const returns = fn.returns !== undefined && fn.returns.length > 0 ? `${fn.returns} ` : 'void '
    lines.push('')
    lines.push(`\t/** TODO: describe ${fn.name} */`)
    lines.push(`\tUFUNCTION(BlueprintNativeEvent, BlueprintCallable, Category = "${category}")`)
    lines.push(`\t${returns}${fn.name}(${fn.params ?? ''});`)
  }
  lines.push('};')
  lines.push('')
  return lines.join('\n')
}

/**
 * The `.cpp` an interface needs.
 *
 * `GENERATED_UINTERFACE_BODY()` declares `U<Name>(const FObjectInitializer&)` but does not define it,
 * so an interface header alone links as an unresolved symbol. The engine's own interfaces define it in
 * a `.cpp` (`Engine/Private/Interface.cpp` does exactly this for `UInterface_AsyncCompilation`).
 *
 * @param {object} options
 * @param {string} options.className `IProbeInterface` or `ProbeInterface`.
 * @returns {string}
 */
export function interfaceSource(options) {
  const ifaceName = options.className.startsWith('I') ? options.className : `I${options.className}`
  const uName = `U${ifaceName.slice(1)}`
  return [
    `#include "${ifaceName}.h"`,
    '',
    `${uName}::${uName}(const FObjectInitializer& ObjectInitializer)`,
    '\t: Super(ObjectInitializer)',
    '{',
    '}',
    '',
  ].join('\n')
}

/**
 * A dynamic delegate declaration.
 *
 * The macro suffix is the parameter count, and each parameter is written **type then name** — the
 * reverse of how a function signature reads, and the most common way to get this wrong.
 *
 * @param {object} options
 * @param {string} options.name `FOnThingHappened`.
 * @param {{ type: string, name: string }[]} [options.params]
 * @param {'multicast'|'single'} [options.kind] Defaults to a multicast delegate, which is what an
 *   event on a class needs.
 * @returns {{ declaration: string, macro: string, paramCount: number }}
 */
export function delegateDeclaration(options) {
  const params = (options.params ?? []).filter((param) => typeof param?.type === 'string' && typeof param?.name === 'string')
  const paramCount = params.length
  const suffix = PARAM_SUFFIX[paramCount]
  if (suffix === undefined) {
    return {
      declaration: `// TODO: ${paramCount} parameters exceed DECLARE_DYNAMIC_MULTICAST_DELEGATE_NineParams; pass a struct instead.`,
      macro: '',
      paramCount,
    }
  }

  const macro = options.kind === 'single'
    ? `DECLARE_DYNAMIC_DELEGATE${suffix}`
    : `DECLARE_DYNAMIC_MULTICAST_DELEGATE${suffix}`
  const args = params.flatMap((param) => [param.type, param.name])
  return {
    declaration: `${macro}(${[options.name, ...args].join(', ')});`,
    macro,
    paramCount,
  }
}

/**
 * The two halves of a log category.
 *
 * The declaration goes in a header and the definition in exactly one translation unit; having both in
 * both places is a link error, and having only the declaration is an unresolved symbol.
 *
 * @param {object} options
 * @param {string} options.name `LogRocket`.
 * @param {string} [options.defaultVerbosity] Defaults to `Log`.
 * @param {string} [options.compileTimeVerbosity] Defaults to `All`, so `Verbose` calls compile.
 * @returns {{ declaration: string, definition: string }}
 */
export function logCategory(options) {
  const defaultVerbosity = options.defaultVerbosity ?? 'Log'
  const compileTime = options.compileTimeVerbosity ?? 'All'
  return {
    declaration: `DECLARE_LOG_CATEGORY_EXTERN(${options.name}, ${defaultVerbosity}, ${compileTime});`,
    definition: `DEFINE_LOG_CATEGORY(${options.name});`,
  }
}

/**
 * A replicated property: the three places it has to appear.
 *
 * - the `UPROPERTY(Replicated)` member,
 * - the `GetLifetimeReplicatedProps` override declaration,
 * - its override in the `.cpp`, which must call `Super` and then `DOREPLIFETIME`.
 *
 * Omitting the third is the classic failure: the property compiles, survives a build, and silently
 * never replicates.
 *
 * @param {object} options
 * @param {string} options.className
 * @param {string} options.type
 * @param {string} options.name
 * @param {string} [options.category]
 * @returns {{ member: string, overrideDeclaration: string, overrideDefinition: string, include: string }}
 */
export function replicatedProperty(options) {
  const category = options.category ?? 'Replication'
  const declaration = `virtual void GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const override;`
  const definition = [
    `void ${options.className}::GetLifetimeReplicatedProps(TArray<FLifetimeProperty>& OutLifetimeProps) const`,
    '{',
    '\tSuper::GetLifetimeReplicatedProps(OutLifetimeProps);',
    '',
    `\tDOREPLIFETIME(${options.className}, ${options.name});`,
    '}',
  ].join('\n')

  return {
    member: `\tUPROPERTY(Replicated, EditAnywhere, BlueprintReadOnly, Category = "${category}")\n\t${options.type} ${options.name};`,
    overrideDeclaration: `\t${declaration}`,
    overrideDefinition: definition,
    include: 'Net/UnrealNetwork.h',
  }
}

/**
 * A DataTable row struct.
 *
 * `FTableRowBase` is what makes a struct usable as a DataTable row, and it lives in
 * `Engine/DataTable.h` — not `EngineMinimal.h`, which is the include people guess.
 *
 * @param {object} options
 * @param {string} options.structName `FRocketRow` or `RocketRow`.
 * @param {{ type: string, name: string, category?: string }[]} [options.fields]
 * @param {string} [options.category]
 * @returns {string}
 */
export function tableRowStruct(options) {
  const name = options.structName.startsWith('F') ? options.structName : `F${options.structName}`
  const category = options.category ?? 'Data'
  const fields = (options.fields ?? []).filter((field) => typeof field?.type === 'string' && typeof field?.name === 'string')

  const lines = [
    '#pragma once',
    '',
    '#include "CoreMinimal.h"',
    '#include "Engine/DataTable.h"',
    `#include "${name}.generated.h"`,
    '',
    'USTRUCT(BlueprintType)',
    `struct ${name} : public FTableRowBase`,
    '{',
    '\tGENERATED_BODY()',
    '',
  ]
  if (fields.length === 0) {
    lines.push('\t// TODO: add the row fields.')
  }
  for (const field of fields) {
    lines.push(`\tUPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "${field.category ?? category}")`)
    lines.push(`\t${field.type} ${field.name};`)
    lines.push('')
  }
  lines.push('};')
  lines.push('')
  return lines.join('\n')
}

/**
 * Whether a name follows the prefix the preset implies.
 *
 * Reported as a note rather than an error: Unreal tolerates the wrong prefix, and the reviewer is the
 * one who cares.
 *
 * @param {string} kind
 * @param {string} name
 * @returns {string|undefined}
 */
export function prefixNote(kind, name) {
  const expected = { interface: 'I', struct: 'F', delegate: 'F', logCategory: 'Log' }[kind]
  if (expected === undefined) return undefined
  if (name.startsWith(expected)) return undefined
  return `Unreal convention prefixes a ${kind} with ${expected} (${name} -> ${expected}${name.replace(/^[AUIF]/, '')}).`
}