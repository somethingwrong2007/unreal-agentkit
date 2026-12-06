/**
 * Convention extraction: measured with evidence, and silent when the sample is too small.
 */
import assert from 'node:assert/strict'
import { extractConventions } from '../src/lib/conventions.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

// 1) prefixes are checked against the base class, not asserted blindly
{
  const index = {
    types: [
      { name: 'AMyActor', kind: 'class', bases: ['AActor'], specifiers: ['UCLASS', 'BlueprintType'] },
      { name: 'UMyObject', kind: 'class', bases: ['UObject'], specifiers: ['UCLASS'] },
      { name: 'FMyStruct', kind: 'struct', bases: [], specifiers: ['USTRUCT', 'BlueprintType'] },
    ],
    includes: {
      'A.h': ['CoreMinimal.h', 'A.generated.h'],
      'B.h': ['CoreMinimal.h', 'B.generated.h'],
    },
    moduleDeps: { Game: { public: ['AIModule', 'Core', 'Engine'], private: ['RHI', 'Slate'] } },
    logCategories: { 'A.cpp': ['LogMyGame'] },
  }
  const conventions = extractConventions(index)
  const rules = conventions.map((entry) => entry.rule)
  assert.ok(rules.includes('class-prefix'))
  assert.ok(rules.includes('generated-header-last'))
  assert.ok(rules.includes('coreminimal-first'))
  assert.ok(rules.includes('dependency-order'))
  assert.ok(rules.includes('log-categories'))

  const prefix = conventions.find((entry) => entry.rule === 'class-prefix')
  assert.equal(prefix.confidence, 'strong', 'three matching prefixes is strong evidence')
  assert.match(prefix.evidence, /3\/3/)
  ok(`conventions extracted: ${rules.join(', ')}`)
}

// 2) a wrong prefix lowers the confidence rather than being claimed as a rule
{
  const index = {
    types: [
      { name: 'MyActor', kind: 'class', bases: ['AActor'], specifiers: [] },
      { name: 'AlsoWrong', kind: 'class', bases: ['AActor'], specifiers: [] },
      { name: 'ThirdWrong', kind: 'class', bases: ['UObject'], specifiers: [] },
    ],
    includes: {},
    moduleDeps: {},
    logCategories: {},
  }
  const prefix = extractConventions(index).find((entry) => entry.rule === 'class-prefix')
  assert.equal(prefix.confidence, 'weak', 'names that contradict their base are weak evidence')
  ok('a contradicting prefix is reported as weak, not as the convention')
}

// 3) too small a sample produces nothing rather than a guess
{
  const index = { types: [{ name: 'AOne', kind: 'class', bases: ['AActor'], specifiers: [] }], includes: {}, moduleDeps: {}, logCategories: {} }
  assert.equal(extractConventions(index).length, 0)
  ok('a single type yields no conventions')
}

// 4) unsorted dependencies are reported as weak
{
  const index = {
    types: [],
    includes: {},
    moduleDeps: { Game: { public: ['Zeta', 'Alpha', 'Beta'], private: [] } },
    logCategories: {},
  }
  const order = extractConventions(index).find((entry) => entry.rule === 'dependency-order')
  assert.equal(order.confidence, 'weak')
  ok('an unsorted dependency list is reported as weak')
}

console.log(`\n${checks} checks passed`)
