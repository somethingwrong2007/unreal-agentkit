/**
 * Offline UMG reading from a parsed .uasset package.
 *
 * A Widget Blueprint stores its hierarchy in a `WidgetTree` object inside the package. Reading it
 * needs no editor: the object table, its properties and the relations between exports are all in the
 * parsed document. What is *not* in the package is the rendered layout — a widget's screen bounds come
 * from a live Slate instance (`GetCachedWidget()->GetTickSpaceGeometry()`), which only exists after the
 * editor has instantiated the widget. This module therefore reports the authored hierarchy and
 * properties, and says plainly that geometry is unavailable; the editor path supplies that.
 */
import { parsePackageOffline, primaryObjectOf } from './uasset-offline.js'

/** Widget properties worth reporting in a compact form. */
const WIDGET_PROPERTIES = new Set([
  'Slot', 'RenderOpacity', 'Visibility', 'IsEnabled', 'ToolTipText', 'bIsVariable',
  'Text', 'Font', 'ColorAndOpacity', 'Justification', 'Brush', 'FillColorAndOpacity',
  'Percent', 'Size', 'MinDesiredWidth', 'WrapTextAt', 'AutoWrapText', 'LineHeightPercentage',
])

/** Slot properties worth reporting, nested under `Slot`. */
const SLOT_PROPERTIES = new Set([
  'LayoutData', 'Padding', 'HorizontalAlignment', 'VerticalAlignment',
  'Anchors', 'Offsets', 'Size', 'Position', 'AutoSize', 'ZOrder', 'bAutoSize',
])

/**
 * Whether this package looks like a Widget Blueprint.
 *
 * Checked by the object classes rather than by the asset name: a WBP can be renamed freely, but a
 * `WidgetBlueprint` accompanied by a `WidgetTree` cannot be anything else.
 *
 * @param {any} document
 * @returns {boolean}
 */
export function isWidgetBlueprint(document) {
  const classes = (document?.objects ?? []).map((object) => String(object.class ?? ''))
  return classes.includes('WidgetBlueprint') && classes.some((name) => name.includes('WidgetTree'))
}

/**
 * A compact, readable value for a property node.
 *
 * @param {any} value
 * @param {number} depth
 * @returns {any}
 */
function readable(value, depth = 0) {
  if (value === null || value === undefined) return null
  if (Array.isArray(value)) {
    if (depth >= 3) return `[${value.length} items]`
    return value.slice(0, 24).map((entry) => readable(entry, depth + 1))
  }
  if (typeof value !== 'object') return value
  // FText stores the visible string in `source_string`; without this the whole property renders as
  // `[object Object]`, which tells an agent nothing about what the widget actually says.
  if (typeof value.source_string === 'string') return value.source_string
  if (value.kind === 'value' && Object.hasOwn(value, 'value')) return readable(value.value, depth + 1)
  if (value.kind === 'array' && Array.isArray(value.elements)) return readable(value.elements, depth + 1)
  if (value.fields && typeof value.fields === 'object') {
    if (depth >= 3) return '{…}'
    /** @type {Record<string, any>} */
    const out = {}
    for (const [key, entry] of Object.entries(value.fields).slice(0, 20)) out[key] = readable(entry, depth + 1)
    return out
  }
  if (Object.hasOwn(value, 'value')) return readable(value.value, depth + 1)
  return String(value)
}

/**
 * Resolve a package index to an object.
 *
 * The parser numbers exports as `export:N` and imports as `import:N`. A property referencing a widget
 * stores an integer index into the package's combined index table, so the id has to be found by
 * matching the numeric suffix — the index is not the position in `document.objects`.
 *
 * @param {any} document
 * @param {number} index
 * @returns {any|null}
 */
export function resolveObjectIndex(document, index) {
  if (!Number.isInteger(index)) return null
  const objects = document?.objects ?? []
  const exact = objects.find((object) => object.id === `export:${index}` || object.id === `import:${index}`)
  if (exact) return exact
  // Some packages number the combined table continuously; accept a match on table_index as a fallback.
  return objects.find((object) => object.table_index === index) ?? null
}

/**
 * Read the widget hierarchy from an offline package.
 *
 * @param {{ file: string }} options
 * @returns {Promise<{ success: boolean, reason?: string, error?: string, asset?: string, className?: string, tree?: any, warnings: string[] }>}
 */
export async function readWidgetTreeOffline(options) {
  /** @type {string[]} */
  const warnings = []
  const parsed = await parsePackageOffline({ file: options.file })

  if (!parsed || !parsed.document) {
    return { success: false, reason: 'parse-failed', error: 'the package could not be parsed', warnings }
  }
  if (!isWidgetBlueprint(parsed.document)) {
    return {
      success: false, reason: 'not-a-widget-blueprint',
      error: 'the package has no WidgetBlueprint / WidgetTree objects', warnings,
    }
  }

  const document = parsed.document
  const primary = primaryObjectOf(document)
  const trees = document.objects.filter((object) => String(object.class ?? '').includes('WidgetTree'))
  if (trees.length === 0) {
    return { success: false, reason: 'no-widget-tree', error: 'a WidgetTree object was not found', warnings }
  }

  // Prefer the tree owned by the generated class; when several trees exist (the blueprint and its CDO
  // each carry one), they describe the same hierarchy and the first is enough.
  const tree = trees[0]
  const propertyOf = (object, name) => (object.properties ?? []).find((property) => property.name === name)

  const rootRef = propertyOf(tree, 'RootWidget')
  const rootIndex = rootRef?.value?.value
  const allRef = propertyOf(tree, 'AllWidgets')
  const allIndices = allRef?.value?.value?.elements ?? []

  /** @type {any[]} */
  const widgets = []
  const seen = new Set()
  for (const index of allIndices.length > 0 ? allIndices : [rootIndex]) {
    const object = resolveObjectIndex(document, index)
    if (!object) {
      if (Number.isInteger(index)) warnings.push(`widget reference ${index} could not be resolved`)
      continue
    }
    if (seen.has(object.id)) continue
    seen.add(object.id)

    /** @type {Record<string, any>} */
    const properties = {}
    for (const property of object.properties ?? []) {
      if (property.name === 'Slot') {
        const slot = readable(property.value)
        if (slot && typeof slot === 'object') {
          /** @type {Record<string, any>} */
          const slotOut = {}
          for (const [key, entry] of Object.entries(slot)) {
            if (SLOT_PROPERTIES.has(key)) slotOut[key] = entry
          }
          if (Object.keys(slotOut).length > 0) properties.Slot = slotOut
        }
        continue
      }
      if (WIDGET_PROPERTIES.has(property.name)) {
        const value = readable(property.value)
        if (value !== null && value !== '') properties[property.name] = value
      }
    }

    widgets.push({
      id: object.id,
      name: object.name,
      class: object.class,
      ...(Number.isInteger(index) ? { packageIndex: index } : {}),
      properties,
    })
  }

  if (widgets.length === 0) {
    warnings.push('the WidgetTree was found but no widget object could be resolved from its references')
  }

  return {
    success: true,
    asset: document.package?.name ?? undefined,
    className: primary?.className ?? undefined,
    tree: {
      root: widgets.length > 0 ? widgets[0].name : null,
      widgets,
      widgetCount: widgets.length,
      geometry: null,
      geometryNote: 'Offline packages do not contain Slate geometry. Use ue_umg_export with the editor to get screen bounds and a rendered image.',
    },
    warnings,
  }
}
