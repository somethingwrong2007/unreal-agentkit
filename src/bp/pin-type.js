/**
 * Pin-type normalization.
 *
 * The projection reports a pin type exactly as the package stores it: a
 * category/subcategory pair, an optional `subcategory_object` naming the actual
 * struct or class, a container kind, and reference/const/weak flags. A
 * translator needs one readable Unreal type instead, so this module collapses
 * that tuple:
 *
 * | projection                                          | normalized          |
 * | --------------------------------------------------- | ------------------- |
 * | `int` / `None`                                       | `int32`             |
 * | `real` / `double`                                    | `double`            |
 * | `real` / `float`                                     | `float`             |
 * | `bool` / `None`                                      | `bool`              |
 * | `byte` / `None`                                      | `uint8`             |
 * | `object` / `None` + `/Script/Engine.StaticMesh`      | `StaticMesh*`       |
 * | `struct` / `None` + `/Script/CoreUObject.Transform`  | `Transform`         |
 * | `object` + `container_type: array`                   | `TArray<Actor*>`    |
 * | `int` + `container_type: set`                        | `TSet<int32>`       |
 * | `struct` + `container_type: map`                     | `TMap<Key, Value>`  |
 *
 * Reference/const flags are carried separately rather than baked into the type
 * string, because `const` in a Blueprint pin is about the *parameter*, not the
 * C++ `const` on the translated value.
 *
 * @module unreal-agentkit/src/bp/pin-type
 */

// @ts-check

import { objectPathToName } from './asset-path.js'

/** @typedef {import('./types.js').PinType} PinType */

/**
 * Scalar categories whose subcategory adds no information.
 * @type {Readonly<Record<string, string>>}
 */
const SCALAR_TYPES = Object.freeze({
  exec: 'exec',
  bool: 'bool',
  int: 'int32',
  int64: 'int64',
  uint8: 'uint8',
  byte: 'uint8',
  float: 'float',
  real: 'double',
  name: 'FName',
  string: 'FString',
  text: 'FText',
  delegate: 'delegate',
  wildcard: 'wildcard',
})

/**
 * Normalize one pool of a map key, which the projection stores separately from
 * the value type.
 * @param {PinType} pinType
 * @returns {string}
 */
function normalizeTerminal(pinType) {
  const category = String(pinType.category ?? 'None')
  const lower = category.toLowerCase()

  if (lower === 'object' || lower === 'class' || lower === 'interface') {
    const name = objectPathToName(pinType.subcategory_object ?? pinType.subcategory) || 'Object'
    // A class reference points at the type, not an instance of it.
    if (lower === 'class') return `TSubclassOf<${name}>`
    if (lower === 'interface') return `${name}*`
    if (name === 'Object') return 'UObject*'
    return `${name}*`
  }
  if (lower === 'struct' || lower === 'enum') {
    return objectPathToName(pinType.subcategory_object ?? pinType.subcategory) || 'struct'
  }
  if (lower === 'softobject' || lower === 'softclass') {
    const name = objectPathToName(pinType.subcategory_object ?? pinType.subcategory) || 'Object'
    return lower === 'softclass' ? `TSoftClassPtr<${name}>` : `TSoftObjectPtr<${name}>`
  }

  // `real` is the important special case: the pin type distinguishes `double`
  // from `float` in the subcategory, and getting it wrong changes precision in
  // translated C++.
  if (lower === 'real') {
    const sub = String(pinType.subcategory ?? '').toLowerCase()
    return sub === 'float' ? 'float' : 'double'
  }

  if (SCALAR_TYPES[lower] !== undefined) return SCALAR_TYPES[lower]

  // An unknown category is reported as-is rather than swallowed: a translator
  // that sees `Foo` knows to look, whereas `object` would be a silent lie.
  const name = objectPathToName(pinType.subcategory_object ?? pinType.subcategory) || category
  return name
}

/**
 * Turn a projection pin type into one readable Unreal type string.
 *
 * @param {PinType|undefined|null} pinType
 * @returns {string} A type usable in C++ (`int32`, `TArray<Actor*>`, ...), or
 *   `unknown` when the pin carries no type information at all.
 */
export function normalizePinType(pinType) {
  if (pinType === undefined || pinType === null) return 'unknown'

  const container = String(pinType.container_type ?? 'none').toLowerCase()
  const inner = normalizeTerminal(pinType)

  if (container === 'array') return `TArray<${inner}>`
  if (container === 'set') return `TSet<${inner}>`
  if (container === 'map') {
    const value = pinType.value_type === undefined || pinType.value_type === null
      ? 'unknown'
      : normalizeTerminal(/** @type {PinType} */ (pinType.value_type))
    return `TMap<${inner}, ${value}>`
  }
  return inner
}

/**
 * Whether a pin is an execution pin. Execution pins carry no data and are the
 * edges the flow derivation follows.
 * @param {PinType|undefined|null} pinType
 * @returns {boolean}
 */
export function isExecPin(pinType) {
  return pinType !== undefined && pinType !== null && String(pinType.category).toLowerCase() === 'exec'
}

/**
 * Whether a pin carries no user-meaningful value and should be dropped from a
 * translation-oriented node listing: the implicit `self` target of a member
 * call, and the delegate payload pins that only exist for `Add`/`Bind` wiring.
 * @param {import('./types.js').Pin} pin
 * @returns {boolean}
 */
export function isNoisePin(pin) {
  const category = String(pin.pin_type?.category ?? '').toLowerCase()
  if (category === 'delegate') return true
  if (category === 'exec') return false
  // `self` is present on nearly every call node and is implied by the owning
  // object; keeping it inflates every node line without adding information.
  if (pin.name === 'self') return true
  // The generated `__WorldContext` parameter of a pure Blueprint function.
  if (pin.name === '__WorldContext') return true
  return false
}

/**
 * A compact default value, or `undefined` when the pin has none worth showing.
 *
 * The projection reports both the saved default and the schema-generated
 * default. Only the saved one is a decision the blueprint author made; the
 * generated one is what the compiler would fill anyway, so it is noise.
 *
 * @param {import('./types.js').Pin} pin
 * @returns {string|undefined}
 */
export function pinDefaultValue(pin) {
  const raw = typeof pin.default_value === 'string' ? pin.default_value : ''
  if (raw.length > 0) {
    const trimmed = raw.trim()
    if (trimmed.length === 0) return undefined
    // An empty string default on a String pin is real information but the
    // quotes already say it; keep it short.
    return trimmed.length > 120 ? `${trimmed.slice(0, 117)}...` : trimmed
  }
  if (typeof pin.default_object === 'string' && pin.default_object.length > 0) {
    return pin.default_object
  }
  if (pin.default_text_value !== undefined && pin.default_text_value !== null) {
    const source = String(pin.default_text_value.source ?? '')
    if (source.length > 0) return source
  }
  return undefined
}

/**
 * Classify a pin for grouped display: `exec`, `input`, or `output`.
 * @param {import('./types.js').Pin} pin
 * @param {boolean} includeInheritedPins Unused today; kept so the signature does
 *   not change when inherited-pin filtering arrives.
 * @returns {'exec'|'input'|'output'}
 */
export function pinRole(pin, includeInheritedPins) {
  void includeInheritedPins
  if (isExecPin(pin.pin_type)) return 'exec'
  return pin.direction === 'output' ? 'output' : 'input'
}
