/**
 * Symbol extraction tests: specifier splitting, declaration parsing across the
 * forms UE headers actually use, and the U/A/F prefix behaviour.
 */
import assert from 'node:assert/strict'
import { parseHeader, splitSpecifiers, extractDeclaratorName, typeTextOf } from '../src/lib/symbols.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

// 1) specifier splitting respects nesting and quotes
{
  const parts = splitSpecifiers('BlueprintType, meta=(DisplayName="A, B"), Category="X"')
  assert.deepEqual(parts, ['BlueprintType', 'meta=(DisplayName="A, B")', 'Category="X"'])
  ok('specifiers split without breaking nested parentheses or quoted commas')
}

// 2) a class with an export macro and a parent
{
  const header = `
#pragma once
#include "CoreMinimal.h"
#include "GameFramework/Actor.h"
#include "MyThing.generated.h"

UCLASS(Blueprintable, meta=(DisplayName="Thing"))
class MYGAME_API AMyThing : public AActor
{
  GENERATED_BODY()
public:
  UPROPERTY(EditAnywhere, BlueprintReadWrite, Category="Core")
  float Speed = 100.0f;

  UPROPERTY(VisibleAnywhere)
  TArray<AActor*> Targets;

  UFUNCTION(BlueprintCallable, Category="Core")
  void DoThing(int32 Count);

  UFUNCTION(BlueprintPure)
  AActor* FindTarget() const;
};
`
  const types = parseHeader('/tmp/AMyThing.h', header)
  assert.equal(types.length, 1)
  const type = types[0]
  assert.equal(type.name, 'AMyThing')
  assert.equal(type.kind, 'class')
  assert.equal(type.parent, 'AActor')
  assert.deepEqual(type.specifiers, ['Blueprintable', 'meta=(DisplayName="Thing")'])
  assert.equal(type.members.length, 4)
  ok('class parsed with parent, specifiers and four members')

  const speed = type.members.find((m) => m.name === 'Speed')
  assert.ok(speed !== undefined)
  assert.equal(speed.kind, 'property')
  assert.equal(speed.type, 'float', 'initialiser is not part of the type')
  assert.deepEqual(speed.specifiers, ['EditAnywhere', 'BlueprintReadWrite', 'Category="Core"'])
  ok('property type excludes its initialiser')

  const doThing = type.members.find((m) => m.name === 'DoThing')
  assert.ok(doThing !== undefined)
  assert.match(doThing.type, /void DoThing\(int32 Count\)/, 'function signature keeps name and parameters')
  ok('function keeps its full signature')

  assert.ok(type.includes.includes('CoreMinimal.h'))
  assert.ok(type.includes.includes('MyThing.generated.h'))
  ok('includes captured, generated header included')
}

// 3) a struct declared without an export macro
{
  const header = `
USTRUCT(BlueprintType)
struct FMyResult
{
  GENERATED_BODY()
  UPROPERTY(BlueprintReadOnly)
  bool bOk;
};
`
  const types = parseHeader('/tmp/FMyResult.h', header)
  assert.equal(types.length, 1)
  assert.equal(types[0].kind, 'struct')
  assert.equal(types[0].name, 'FMyResult')
  assert.equal(types[0].members[0].name, 'bOk')
  ok('struct without an _API macro is parsed')
}

// 4) an enum
{
  const types = parseHeader('/tmp/EMyMode.h', 'UENUM(BlueprintType)\nenum class EMyMode : uint8 { A, B };')
  assert.equal(types[0].kind, 'enum')
  assert.equal(types[0].name, 'EMyMode')
  ok('enum classified correctly')
}

// 5) declarator name recovery across forms
{
  assert.equal(extractDeclaratorName('float Health'), 'Health')
  assert.equal(extractDeclaratorName('TArray<AActor*> Items'), 'Items')
  assert.equal(extractDeclaratorName('AActor* GetOwner() const'), 'GetOwner')
  assert.equal(extractDeclaratorName('void Fire(int32 Count)'), 'Fire')
  assert.equal(extractDeclaratorName('int32 Grid[4]'), 'Grid')
  ok('declarator names recovered for variables, arrays and functions')
}

// 6) type text for a variable strips the initialiser
{
  assert.equal(typeTextOf('float Damage = 10.0f', 'Damage'), 'float')
  assert.equal(typeTextOf('TArray<AActor*> Targets', 'Targets'), 'TArray<AActor*>')
  ok('typeTextOf trims the declarator and initialiser')
}

// 7) a header with no reflected types yields nothing
{
  assert.deepEqual(parseHeader('/tmp/Plain.h', '#pragma once\nint Foo();'), [])
  ok('plain header produces no reflected types')
}

console.log(`\n${checks} checks passed`)
