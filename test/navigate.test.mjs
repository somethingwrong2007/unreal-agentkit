/**
 * C++ index and navigation: masking, declaration parsing across Unreal's forms, and the
 * four queries. Fixtures mirror the shapes that defeat grep.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { maskSource, buildCppIndex } from '../src/lib/cpp-index.js'
import {
  findDefinition, findReferences, findCallers, findHierarchy, findImpact, readSymbol,
} from '../src/lib/navigate.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

// 1) masking blanks comments and strings but preserves offsets
{
  const text = 'int x = 1; // comment here\nconst char* s = "string here";\n/* block\ncomment */ int y;'
  const masked = maskSource(text)
  assert.equal(masked.length, text.length, 'the mask keeps byte offsets')
  assert.equal(masked.split('\n').length, text.split('\n').length, 'newlines survive')
  assert.ok(!masked.includes('comment here'))
  assert.ok(!masked.includes('string here'))
  assert.ok(masked.includes('int x = 1;'))
  ok('mask blanks comments and strings while preserving offsets')
}

const root = mkdtempSync(join(tmpdir(), 'ue-nav-test-'))
const project = join(root, 'Proj')
mkdirSync(join(project, 'Source', 'Game', 'Public'), { recursive: true })
mkdirSync(join(project, 'Source', 'Game', 'Private'), { recursive: true })

writeFileSync(join(project, 'Source', 'Game', 'Game.Build.cs'), `
using UnrealBuildTool;
public class Game : ModuleRules
{
	public Game(ReadOnlyTargetRules Target) : base(Target)
	{
		PublicDependencyModuleNames.AddRange(new string[] { "Core", "Engine" });
		PrivateDependencyModuleNames.AddRange(new string[] { "Slate" });
	}
}
`, 'utf8')

writeFileSync(join(project, 'Source', 'Game', 'Public', 'GameActor.h'), `
#pragma once
#include "CoreMinimal.h"
#include "GameFramework/Actor.h"
#include "GameActor.generated.h"

UCLASS()
class GAME_API AGameActor : public AActor
{
	GENERATED_BODY()
public:
	AGameActor();

	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "Game")
	float Health;

	UFUNCTION(BlueprintCallable)
	void TakeDamage(float Amount);

	void BeginPlay() override;

private:
	void Recalculate();
};
`, 'utf8')

writeFileSync(join(project, 'Source', 'Game', 'Private', 'GameActor.cpp'), `
#include "GameActor.h"

AGameActor::AGameActor()
{
	Health = 100.0f;
}

void AGameActor::BeginPlay()
{
	Super::BeginPlay();
	Recalculate();
}

void AGameActor::TakeDamage(float Amount)
{
	Health -= Amount;
	Recalculate();
}

void AGameActor::Recalculate()
{
	Health = FMath::Max(Health, 0.0f);
}
`, 'utf8')

const index = buildCppIndex({ projectDir: project })

// 2) the export macro between `class` and the name does not hide the type
{
  const type = index.types.find((entry) => entry.name === 'AGameActor')
  assert.ok(type !== undefined, 'a class declared as `class GAME_API AGameActor` is indexed')
  assert.deepEqual(type.bases, ['AActor'])
  ok('export macro between class and name is handled')
}

// 3) declarations and definitions are both found, definition wins
{
  const result = findDefinition(index, { symbol: 'TakeDamage' })
  assert.ok(result.hits.length >= 2, 'declaration and definition are both reported')
  assert.equal(result.hits[0].isDefinition, true, 'the definition is ranked first')
  assert.ok(result.hits[0].file.endsWith('.cpp'))
  ok('definition outranks declaration')
}

// 4) a qualified lookup narrows to one owner
{
  const result = findDefinition(index, { symbol: 'AGameActor::Recalculate' })
  // Both the declaration and the definition belong to the owner; the definition is first.
  assert.ok(result.hits.length >= 1)
  assert.ok(result.hits.every((hit) => hit.name === 'Recalculate'), 'every hit is the requested symbol')
  assert.equal(result.hits[0].isDefinition, true)
  // A different owner must not appear.
  assert.ok(result.hits.every((hit) => hit.owner === undefined || hit.owner === 'AGameActor'))
  ok('Owner::Name narrows the lookup to that owner')
}

// 5) callers come from real call edges
{
  const result = findCallers(index, { function: 'Recalculate', depth: 2 })
  const names = result.callers.map((caller) => caller.name)
  assert.ok(names.includes('BeginPlay'), 'BeginPlay calls Recalculate')
  assert.ok(names.includes('TakeDamage'), 'TakeDamage calls Recalculate')
  ok(`callers found: ${names.join(', ')}`)
}

// 6) references classify read vs write and ignore comments
{
  const result = findReferences(index, { symbol: 'Health' })
  assert.ok(result.references.length > 0)
  const writes = result.references.filter((reference) => reference.access === 'write')
  assert.ok(writes.length > 0, 'at least one assignment is classified as a write')
  ok(`references: ${result.references.length} (${writes.length} write)`)
}

// 7) a mention inside a comment is not a reference
{
  writeFileSync(join(project, 'Source', 'Game', 'Private', 'Note.cpp'), `
#include "GameActor.h"
// Health is mentioned in this comment only
const char* Note = "Health appears in a string";
`, 'utf8')
  const rebuilt = buildCppIndex({ projectDir: project })
  const result = findReferences(rebuilt, { symbol: 'Health', file: 'Source/Game/Private/Note.cpp' })
  assert.equal(result.references.length, 0, 'comment and string mentions are not references')
  ok('comment and string mentions are excluded from references')
}

// 8) hierarchy reports the chain and the engine-virtual overrides
{
  const result = findHierarchy(index, { className: 'AGameActor' })
  assert.equal(result.chain[0].name, 'AGameActor')
  assert.equal(result.chain[1].name, 'AActor')
  assert.equal(result.chain[1].resolved, false, 'an engine base is reported as external')
  const names = result.overrides.map((override) => override.name)
  assert.ok(names.includes('BeginPlay'), 'BeginPlay is recognised as an override')
  ok(`hierarchy overrides: ${names.join(', ')}`)
}

// 9) impact finds the file that includes the header
{
  const result = findImpact(index, { className: 'AGameActor' })
  const files = result.mustChange.map((entry) => entry.file)
  assert.ok(files.some((file) => file.endsWith('GameActor.cpp')), 'the .cpp that includes the header must change')
  ok(`impact must-change: ${files.length}`)
}

// 10) read_symbol returns the body and caller signatures only
{
  const result = readSymbol(index, { symbol: 'Recalculate', maxBodyLines: 20 })
  assert.equal(result.found, true)
  assert.match(result.body, /FMath::Max/)
  assert.ok(!result.body.includes('TakeDamage(float Amount)\n{'), 'the caller body is not included')
  assert.ok(result.callerSignatures.length >= 2)
  ok('read_symbol returns one body plus caller signatures')
}

// 11) the Build.cs dependency lists are parsed
{
  assert.deepEqual(index.moduleDeps.Game.public, ['Core', 'Engine'])
  assert.deepEqual(index.moduleDeps.Game.private, ['Slate'])
  ok('Build.cs dependency lists are parsed')
}

// 12) a symbol that does not exist is reported, not invented
{
  const result = findDefinition(index, { symbol: 'NoSuchThing' })
  assert.equal(result.hits.length, 0)
  assert.ok(result.unresolved.length > 0)
  ok('an unknown symbol is reported as unresolved')
}

rmSync(root, { recursive: true, force: true })
console.log(`\n${checks} checks passed`)
