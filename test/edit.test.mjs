/**
 * Structural edits: the formatting rules that a plain text edit gets wrong.
 */
import assert from 'node:assert/strict'
import {
  addUProperty, addUFunction, addInclude, scaffoldClass, addModuleDependency, functionStub, findClassBody,
} from '../src/lib/edit.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const header = [
  '#pragma once',
  '#include "CoreMinimal.h"',
  '#include "GameFramework/Actor.h"',
  '#include "GameActor.generated.h"',
  '',
  'UCLASS()',
  'class GAME_API AGameActor : public AActor',
  '{',
  '\tGENERATED_BODY()',
  'public:',
  '\tAGameActor();',
  '};',
  '',
].join('\n')

// 1) the class body is found through the export macro
{
  const body = findClassBody(header, 'AGameActor')
  assert.ok(body !== null)
  assert.ok(body.bodyEnd > body.bodyStart)
  ok('class body located through the export macro')
}

// 2) a UPROPERTY lands under the existing public: specifier
{
  const plan = addUProperty(header, {
    className: 'AGameActor', type: 'float', name: 'Health',
    specifiers: 'EditAnywhere, BlueprintReadWrite, Replicated', category: 'Combat',
  })
  assert.equal(plan.changed, true)
  const body = plan.text.slice(plan.text.indexOf('GENERATED_BODY()'))
  const healthAt = body.indexOf('float Health;')
  const publicAt = body.indexOf('public:')
  assert.ok(publicAt >= 0 && healthAt > publicAt, 'the member sits after public:, not in the private default')
  assert.match(plan.text, /UPROPERTY\(EditAnywhere, BlueprintReadWrite, Replicated, Category = "Combat"\)/)
  ok('UPROPERTY is placed under an access specifier with its specifiers intact')
}

// 3) with no specifier present, one is added
{
  const bare = header.replace('public:\n', '')
  const plan = addUProperty(bare, { className: 'AGameActor', type: 'int32', name: 'Ammo' })
  assert.equal(plan.changed, true)
  assert.match(plan.text, /public:\s*\n\s*UPROPERTY/)
  assert.ok(plan.notes.some((note) => note.includes('public:')))
  ok('a public: specifier is added when the class has none')
}

// 4) a UFUNCTION declares correctly and the stub is a valid definition
{
  const plan = addUFunction(header, {
    className: 'AGameActor', name: 'ApplyDamage', returnType: 'void',
    params: 'float Amount', specifiers: 'BlueprintCallable', category: 'Combat',
  })
  assert.equal(plan.changed, true)
  assert.match(plan.text, /UFUNCTION\(BlueprintCallable, Category = "Combat"\)/)
  assert.match(plan.text, /void ApplyDamage\(float Amount\);/)

  const stub = functionStub({ className: 'AGameActor', name: 'ApplyDamage', params: 'float Amount' })
  assert.match(stub, /void AGameActor::ApplyDamage\(float Amount\)/)
  assert.match(stub, /\{[\s\S]*\}/)
  ok('UFUNCTION declaration and definition stub are consistent')
}

// 5) a non-void stub returns a value rather than falling off the end
{
  const stub = functionStub({ className: 'AGameActor', name: 'GetHealth', returnType: 'float' })
  assert.match(stub, /return 0;/)
  ok('a non-void stub returns a default instead of compiling with no return')
}

// 6) an include goes before the generated header
{
  const plan = addInclude(header, { include: 'Components/StaticMeshComponent.h' })
  assert.equal(plan.changed, true)
  const includes = plan.text.split('\n').filter((line) => line.includes('#include'))
  const generatedIndex = includes.findIndex((line) => line.includes('.generated.h'))
  const newIndex = includes.findIndex((line) => line.includes('StaticMeshComponent.h'))
  assert.ok(newIndex >= 0 && newIndex < generatedIndex, 'the generated header stays last')
  ok('a new include is inserted before the generated header')
}

// 7) a duplicate include is refused
{
  const plan = addInclude(header, { include: 'CoreMinimal.h' })
  assert.equal(plan.changed, false)
  assert.ok(plan.notes.some((note) => note.includes('already included')))
  ok('a duplicate include is refused with a reason')
}

// 8) a second generated header is refused
{
  const plan = addInclude(header, { include: 'Other.generated.h' })
  assert.equal(plan.changed, false)
  assert.ok(plan.notes.some((note) => note.includes('generated header')))
  ok('a header may not include a second generated header')
}

// 9) scaffold produces a compilable-shaped pair
{
  const scaffold = scaffoldClass({ className: 'AProbeActor', parentClass: 'AActor', module: 'Game' })
  assert.match(scaffold.header, /#include "CoreMinimal\.h"/)
  assert.match(scaffold.header, /#include "GameFramework\/Actor\.h"/)
  assert.match(scaffold.header, /#include "AProbeActor\.generated\.h"/)
  // The generated header must be the last include in the generated file itself.
  const includes = scaffold.header.split('\n').filter((line) => line.includes('#include'))
  assert.ok(includes[includes.length - 1].includes('.generated.h'))
  assert.match(scaffold.header, /class GAME_API AProbeActor : public AActor/)
  assert.match(scaffold.header, /GENERATED_BODY\(\)/)
  assert.match(scaffold.source, /AProbeActor::AProbeActor\(\)/)
  assert.match(scaffold.source, /Super::BeginPlay\(\)/)
  ok('scaffold keeps include order, the API macro, GENERATED_BODY and Super calls')
}

// 10) a module dependency is inserted sorted and deduplicated
{
  const buildCs = [
    'public class Game : ModuleRules',
    '{',
    '\tpublic Game(ReadOnlyTargetRules Target) : base(Target)',
    '\t{',
    '\t\tPublicDependencyModuleNames.AddRange(new string[] { "Core", "Engine" });',
    '\t\tPrivateDependencyModuleNames.AddRange(new string[] { "Slate" });',
    '\t}',
    '}',
  ].join('\n')

  const plan = addModuleDependency(buildCs, { module: 'AIModule', scope: 'public' })
  assert.equal(plan.changed, true)
  const match = /PublicDependencyModuleNames\s*\.\s*AddRange\s*\(new string\[\] \{ ([^}]+) \}\)/.exec(plan.text)
  assert.ok(match !== null)
  assert.equal(match[1], '"AIModule", "Core", "Engine"', 'inserted in sorted order')
  ok('a module dependency is inserted sorted')

  const again = addModuleDependency(plan.text, { module: 'AIModule', scope: 'public' })
  assert.equal(again.changed, false, 'adding the same dependency twice is a no-op')
  ok('a duplicate dependency is refused')
}

// 11) adding to the other list does not touch the first
{
  const buildCs = 'PublicDependencyModuleNames.AddRange(new string[] { "Core" });\nPrivateDependencyModuleNames.AddRange(new string[] { "Slate" });'
  const plan = addModuleDependency(buildCs, { module: 'RHI', scope: 'private' })
  assert.match(plan.text, /PublicDependencyModuleNames\.AddRange\(new string\[\] \{ "Core" \}\)/)
  assert.match(plan.text, /PrivateDependencyModuleNames\.AddRange\(new string\[\] \{ "RHI", "Slate" \}\)/)
  ok('the requested list is the only one modified')
}

console.log(`\n${checks} checks passed`)
