/**
 * The boilerplate presets: the shapes that have exactly one correct answer.
 *
 * Each assertion here corresponds to a mistake that costs a build: a delegate macro's missing
 * underscore, an interface without its constructor, a log category declared but never defined, a
 * replicated property with no DOREPLIFETIME.
 */
import assert from 'node:assert/strict'
import {
  interfaceHeader, interfaceSource, delegateDeclaration, logCategory,
  replicatedProperty, tableRowStruct, prefixNote,
} from '../src/lib/edit-presets.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

// 1) an interface is two classes, and the generated header marks it so
{
  const header = interfaceHeader({ className: 'IProbe', functions: [{ name: 'DoThing', params: 'int32 A' }] })
  assert.match(header, /UINTERFACE\(MinimalAPI, Blueprintable\)/)
  assert.match(header, /class UProbe : public UInterface/)
  assert.match(header, /GENERATED_UINTERFACE_BODY\(\)/)
  assert.match(header, /class IProbe\b/)
  assert.match(header, /GENERATED_IINTERFACE_BODY\(\)/)
  assert.match(header, /UFUNCTION\(BlueprintNativeEvent, BlueprintCallable/)
  // The implementation name is the trap: declaring `= 0` alongside a BlueprintNativeEvent is wrong.
  assert.ok(!/= 0;/.test(header))
  assert.match(header, /#include "IProbe\.generated\.h"/)
  ok('an interface is the U/I dual class with GENERATED_*_BODY')
}

// 2) the interface constructor is defined in a .cpp, because the header only declares it
{
  const source = interfaceSource({ className: 'IProbe' })
  assert.match(source, /#include "IProbe\.h"/)
  assert.match(source, /UProbe::UProbe\(const FObjectInitializer& ObjectInitializer\)/)
  assert.match(source, /: Super\(ObjectInitializer\)/)
  ok('the interface constructor gets its definition')
}

// 3) the delegate macro carries its underscore, and parameters are type-then-name
{
  const none = delegateDeclaration({ name: 'FOnBare' })
  assert.equal(none.declaration, 'DECLARE_DYNAMIC_MULTICAST_DELEGATE(FOnBare);')

  const one = delegateDeclaration({ name: 'FOnOne', params: [{ type: 'int32', name: 'Count' }] })
  assert.equal(one.declaration, 'DECLARE_DYNAMIC_MULTICAST_DELEGATE_OneParam(FOnOne, int32, Count);')

  const two = delegateDeclaration({
    name: 'FOnTwo',
    params: [{ type: 'AActor*', name: 'Instigator' }, { type: 'float', name: 'Amount' }],
  })
  assert.equal(two.declaration, 'DECLARE_DYNAMIC_MULTICAST_DELEGATE_TwoParams(FOnTwo, AActor*, Instigator, float, Amount);')
  // The underscore is the whole point: `...DELEGATETwoParams` is not a macro.
  assert.ok(!two.declaration.includes('DELEGATETwoParams'))

  const single = delegateDeclaration({ name: 'FOnSingle', kind: 'single', params: [{ type: 'int32', name: 'N' }] })
  assert.match(single.declaration, /^DECLARE_DYNAMIC_DELEGATE_OneParam\(/)
  ok('delegate macros use the right suffix and parameter order')
}

// 4) too many parameters says so instead of emitting an invalid macro
{
  const many = delegateDeclaration({ name: 'FOnMany', params: Array.from({ length: 12 }, (_, i) => ({ type: 'int32', name: `P${i}` })) })
  assert.match(many.declaration, /^\/\/ TODO/)
  assert.equal(many.macro, '')
  ok('a parameter count beyond the macro family is refused with a note')
}

// 5) a log category is a matched pair
{
  const parts = logCategory({ name: 'LogProbe' })
  assert.equal(parts.declaration, 'DECLARE_LOG_CATEGORY_EXTERN(LogProbe, Log, All);')
  assert.equal(parts.definition, 'DEFINE_LOG_CATEGORY(LogProbe);')
  // `All` at compile time is deliberate: with `Log`, a UE_LOG(Verbose) fails to compile.
  assert.match(parts.declaration, /, All\);/)
  ok('a log category is a declaration plus exactly one definition')
}

// 6) a replicated property is three pieces, not one
{
  const parts = replicatedProperty({ className: 'AProbe', type: 'float', name: 'Health' })
  assert.match(parts.member, /UPROPERTY\(Replicated,/)
  assert.match(parts.member, /float Health;/)
  assert.match(parts.overrideDeclaration, /GetLifetimeReplicatedProps/)
  assert.match(parts.overrideDefinition, /Super::GetLifetimeReplicatedProps/)
  assert.match(parts.overrideDefinition, /DOREPLIFETIME\(AProbe, Health\);/)
  assert.equal(parts.include, 'Net/UnrealNetwork.h')
  ok('a replicated property carries its member, override and DOREPLIFETIME')
}

// 7) a DataTable row derives the right base and includes its header
{
  const header = tableRowStruct({ structName: 'FProbeRow', fields: [{ type: 'FString', name: 'Label' }] })
  assert.match(header, /#include "Engine\/DataTable\.h"/)
  assert.match(header, /USTRUCT\(BlueprintType\)/)
  assert.match(header, /struct FProbeRow : public FTableRowBase/)
  assert.match(header, /GENERATED_BODY\(\)/)
  assert.match(header, /FString Label;/)
  assert.match(header, /#include "FProbeRow\.generated\.h"/)
  ok('a row struct derives FTableRowBase with the right include')
}

// 8) a missing prefix is a note, not a rejection
{
  assert.match(String(prefixNote('interface', 'Probe')), /prefixes a interface with I/)
  assert.equal(prefixNote('interface', 'IProbe'), undefined)
  assert.equal(prefixNote('logCategory', 'LogProbe'), undefined)
  ok('a missing prefix is reported as a note')
}

// 9) generated headers place the generated include last
{
  for (const header of [
    interfaceHeader({ className: 'IProbe' }),
    tableRowStruct({ structName: 'FProbeRow' }),
  ]) {
    const includes = header.split('\n').filter((line) => line.includes('#include'))
    assert.ok(includes[includes.length - 1].includes('.generated.h'), 'the generated header is included last')
  }
  ok('generated includes are last in both new-header presets')
}

console.log(`\n${checks} checks passed`)
