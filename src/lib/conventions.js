/**
 * Extract the conventions a project follows, statistically.
 *
 * `ue_memory` records what someone chose to write down; most conventions are never written
 * down, they are just obeyed. An agent new to a project then has to infer them from a few
 * files it happens to read, which is exactly where "wrote it, but not the way this project
 * writes it" comes from.
 *
 * These are measured, not asserted: each convention reports the evidence that produced it
 * and how strong that evidence is. A project with three classes has no detectable prefix
 * convention, and saying so is more useful than inventing one.
 *
 * @module unreal-agentkit/lib/conventions
 */

// @ts-check

/**
 * @typedef {object} Convention
 * @property {string} rule
 * @property {string} statement What the project does.
 * @property {string} evidence The counts it was derived from.
 * @property {'strong'|'weak'|'absent'} confidence
 */

/**
 * Derive the conventions visible in a C++ index.
 *
 * @param {import('./cpp-index.js').ProjectIndex} index
 * @returns {Convention[]}
 */
export function extractConventions(index) {
  /** @type {Convention[]} */
  const out = []

  // ── class name prefixes ────────────────────────────────────────────────────
  const types = index.types ?? []
  if (types.length >= 3) {
    const counts = { A: 0, U: 0, F: 0, I: 0, other: 0 }
    for (const type of types) {
      const first = type.name.charAt(0)
      if (first in counts) counts[first] += 1
      else counts.other += 1
    }
    // A: actor, U: object, F: struct, I: interface — the prefix encodes the base.
    const expected = expectedPrefixFor(types)
    const matching = expected.filter((entry) => entry.expected !== undefined
      && types.find((type) => type.name === entry.name)?.name.startsWith(entry.expected)).length
    const total = expected.filter((entry) => entry.expected !== undefined).length

    out.push({
      rule: 'class-prefix',
      statement: 'Class names use Unreal prefixes: A for actors, U for objects, F for structs, I for interfaces.',
      evidence: `${counts.A} A*, ${counts.U} U*, ${counts.F} F*, ${counts.I} I* across ${types.length} type(s); `
        + (total === 0 ? 'no base-derived sample' : `${matching}/${total} match the prefix implied by their base`),
      confidence: total === 0 ? 'weak' : matching / total >= 0.9 ? 'strong' : 'weak',
    })
  }

  // ── generated header last ──────────────────────────────────────────────────
  const headerFiles = (index.includes !== null && index.includes !== undefined)
    ? Object.entries(index.includes)
    : []
  let generatedLast = 0
  let generatedPresent = 0
  for (const [file, includes] of headerFiles) {
    if (!file.endsWith('.h')) continue
    const generated = includes.filter((include) => include.endsWith('.generated.h'))
    if (generated.length === 0) continue
    generatedPresent += 1
    const lastInclude = includes[includes.length - 1]
    if (lastInclude !== undefined && lastInclude.endsWith('.generated.h')) generatedLast += 1
  }
  if (generatedPresent > 0) {
    out.push({
      rule: 'generated-header-last',
      statement: 'A header includes its own `*.generated.h` as the final include.',
      evidence: `${generatedLast}/${generatedPresent} headers that include a generated header put it last`,
      confidence: generatedLast / generatedPresent >= 0.95 ? 'strong' : 'weak',
    })
  }

  // ── CoreMinimal first ──────────────────────────────────────────────────────
  let coreMinimalFirst = 0
  let withCoreMinimal = 0
  for (const [file, includes] of headerFiles) {
    if (!file.endsWith('.h')) continue
    if (!includes.includes('CoreMinimal.h')) continue
    withCoreMinimal += 1
    if (includes[0] === 'CoreMinimal.h') coreMinimalFirst += 1
  }
  if (withCoreMinimal > 0) {
    out.push({
      rule: 'coreminimal-first',
      statement: 'Headers list `CoreMinimal.h` before any other include.',
      evidence: `${coreMinimalFirst}/${withCoreMinimal} headers put it first`,
      confidence: coreMinimalFirst / withCoreMinimal >= 0.9 ? 'strong' : 'weak',
    })
  }

  // ── module dependency ordering ─────────────────────────────────────────────
  const deps = Object.entries(index.moduleDeps ?? {})
  if (deps.length > 0) {
    let sorted = 0
    let nonTrivial = 0
    for (const [, lists] of deps) {
      for (const list of [lists.public, lists.private]) {
        if (!Array.isArray(list) || list.length < 3) continue
        nonTrivial += 1
        const copy = [...list]
        const isSorted = copy.every((entry, position) => position === 0 || copy[position - 1].localeCompare(entry) <= 0)
        if (isSorted) sorted += 1
      }
    }
    if (nonTrivial > 0) {
      out.push({
        rule: 'dependency-order',
        statement: '`Build.cs` dependency lists are kept in alphabetical order.',
        evidence: `${sorted}/${nonTrivial} non-trivial lists are sorted`,
        confidence: sorted / nonTrivial >= 0.8 ? 'strong' : 'weak',
      })
    }
  }

  // ── UPROPERTY specifier habits ─────────────────────────────────────────────
  const specifierHits = new Map()
  for (const type of index.types ?? []) {
    for (const specifier of type.specifiers ?? []) {
      if (specifier === 'UCLASS' || specifier === 'USTRUCT' || specifier === 'UENUM' || specifier === 'UINTERFACE') continue
      const key = specifier.split('=')[0].trim()
      if (key.length === 0) continue
      specifierHits.set(key, (specifierHits.get(key) ?? 0) + 1)
    }
  }
  const topSpecifiers = [...specifierHits.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
  if (topSpecifiers.length > 0) {
    out.push({
      rule: 'type-specifiers',
      statement: 'Reflected types most often carry: '
        + topSpecifiers.map(([name]) => name).join(', ') + '.',
      evidence: topSpecifiers.map(([name, count]) => `${name} × ${count}`).join(', '),
      confidence: 'strong',
    })
  }

  // ── log categories ─────────────────────────────────────────────────────────
  const categories = Object.values(index.logCategories ?? {}).flat()
  if (categories.length > 0) {
    out.push({
      rule: 'log-categories',
      statement: `Logging uses named categories declared with DECLARE_LOG_CATEGORY_EXTERN (${[...new Set(categories)].slice(0, 6).join(', ')}${new Set(categories).size > 6 ? ', …' : ''}).`,
      evidence: `${new Set(categories).size} distinct categor(y/ies)`,
      confidence: 'strong',
    })
  }

  return out
}

/**
 * The prefix a type's base implies, for types whose base is known.
 * @param {import('./cpp-index.js').IndexedType[]} types
 * @returns {{ name: string, expected?: string }[]}
 */
function expectedPrefixFor(types) {
  return types.map((type) => {
    // A reflected struct has no base class, so its prefix must be decided before looking
    // at one — otherwise every struct silently drops out of the sample.
    if (type.kind === 'struct') return { name: type.name, expected: 'F' }
    const base = type.bases[0]
    if (base === undefined) return { name: type.name }
    if (/^A[A-Z]/.test(base)) return { name: type.name, expected: 'A' }
    if (/^U[A-Z]/.test(base)) return { name: type.name, expected: 'U' }
    return { name: type.name }
  })
}