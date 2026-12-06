/**
 * Offline package reading: value rendering, the primary object, and the licence-safe probe.
 *
 * The parser itself is a third-party install, so these tests cover the mapping the plugin owns and
 * never assume the tool is present.
 */
import assert from 'node:assert/strict'
import {
  renderPropertyValue, primaryObjectOf, cookedWarning, parserAvailable, resolvePython,
} from '../src/lib/uasset-offline.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

// 1) the top-level envelope is unwrapped to the payload
{
  const soft = { kind: 'value', type: 'SoftObjectProperty', value: { asset_path: '/Game/A.B' } }
  assert.equal(renderPropertyValue(soft), '/Game/A.B')

  assert.equal(renderPropertyValue({ kind: 'value', type: 'IntProperty', value: 7 }), '7')
  assert.equal(renderPropertyValue({ kind: 'value', type: 'BoolProperty', value: true }), 'true')
  assert.equal(renderPropertyValue({ kind: 'value', type: 'StrProperty', value: 'hello' }), 'hello')
  ok('a property envelope unwraps to its payload')
}

// 2) an unset property is None, not an empty string
{
  assert.equal(renderPropertyValue(null), 'None')
  assert.equal(renderPropertyValue(undefined), 'None')
  ok('an absent value reads as None')
}

// 3) arrays are bounded; an empty map is still a value
{
  const array = { kind: 'value', type: 'ArrayProperty', value: Array.from({ length: 20 }, (_, i) => i) }
  assert.match(renderPropertyValue(array), /^\[0, 1, 2/)
  assert.match(renderPropertyValue(array), /… 12 more/)

  assert.equal(renderPropertyValue({ kind: 'map', value: {} }), '{ }', 'a cleared map is not nothing')
  assert.equal(
    renderPropertyValue({ kind: 'map', value: { Iron: 1 } }),
    '{ Iron => 1 }',
  )
  ok('arrays are bounded and an empty map is distinguishable from absent')
}

// 4) an unknown payload is summarised, never dropped
{
  const rendered = renderPropertyValue({ type: 'SomeStruct', payload: { a: 1 } })
  assert.match(rendered, /SomeStruct/)
  assert.match(rendered, /\{/, 'the body is shown rather than blanked')
  ok('an unrecognised value is summarised instead of dropped')
}

// 5) the primary object is the first one, with properties mapped
{
  const primary = primaryObjectOf({
    objects: [
      {
        name: 'DA_PartRegistry',
        class: 'AircraftPartRegistry',
        properties: [
          { name: 'MotorCatalog', type: 'SoftObjectProperty', value: { kind: 'value', value: { asset_path: '/Game/Motor' } } },
        ],
      },
      { name: 'SomeDependency', class: 'Material', properties: [] },
    ],
  })
  assert.equal(primary.className, 'AircraftPartRegistry')
  assert.equal(primary.objectName, 'DA_PartRegistry')
  assert.equal(primary.properties.length, 1)
  assert.equal(primary.properties[0].value, '/Game/Motor')
  assert.equal(primary.properties[0].raw.kind, 'value', 'the raw value is kept for JSON consumers')
  ok('the primary object is read with its properties mapped')
}

// 6) a package with no objects yields nothing rather than a blank record
{
  assert.equal(primaryObjectOf({ objects: [] }), null)
  assert.equal(primaryObjectOf(null), null)
  ok('an empty document yields no object')
}

// 7) a cooked package is called out, because its editor data is gone
{
  assert.match(cookedWarning({ diagnostics: [{ code: 'cooked_package', message: 'asset was cooked' }] }) ?? '', /cooked/)
  assert.equal(cookedWarning({ diagnostics: [] }), null)
  assert.equal(cookedWarning({}), null)
  ok('a cooked package is reported as cooked')
}

// 8) the parser is vendored, so installing the plugin needs no pip install
{
  const probe = parserAvailable()
  assert.equal(probe.available, true, 'the plugin carries the parser')
  assert.match(probe.pythonPath.replace(/\\/g, '/'), /vendor\/uasset_read$/)
  ok('the parser ships with the plugin (no pip install required)')
}

// 9) the interpreter is found without asking the user to install one
{
  const python = await resolvePython()
  assert.ok(python.path !== null || typeof python.reason === 'string')
  if (python.path !== null) {
    assert.ok(['env', 'bundled', 'path'].includes(python.source))
    // A Host-shipped runtime is the expected answer on a normal install.
    assert.ok(['bundled', 'env', 'path'].includes(python.source))
    ok(`an interpreter is found automatically (source: ${python.source})`)
  } else {
    assert.match(python.reason, /DSH_PYTHON/, 'the failure names the override')
    ok('a missing interpreter explains the override and the editor fallback')
  }
}

// 10) a Blueprint package answers with its parent class and the class-default object's values
{
  const primary = primaryObjectOf({
    objects: [
      { name: 'MyGameMode', class: 'Blueprint', properties: [{ name: 'ParentClass', value: { kind: 'struct', fields: { object_name: 'GameModeBase' } } }] },
      { name: 'MyGameMode_C', class: 'BlueprintGeneratedClass', properties: [] },
      { name: 'Default__MyGameMode_C', class: 'MyGameMode_C', properties: [{ name: 'DefaultPawnClass', value: { kind: 'value', type: 'ObjectProperty', value: 3 } }] },
    ],
  })
  assert.equal(primary.isBlueprint, true)
  assert.equal(primary.className, 'GameModeBase', 'the parent class is the useful answer, not "Blueprint"')
  assert.equal(primary.assetKind, 'MyGameMode_C')
  assert.equal(primary.objectName, 'Default__MyGameMode_C', 'the class defaults hold the values')
  assert.match(primary.properties[0].value, /^#3 \(unresolved ObjectProperty\)$/)
  ok('a Blueprint reports its parent class and reads the class-default object')
}

// 11) an unresolved reference is marked, not shown as a number
{
  assert.equal(renderPropertyValue({ kind: 'value', type: 'ObjectProperty', value: 46 }), '#46 (unresolved ObjectProperty)')
  // A plain integer property stays a number.
  assert.equal(renderPropertyValue({ kind: 'value', type: 'IntProperty', value: 46 }), '46')
  ok('an unresolved reference is distinguishable from an integer')
}

console.log(`\n${checks} checks passed`)
