/**
 * Data-asset export: the authoring-table normalisation and rendering.
 *
 * The value model is transcribed from the shipped `types.d.ts` (authoring contract 2.1). No DataTable
 * existed in either project available here, so these tests run against synthetic snapshots built to
 * that contract — the normalisation and rendering are what is verified, not the wasm extraction.
 */
import assert from 'node:assert/strict'
import {
  normalizeAuthoringTable, renderAuthoringValue, renderTableMarkdown, describeInspectedAsset,
  sanitizeForWire, cleanFieldNames, cleanMangledName,
} from '../src/lib/data-export.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

// 1) every value kind renders as something readable
{
  assert.equal(renderAuthoringValue({ kind: 'bool', value: true }), 'true')
  assert.equal(renderAuthoringValue({ kind: 'int', value: '42' }), '42')
  assert.equal(renderAuthoringValue({ kind: 'float', value: 1.5 }), '1.5')
  assert.equal(renderAuthoringValue({ kind: 'name', value: 'Iron' }), 'Iron')
  assert.equal(renderAuthoringValue({ kind: 'enum', value: 'ERarity::Rare' }), 'ERarity::Rare')
  assert.equal(renderAuthoringValue({ kind: 'object_ref', value: null }), 'None')
  assert.equal(renderAuthoringValue({ kind: 'object_ref', value: '/Game/A.B' }), '/Game/A.B')
  assert.equal(renderAuthoringValue({ kind: 'row_reference', tableObjectPath: '/Game/DT', rowName: 'Iron' }), '/Game/DT:Iron')
  assert.equal(renderAuthoringValue({ kind: 'vector', x: 1, y: 2, z: 3 }), '(1, 2, 3)')
  ok('scalar, reference and vector values render as text')
}

// 2) containers render bounded, so a huge array cannot flood the transcript
{
  const many = { kind: 'array', values: Array.from({ length: 20 }, (_, i) => ({ kind: 'int', value: String(i) })) }
  const rendered = renderAuthoringValue(many)
  assert.match(rendered, /^\[0, 1, 2/)
  assert.match(rendered, /… 12 more/, 'the tail is counted, not printed')

  const struct = { kind: 'struct', fields: [{ name: 'X', typeName: 'int', value: { kind: 'int', value: '1' } }] }
  assert.equal(renderAuthoringValue(struct), '{ X=1 }')

  const map = { kind: 'map', entries: [{ key: { kind: 'name', value: 'a' }, value: { kind: 'int', value: '1' } }] }
  assert.equal(renderAuthoringValue(map), '{a => 1}')
  ok('arrays, structs and maps render with a bound')
}

// 3) a value the runtime cannot express is reported, not invented
{
  const unsupported = renderAuthoringValue({ kind: 'unsupported', reason: 'unknown_struct', byteSize: 12 })
  assert.match(unsupported, /unsupported unknown_struct/)
  assert.match(unsupported, /12 bytes/)
  ok('an unsupported value states its reason and size')
}

// A table shaped exactly like `SavedAuthoringTableSnapshot`.
const snapshot = {
  contract: { name: 'unreal-authoring', version: { major: 2, minor: 1 } },
  authority: { kind: 'project_files', packageName: '/Game/Data/DT_Parts' },
  completeness: 'complete',
  diagnostics: [],
  fingerprint: { status: 'unavailable', reason: 'no_project' },
  producer: { name: 'test', version: '0' },
  table: {
    kind: 'data_table',
    objectPath: '/Game/Data/DT_Parts.DT_Parts',
    rowStruct: '/Game/Data/S_Part.S_Part',
    parentTables: [],
    packageName: '/Game/Data/DT_Parts',
    schema: { status: 'unavailable', reason: 'no_reflection' },
    rows: [
      {
        id: 'r1',
        name: 'Iron',
        fields: [
          { name: 'Mass', typeName: 'float', value: { kind: 'float', value: 7.5 } },
          { name: 'Tier', typeName: 'int32', value: { kind: 'int', value: '2' } },
          {
            name: 'Tags',
            typeName: 'TArray<FName>',
            value: { kind: 'array', values: [{ kind: 'name', value: 'Metal' }, { kind: 'name', value: 'Heavy' }] },
          },
        ],
      },
      { id: 'r2', name: 'Empty', fields: [] },
    ],
  },
}

// 4) the table normalises with rows, fields and their rendered values
{
  const table = normalizeAuthoringTable(snapshot)
  assert.equal(table.kind, 'data_table')
  assert.equal(table.rowStruct, '/Game/Data/S_Part.S_Part')
  assert.equal(table.rows.length, 2)
  assert.deepEqual(table.rows[0].fields.map((field) => field.name), ['Mass', 'Tier', 'Tags'], 'field order is kept')
  assert.equal(table.rows[0].fields[0].value, '7.5')
  assert.equal(table.rows[0].fields[2].value, '[Metal, Heavy]')
  // The raw value survives for JSON consumers.
  assert.equal(table.rows[0].fields[1].raw.kind, 'int')
  ok('a snapshot normalises to rows and typed fields, preserving order and raw values')
}

// 5) a composite table is distinguished
{
  const composite = normalizeAuthoringTable({
    ...snapshot,
    table: { ...snapshot.table, kind: 'composite_data_table', parentTables: ['/Game/Data/DT_Base.DT_Base'] },
  })
  assert.equal(composite.kind, 'composite_data_table')
  assert.deepEqual(composite.parentTables, ['/Game/Data/DT_Base.DT_Base'])
  ok('a composite data table is reported as such, with its parents')
}

// 6) partial completeness and diagnostics survive normalisation
{
  const partial = normalizeAuthoringTable({
    ...snapshot,
    completeness: 'partial',
    diagnostics: [{ code: 'schema_unavailable', message: 'no reflection', path: null }],
  })
  assert.equal(partial.completeness, 'partial')
  assert.equal(partial.diagnostics[0].code, 'schema_unavailable')
  ok('partial completeness and diagnostics are carried through')
}

// 7) markdown reads row by row, and states what it omitted
{
  const table = normalizeAuthoringTable(snapshot)
  const markdown = renderTableMarkdown(table, { maxRows: 1 })
  assert.match(markdown, /^# DT_Parts/, 'the title is the asset name')
  assert.match(markdown, /row struct: \/Game\/Data\/S_Part\.S_Part/)
  assert.match(markdown, /rows: 2/)
  assert.match(markdown, /## Iron/)
  assert.match(markdown, /- Mass: float = 7\.5/)
  assert.match(markdown, /- Tags: TArray<FName> = \[Metal, Heavy\]/)
  assert.ok(!markdown.includes('## Empty'), 'maxRows bounds the output')
  assert.match(markdown, /1 more row\(s\) omitted/, 'the omission is stated')
  ok('markdown renders rows in order and reports what it left out')
}

// 8) an empty row says so instead of rendering nothing
{
  const table = normalizeAuthoringTable(snapshot)
  const markdown = renderTableMarkdown(table)
  assert.match(markdown, /## Empty\n\n_no fields_/)
  ok('a row with no fields is labelled, not silently empty')
}

// 9) the primary asset is the one reported, not every dependency
{
  // A real material reports its own class plus dozens of MaterialExpression classes.
  const described = describeInspectedAsset({
    assets: [
      { kind: 'UObject', class_path: '/Script/Engine.Material' },
      { kind: 'UObject', class_path: '/Script/Engine.MaterialExpressionAdd' },
      { kind: 'UObject', class_path: '/Script/Engine.MaterialExpressionMultiply' },
    ],
  })
  assert.deepEqual(described.classes, ['/Script/Engine.Material'], 'only the primary class is named')
  assert.equal(described.dependencyClasses, 2, 'the rest are counted')
  ok('the reported class is the primary asset, not the dependency graph')
}

// 10) a package the parser could not read reports no class rather than guessing
{
  const described = describeInspectedAsset({ status: 'partial', assets: [] })
  assert.deepEqual(described.classes, [])
  assert.equal(described.rowStruct, null)
  ok('an unreadable package reports no class instead of inventing one')
}

// 11) a result can always be sent: the registry rejects a value that cannot survive JSON
{
  const dirty = {
    unset: undefined,
    nan: NaN,
    inf: Infinity,
    list: [1, undefined, NaN],
    nested: { gone: undefined, kept: 2 },
  }
  const clean = sanitizeForWire(dirty)
  assert.ok(!('unset' in clean), 'an undefined own property is dropped, not nulled')
  assert.equal(clean.nan, 'NaN')
  assert.equal(clean.inf, 'Infinity')
  assert.equal(clean.list.length, 3, 'an array keeps its length so later indexes do not shift')
  assert.equal(clean.list[1], null)
  assert.equal(clean.nested.kept, 2)
  assert.ok(!('gone' in clean.nested))
  const round = JSON.parse(JSON.stringify(clean))
  assert.deepEqual(round, clean, 'the result survives a JSON round trip unchanged')
  ok('a result is made lossless before it is returned')
}

// 12) a cycle does not hang the sanitiser
{
  const cyclic = { name: 'x' }
  cyclic.self = cyclic
  const clean = sanitizeForWire(cyclic)
  assert.equal(clean.name, 'x')
  assert.ok(!('self' in clean), 'a cycle is cut rather than followed')
  ok('a cyclic value cannot hang the sanitiser')
}

// 13) a Blueprint struct's generated GUID suffix is stripped from field names
{
  const guid = 'F155E2C24D2FDB55C7117AA33A8BD6E7'
  assert.equal(cleanMangledName(`MotorData_16_${guid}`), 'MotorData')
  assert.equal(cleanMangledName('Mass'), null, 'a plain name is left alone')
  assert.equal(cleanMangledName(`Quad_22_${guid}`), 'Quad')

  const cleaned = cleanFieldNames({
    properties: [{ name: `QuadData_15_${guid}`, fields: [{ name: `Mass_31_${guid}`, value: 90 }] }],
  })
  assert.equal(cleaned.properties[0].name, 'QuadData')
  assert.equal(cleaned.properties[0].fields[0].name, 'Mass')
  assert.equal(cleaned.properties[0].fields[0].value, 90)
  // The original spelling is kept, so nothing is lost.
  assert.equal(cleaned.properties[0].sourceName, `QuadData_15_${guid}`)
  ok('a generated GUID suffix is stripped and the original name is preserved')
}

// 14) two names that clean alike must not collapse into one field
{
  const a = 'F155E2C24D2FDB55C7117AA33A8BD6E7'
  const b = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
  const input = {}
  input[`Mass_1_${a}`] = 1
  input[`Mass_2_${b}`] = 2
  const cleaned = cleanFieldNames(input)
  assert.equal(Object.keys(cleaned).length, 2, 'losing a field is worse than an unclean name')
  assert.equal(cleaned.Mass, 1, 'the first keeps the clean name')
  assert.ok(Object.hasOwn(cleaned, `Mass_2_${b}`), 'the second keeps its own')
  ok('a name collision keeps the generated name instead of dropping a field')
}

console.log(`\n${checks} checks passed`)
