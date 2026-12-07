/**
 * Data-asset export: DataTables, and a precise answer for everything else.
 *
 * `ue_blueprint_export` reads event graphs, so a DataTable has nothing for it. That is not the same
 * as "the asset has no content": a DataTable's content is rows of typed fields, and the inspection
 * runtime exposes exactly that as an *authoring table* snapshot
 * (`extractAuthoringTable`, contract `unreal-authoring` 2.1).
 *
 * So this module turns that snapshot into something a translator can use, and keeps the failure
 * honest: when a package is not a DataTable, the answer names the class it actually is instead of
 * guessing at "not a blueprint".
 *
 * ## What is verified, and what is not
 *
 * The value model below is transcribed from the shipped `types.d.ts` and the
 * `authoring-table.v1.schema.json` contract. The **normalisation and rendering are unit-tested against
 * synthetic snapshots**; no DataTable existed in either project available here to run the wasm
 * extraction against, so that call path is written to the contract rather than observed.
 *
 * @module unreal-agentkit/lib/data-export
 */

// @ts-check

/**
 * @typedef {object} ExportedField
 * @property {string} name
 * @property {string} typeName
 * @property {string} value Human-readable rendering.
 * @property {unknown} raw The authoring value, kept for JSON consumers.
 */

/**
 * @typedef {object} ExportedRow
 * @property {string} id
 * @property {string} name
 * @property {ExportedField[]} fields
 */

/**
 * @typedef {object} ExportedTable
 * @property {'data_table'|'composite_data_table'} kind
 * @property {string} objectPath
 * @property {string} rowStruct
 * @property {string[]} parentTables
 * @property {string} packageName
 * @property {ExportedRow[]} rows
 * @property {'complete'|'partial'} completeness
 * @property {{ code: string, message: string, path: string|null }[]} diagnostics
 */

/**
 * Normalise an authoring-table snapshot.
 *
 * @param {any} snapshot The `snapshot` field of an `extractAuthoringTable` result.
 * @returns {ExportedTable}
 */
export function normalizeAuthoringTable(snapshot) {
  const table = snapshot?.table ?? {}
  return {
    kind: table.kind === 'composite_data_table' ? 'composite_data_table' : 'data_table',
    objectPath: String(table.objectPath ?? ''),
    rowStruct: String(table.rowStruct ?? ''),
    parentTables: Array.isArray(table.parentTables) ? table.parentTables.map(String) : [],
    packageName: String(table.packageName ?? ''),
    // Rows keep their order: a data table is often read as a list, and reordering would be noise.
    rows: (Array.isArray(table.rows) ? table.rows : []).map((row) => ({
      id: String(row?.id ?? ''),
      name: String(row?.name ?? ''),
      fields: (Array.isArray(row?.fields) ? row.fields : []).map((field) => ({
        name: String(field?.name ?? ''),
        typeName: String(field?.typeName ?? ''),
        value: renderAuthoringValue(field?.value),
        raw: field?.value,
      })),
    })),
    completeness: snapshot?.completeness === 'partial' ? 'partial' : 'complete',
    diagnostics: (Array.isArray(snapshot?.diagnostics) ? snapshot.diagnostics : []).map((entry) => ({
      code: String(entry?.code ?? ''),
      message: String(entry?.message ?? ''),
      path: typeof entry?.path === 'string' ? entry.path : null,
    })),
  }
}

/**
 * Render one authoring value as text.
 *
 * A value kind the runtime does not understand is reported as such, with its byte size — that is
 * still useful (it says the row exists and is opaque), where inventing a representation would not be.
 *
 * @param {any} value
 * @param {number} [depth]
 * @returns {string}
 */
export function renderAuthoringValue(value, depth = 0) {
  if (value === null || typeof value !== 'object') return String(value ?? '')
  // Guards against a pathological nesting depth in a hand-edited snapshot.
  if (depth > 6) return '…'

  switch (value.kind) {
    case 'bool':
      return value.value === true ? 'true' : 'false'
    case 'int':
    case 'uint':
    case 'name':
    case 'enum':
    case 'string':
    case 'text':
    case 'guid':
    case 'soft_object_path':
      return String(value.value ?? '')
    case 'float':
    case 'double':
      return String(value.value ?? '')
    case 'object_ref':
      return value.value === null ? 'None' : String(value.value)
    case 'row_reference':
      return `${value.tableObjectPath ?? '?'}:${value.rowName ?? '?'}`
    case 'vector':
      return `(${value.x}, ${value.y}, ${value.z})`
    case 'array':
    case 'set': {
      const items = (value.values ?? []).map((entry) => renderAuthoringValue(entry, depth + 1))
      const shown = items.slice(0, 8).join(', ')
      return `[${shown}${items.length > 8 ? `, … ${items.length - 8} more` : ''}]`
    }
    case 'map': {
      const entries = (value.entries ?? []).map((entry) =>
        `${renderAuthoringValue(entry.key, depth + 1)} => ${renderAuthoringValue(entry.value, depth + 1)}`)
      const shown = entries.slice(0, 6).join(', ')
      return `{${shown}${entries.length > 6 ? `, … ${entries.length - 6} more` : ''}}`
    }
    case 'struct': {
      const fields = (value.fields ?? []).map((field) =>
        `${field.name}=${renderAuthoringValue(field.value, depth + 1)}`)
      return `{ ${fields.join(', ')} }`
    }
    case 'unsupported':
      return `<unsupported ${value.reason ?? 'value'} (${value.byteSize ?? 0} bytes)>`
    default:
      return `<${String(value.kind ?? 'unknown')}>`
  }
}

/**
 * Render a table as Markdown: one section per row, one line per field.
 *
 * A wide table is unreadable as a grid, and a translator reads rows, not columns — so each row is
 * its own block. Fields are kept in their declared order.
 *
 * @param {ExportedTable} table
 * @param {object} [options]
 * @param {number} [options.maxRows]
 * @returns {string}
 */
export function renderTableMarkdown(table, options = {}) {
  const maxRows = options.maxRows ?? 200
  /** @type {string[]} */
  const lines = [
    `# ${table.objectPath.split('.').pop() || table.packageName || 'DataTable'}`,
    '',
    `- kind: ${table.kind}`,
    `- row struct: ${table.rowStruct || '(unknown)'}`,
    ...(table.parentTables.length === 0 ? [] : [`- parent tables: ${table.parentTables.join(', ')}`]),
    `- rows: ${table.rows.length}`,
    ...(table.completeness === 'partial' ? ['- completeness: partial'] : []),
    '',
  ]

  for (const diagnostic of table.diagnostics) {
    lines.push(`> ${diagnostic.code}: ${diagnostic.message}${diagnostic.path === null ? '' : ` (${diagnostic.path})`}`)
  }
  if (table.diagnostics.length > 0) lines.push('')

  const shown = table.rows.slice(0, maxRows)
  for (const row of shown) {
    lines.push(`## ${row.name}`)
    if (row.fields.length === 0) {
      lines.push('')
      lines.push('_no fields_')
      lines.push('')
      continue
    }
    for (const field of row.fields) {
      lines.push(`- ${field.name}: ${field.typeName} = ${field.value}`)
    }
    lines.push('')
  }
  if (table.rows.length > shown.length) {
    lines.push(`_${table.rows.length - shown.length} more row(s) omitted; raise maxRows or use n2c_json._`)
  }
  return lines.join('\n')
}

/**
 * The asset class a package declares, for an honest refusal.
 *
 * `inspect` reports `kind: 'UObject'` for nearly everything, so the class path is the only useful
 * discriminator: `/Script/Engine.Material`, `/Script/Engine.DataTable`,
 * `/Script/Engine.UserDefinedEnum`, and so on.
 *
 * @param {any} inspection An `inspect` result.
 * @returns {{ classes: string[], rowStruct: string|null, enumEntries: number }}
 */
export function describeInspectedAsset(inspection) {
  const assets = Array.isArray(inspection?.assets) ? inspection.assets : []

  // A package holds its primary asset plus every object it depends on — a material carries dozens of
  // MaterialExpression classes. The primary asset is the first one, and it is the only class a caller
  // needs; the rest are listed as a count so the answer stays readable.
  const primary = typeof assets[0]?.class_path === 'string' ? assets[0].class_path : undefined

  /** @type {string[]} */
  const others = []
  let rowStruct = null
  let enumEntries = 0
  for (const asset of assets) {
    const cls = typeof asset?.class_path === 'string' ? asset.class_path : ''
    if (cls.length > 0 && cls !== primary && !others.includes(cls)) others.push(cls)
    if (typeof asset?.row_struct === 'string' && rowStruct === null) rowStruct = asset.row_struct
    if (Array.isArray(asset?.enum_entries)) enumEntries = Math.max(enumEntries, asset.enum_entries.length)
  }

  return {
    classes: primary === undefined ? [] : [primary],
    dependencyClasses: others.length,
    rowStruct,
    enumEntries,
  }
}

/**
 * Make a tool result safe to send.
 *
 * The registry rejects a whole result when any value cannot survive JSON: an own property holding
 * `undefined` disappears on the way out, and a `NaN`/`Infinity` becomes `null`. Either way the caller
 * gets `ToolOutputError` instead of the data, and a parser result can easily contain both — a float
 * property that is unset, a struct field the runtime could not decode.
 *
 * So the result is cleaned at the boundary: `undefined` keys are dropped (not set to `null`, which
 * would claim a value exists), and non-finite numbers are reported as their names. Nothing is
 * invented and nothing is silently zeroed.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function sanitizeForWire(value) {
  /** @type {WeakSet<object>} */
  const seen = new WeakSet()

  const walk = (node) => {
    if (node === null) return null
    if (typeof node === 'number') {
      // -0 is a distinct value to Object.is and the wire check rejects it, but it survives every
      // `===` comparison and JSON round trip (`-0 === 0`, and JSON prints 0) — so it hid here until
      // the registry refused a whole result because a rotation component was negative zero.
      if (Object.is(node, -0)) return 0
      return Number.isFinite(node) ? node : String(node)
    }
    if (typeof node === 'bigint') return String(node)
    if (typeof node === 'function' || typeof node === 'symbol') return undefined
    if (typeof node !== 'object') return node
    if (seen.has(node)) return undefined
    seen.add(node)

    if (Array.isArray(node)) {
      // An array keeps its length: dropping an element would shift every later index.
      return node.map((entry) => {
        const cleaned = walk(entry)
        return cleaned === undefined ? null : cleaned
      })
    }
    /** @type {Record<string, unknown>} */
    const out = {}
    for (const [key, entry] of Object.entries(node)) {
      const cleaned = walk(entry)
      // Dropped rather than nulled: the key did not have a value, and saying it did would be a lie.
      if (cleaned !== undefined) out[key] = cleaned
    }
    return out
  }

  return /** @type {T} */ (walk(value))
}

/**
 * A Blueprint User-Defined Struct field name, which carries a generated suffix.
 *
 * `MotorData_16_F155E2C24D2FDB55C7117AA33A8BD6E7` is `<field>_<index>_<guid>`. The GUID is
 * regenerated when the Blueprint is recompiled, so any consumer that indexes by this name breaks
 * silently on a recompile — which is also why a generic reflection walk cannot read these structs to
 * begin with. The name a reader wants is the field.
 */
const MANGLED_FIELD = /^([A-Za-z_][A-Za-z0-9_]*?)_\d+_([0-9A-Fa-f]{32})$/

/**
 * The author's field name, or null when the name carries no generated suffix.
 *
 * @param {string} name
 * @returns {string|null}
 */
export function cleanMangledName(name) {
  if (typeof name !== 'string') return null
  const match = MANGLED_FIELD.exec(name)
  return match === null ? null : match[1]
}

/**
 * Strip generated GUID suffixes from every field name in a value.
 *
 * Applied to object keys and to `name` values, which is where these names live: `properties[].name`
 * and, inside a struct, `fields[].name`. The original is kept as `sourceName` on the same object when
 * it changed, so a caller that needs the raw spelling still has it.
 *
 * **A collision keeps the original name.** Two fields that clean to the same name would silently
 * become one, and losing a field is worse than a name that needs cleaning twice.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function cleanFieldNames(value) {
  /** @type {WeakSet<object>} */
  const seen = new WeakSet()

  const walk = (node) => {
    if (node === null || typeof node !== 'object') return node
    if (seen.has(node)) return node
    seen.add(node)

    if (Array.isArray(node)) return node.map(walk)

    /** @type {Record<string, unknown>} */
    const out = {}
    for (const [key, entry] of Object.entries(node)) {
      const cleanedKey = cleanMangledName(key)
      // Checked against the output, not the source: two mangled names that clean to the same field
      // must not collapse into one entry, and the second arrival is what would overwrite the first.
      const target = cleanedKey === null || Object.hasOwn(out, cleanedKey) ? key : cleanedKey
      let next = walk(entry)
      // A `name` field holds the field name as a value, not as a key.
      if (key === 'name' && typeof entry === 'string') {
        const cleanedValue = cleanMangledName(entry)
        if (cleanedValue !== null) {
          next = cleanedValue
          out.sourceName = entry
        }
      }
      out[target] = next
    }
    return out
  }

  return /** @type {T} */ (walk(value))
}
