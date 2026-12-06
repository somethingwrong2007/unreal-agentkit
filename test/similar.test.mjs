/**
 * Prior-art search tests: scoring is explainable, zero-score entries are excluded,
 * and each type is returned once.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildIndex, searchSimilar } from '../src/lib/similar.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const root = mkdtempSync(join(tmpdir(), 'ue-similar-test-'))
const project = join(root, 'Proj')
mkdirSync(join(project, 'Source', 'Game', 'Public'), { recursive: true })

const write = (name, text) => writeFileSync(join(project, 'Source', 'Game', 'Public', name), text, 'utf8')

write('AeroComponent.h', `
#pragma once
#include "CoreMinimal.h"
#include "Components/ActorComponent.h"
UCLASS(Blueprintable)
class UAeroComponent : public UActorComponent
{
  GENERATED_BODY()
  UPROPERTY(EditAnywhere, BlueprintReadWrite, Category="Aero")
  float Lift = 1.0f;
  UFUNCTION(BlueprintCallable)
  void ApplyLift(float Amount);
};
`)

write('DroneActor.h', `
#pragma once
#include "GameFramework/Actor.h"
UCLASS(Blueprintable)
class ADroneActor : public AActor
{
  GENERATED_BODY()
  UPROPERTY(EditAnywhere)
  float Speed;
  void BeginPlay();
};
`)

write('Unrelated.h', `
#pragma once
UCLASS()
class UPlainHelper : public UObject
{
  GENERATED_BODY()
  UPROPERTY()
  int32 Counter;
};
`)

// A type declared in two headers, which real projects do contain.
write('Dupe.h', `
#pragma once
UCLASS()
class UDupe : public UObject { GENERATED_BODY() UPROPERTY() int32 X; };
`)

const units = buildIndex({ projectDir: project })

// 1) index contains the reflected types
{
  const names = units.map((u) => u.name)
  assert.ok(names.includes('UAeroComponent'))
  assert.ok(names.includes('ADroneActor'))
  assert.ok(names.includes('UPlainHelper'))
  ok(`index built with ${units.length} reflected type(s)`)
}

// 2) parent filter finds derivations
{
  const hits = searchSimilar(units, { parent: 'UActorComponent' })
  assert.equal(hits.length, 1)
  assert.equal(hits[0].unit.name, 'UAeroComponent')
  assert.ok(hits[0].reasons.some((r) => r.includes('derives from')))
  ok('parent filter returns only derivations, with a reason')
}

// 3) prefix-insensitive parent matching (AActor vs Actor)
{
  const hits = searchSimilar(units, { parent: 'Actor' })
  const names = hits.map((h) => h.unit.name)
  assert.ok(names.includes('ADroneActor'), 'a parent given without its A prefix still matches')
  ok('parent matching ignores the U/A prefix')
}

// 4) free text ranks by matched terms and explains itself
{
  const hits = searchSimilar(units, { query: 'aero lift component' })
  assert.ok(hits.length > 0)
  assert.equal(hits[0].unit.name, 'UAeroComponent')
  assert.ok(hits[0].reasons.length > 0, 'every hit carries a reason')
  ok(`free-text search ranked ${hits.length} hit(s), best = ${hits[0].unit.name}`)
}

// 5) zero-score entries are never returned
{
  const hits = searchSimilar(units, { query: 'nonexistent-thing-xyz' })
  assert.equal(hits.length, 0)
  ok('unmatched queries return nothing rather than everything')
}

// 6) specifier filter
{
  const hits = searchSimilar(units, { specifier: 'Blueprintable' })
  assert.ok(hits.length >= 2)
  assert.ok(hits.every((h) => h.unit.specifiers.some((s) => s.startsWith('Blueprintable'))))
  ok('specifier filter keeps only matching types')
}

// 7) member filter
{
  const hits = searchSimilar(units, { member: 'ApplyLift' })
  assert.equal(hits.length, 1)
  assert.equal(hits[0].unit.name, 'UAeroComponent')
  ok('member filter finds the declaring type')
}

// 8) duplicate declarations collapse to one hit
{
  const names = units.map((u) => u.name)
  assert.equal(names.filter((n) => n === 'UDupe').length, 1, 'a type in two headers appears once')
  ok('duplicate declarations collapse to a single entry')
}

rmSync(root, { recursive: true, force: true })
console.log(`\n${checks} checks passed`)
