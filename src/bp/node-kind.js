/**
 * Node classification and naming.
 *
 * The projection reports a node as a `class_path` plus a raw `title`, and both
 * are hostile to translation:
 *
 * - `class_path` is `/Script/BlueprintGraph.K2Node_IfThenElse` — the translator
 *   wants `branch`.
 * - `title` is often just the class name again (`K2Node_DynamicCast`,
 *   `K2Node_ExecutionSequence`), while the information that matters lives in a
 *   *property* (`TargetType`, `MacroGraphReference`, `TimelineName`).
 *
 * So every node gets two independent answers: a `type` from the class, and a
 * `name` from whichever source actually carries it. A node whose name cannot be
 * recovered keeps its title rather than inventing one.
 *
 * @module unreal-agentkit/src/bp/node-kind
 */

// @ts-check

import { objectPathToName } from './asset-path.js'
import { isExecPin, normalizePinType } from './pin-type.js'

/**
 * Class short name -> n2c node type.
 *
 * A single table rather than a chain of regexes so that adding support for a
 * node class is one line and the whole vocabulary is auditable at once.
 * @type {Readonly<Record<string, string>>}
 */
const TYPE_BY_CLASS = Object.freeze({
  // Control flow
  K2Node_IfThenElse: 'branch',
  K2Node_ExecutionSequence: 'sequence',
  K2Node_MultiGate: 'multi_gate',
  K2Node_SwitchInteger: 'switch',
  K2Node_SwitchEnum: 'switch',
  K2Node_SwitchString: 'switch',
  K2Node_SwitchName: 'switch',
  K2Node_Select: 'select',
  K2Node_Gate: 'gate',

  // Terminal call nodes
  K2Node_CallFunction: 'call',
  K2Node_CallArrayFunction: 'call',
  K2Node_CallParentFunction: 'call_parent',
  K2Node_CallMaterialParameterCollectionFunction: 'call',
  K2Node_CommutativeAssociativeBinaryOperator: 'call',
  K2Node_PromotableOperator: 'call',
  K2Node_Message: 'call',
  K2Node_CallDelegate: 'call_delegate',
  K2Node_CallArrayFunctionNoReturn: 'call',

  // Entry points
  K2Node_Event: 'event',
  K2Node_CustomEvent: 'custom_event',
  K2Node_ComponentBoundEvent: 'component_event',
  K2Node_ActorBoundEvent: 'actor_event',
  K2Node_InputKey: 'input_event',
  K2Node_InputAction: 'input_event',
  K2Node_InputAxisEvent: 'input_event',
  K2Node_InputAxisKeyValue: 'call',
  K2Node_InputTouch: 'input_event',
  K2Node_EnhancedInputAction: 'enhanced_input',
  K2Node_FunctionEntry: 'function_entry',
  K2Node_FunctionResult: 'function_result',
  K2Node_Tunnel: 'tunnel',

  // Variables and member access
  K2Node_VariableGet: 'variable_get',
  K2Node_VariableSet: 'variable_set',
  K2Node_VariableSetRef: 'variable_set_ref',
  K2Node_Self: 'self',
  K2Node_TemporaryVariable: 'temp_variable',
  K2Node_AssignmentStatement: 'assign',
  K2Node_StructMemberGet: 'struct_get',
  K2Node_StructMemberSet: 'struct_set',
  K2Node_BreakStruct: 'struct_break',
  K2Node_MakeStruct: 'struct_make',
  K2Node_SetFieldsInStruct: 'struct_set_fields',
  K2Node_MakeArray: 'array_make',
  K2Node_MakeSet: 'set_make',
  K2Node_MakeMap: 'map_make',
  K2Node_GetArrayItem: 'array_get',
  K2Node_GetEnumeratorName: 'enum_name',
  K2Node_GetEnumeratorNameAsString: 'enum_name',

  // Type changes
  K2Node_DynamicCast: 'cast',
  K2Node_ClassDynamicCast: 'cast',
  K2Node_CastByteToEnum: 'cast',
  K2Node_EnumEquality: 'compare',
  K2Node_EnumInequality: 'compare',
  K2Node_EnumLiteral: 'enum_literal',

  // Structural
  K2Node_MacroInstance: 'macro',
  K2Node_Composite: 'composite',
  K2Node_EditablePinBase: 'pin_base',
  K2Node_Knot: 'knot',
  EdGraphNode_Comment: 'comment',
  K2Node_Timeline: 'timeline',
  K2Node_AsyncAction: 'async',
  K2Node_BaseAsyncTask: 'async',
  K2Node_LatentGameplayTaskCall: 'async',

  // Delegates
  K2Node_AddDelegate: 'delegate_bind',
  K2Node_AssignDelegate: 'delegate_bind',
  K2Node_RemoveDelegate: 'delegate_unbind',
  K2Node_ClearDelegate: 'delegate_clear',
  K2Node_CreateDelegate: 'delegate_create',

  // Assets, widgets, spawning
  K2Node_SpawnActorFromClass: 'spawn_actor',
  K2Node_GenericCreateObject: 'create_object',
  K2Node_AddComponent: 'add_component',
  K2Node_AddComponentByClass: 'add_component',
  K2Node_CreateWidget: 'create_widget',
  K2Node_ConstructObjectFromClass: 'create_object',
  K2Node_LoadAsset: 'load_asset',
  K2Node_ConvertAsset: 'convert_asset',
  K2Node_GetDataTableRow: 'data_table_row',
  K2Node_GetDataTableRowFromName: 'data_table_row',

  // Misc leaf nodes
  K2Node_EaseFunction: 'ease',
  K2Node_PlayAnimation: 'play_animation',
  K2Node_FormatText: 'format_text',
  K2Node_JsonSerialize: 'json',
  K2Node_JsonDeserialize: 'json',
  K2Node_GetSubsystem: 'get_subsystem',
  K2Node_GetEditorSubsystem: 'get_subsystem',
  K2Node_GetEditorProperty: 'editor_property',
  K2Node_SetEditorProperty: 'editor_property',
})

/**
 * Standard engine macros whose semantics a translator must recognize by name
 * instead of treating them as opaque callbacks.
 * @type {Readonly<Record<string,string>>}
 */
const MACRO_TYPE = Object.freeze({
  ForLoop: 'loop',
  ForLoopWithBreak: 'loop',
  ForEachLoop: 'loop',
  ForEachLoopWithBreak: 'loop',
  WhileLoop: 'loop',
  DoOnce: 'do_once',
  DoOnceMultiInput: 'do_once',
  DoN: 'do_n',
  FlipFlop: 'flip_flop',
  Gate: 'gate',
  IsValid: 'is_valid',
  CompareInt: 'compare',
  CompareFloat: 'compare',
  CompareBool: 'compare',
  CompareName: 'compare',
  CompareString: 'compare',
  CompareObject: 'compare',
  CompareRotator: 'compare',
  CompareVector: 'compare',
  CompareTransform: 'compare',
  CompareByte: 'compare',
  CompareDateTime: 'compare',
  CompareTimespan: 'compare',
  IncrementInt: 'math',
  DecrementInt: 'math',
  NegateFloat: 'math',
  SetTimer: 'timer',
  ClearTimer: 'timer',
  SetTimerForNextTick: 'timer',
  Delay: 'delay',
  RetriggerableDelay: 'delay',
  AppendArray: 'array_op',
  Shuffle: 'array_op',
})

/**
 * Node types that terminate an execution chain's data but carry no exec pins at
 * all. They are still exported (they appear in data flows) but never start or
 * continue a chain.
 * @type {ReadonlySet<string>}
 */
const PURE_TYPES = new Set([
  'variable_get',
  'call',
  'compare',
  'math',
  'cast',
  'struct_break',
  'struct_make',
  'struct_get',
  'array_get',
  'array_make',
  'select',
  'enum_name',
  'knot',
  'self',
  'enum_literal',
  'format_text',
  'delegate_create',
])

/**
 * @param {import('./types.js').Node} node
 * @returns {string}
 */
export function className(node) {
  const full = typeof node.class_path === 'string' ? node.class_path : ''
  if (full.length === 0) return ''
  return full.slice(full.lastIndexOf('.') + 1)
}

/**
 * Read one decoded `FProperty` off a node by name.
 * @param {import('./types.js').Node} node
 * @param {string} name
 * @returns {import('./types.js').InspectionProperty|undefined}
 */
export function readProperty(node, name) {
  const list = node.properties
  if (!Array.isArray(list)) return undefined
  return list.find((p) => p !== null && typeof p === 'object' && p.name === name)
}

/**
 * Read a nested struct property: `FunctionReference` -> `MemberName`.
 * @param {import('./types.js').Node} node
 * @param {string} outer
 * @param {string} inner
 * @returns {string|undefined}
 */
function readNested(node, outer, inner) {
  const parent = readProperty(node, outer)
  const list = parent?.properties
  if (!Array.isArray(list)) return undefined
  const found = list.find((p) => p !== null && typeof p === 'object' && p.name === inner)
  const value = found?.value
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * The macro graph path of a `K2Node_MacroInstance`, e.g.
 * `/Engine/EditorBlueprintResources/StandardMacros.StandardMacros.ForLoop`.
 * @param {import('./types.js').Node} node
 * @returns {string|undefined}
 */
export function macroGraphPath(node) {
  const direct = readNested(node, 'MacroGraphReference', 'MacroGraph')
  if (direct !== undefined) return direct
  // Older layouts store the reference flat on the node.
  const flat = readProperty(node, 'MacroGraph')
  return typeof flat?.value === 'string' && flat.value.length > 0 ? flat.value : undefined
}

/**
 * The short macro name, e.g. `ForLoop` or a user macro's `SM_get transform`.
 * @param {import('./types.js').Node} node
 * @returns {string|undefined}
 */
export function macroName(node) {
  const path = macroGraphPath(node)
  if (path === undefined) return undefined
  const dot = path.lastIndexOf('.')
  return dot >= 0 ? path.slice(dot + 1) : path.slice(path.lastIndexOf('/') + 1)
}

/**
 * Whether the macro graph lives in the engine's standard macro library, which
 * is what makes `MACRO_TYPE` applicable.
 * @param {string|undefined} path
 * @returns {boolean}
 */
function isStandardMacro(path) {
  return typeof path === 'string' && /StandardMacros/i.test(path)
}

/**
 * The cast target class of `K2Node_DynamicCast`, without the `_C` suffix.
 * @param {import('./types.js').Node} node
 * @returns {string|undefined}
 */
function castTarget(node) {
  const raw = readProperty(node, 'TargetType')?.value
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  return objectPathToName(raw)
}

/**
 * The timeline asset name of `K2Node_Timeline`.
 * @param {import('./types.js').Node} node
 * @returns {string|undefined}
 */
function timelineName(node) {
  const raw = readProperty(node, 'TimelineName')?.value
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined
}

/**
 * The function name a call node invokes, from `FunctionReference.MemberName` or
 * a `MemberReference`.
 * @param {import('./types.js').Node} node
 * @returns {string|undefined}
 */
function calledFunctionName(node) {
  const nested = readNested(node, 'FunctionReference', 'MemberName')
  if (nested !== undefined) return nested
  const direct = readProperty(node, 'MemberReference')?.value
  if (typeof direct === 'string' && direct.length > 0) return direct
  return undefined
}

/**
 * The bound graph name of a collapsed `K2Node_Composite`.
 * @param {import('./types.js').Node} node
 * @returns {string|undefined}
 */
function compositeGraphName(node) {
  const raw = readProperty(node, 'BoundGraph')?.value
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  const dot = raw.lastIndexOf('.')
  return dot >= 0 ? raw.slice(dot + 1) : undefined
}

/**
 * Whether a title is merely the node's own class name, and therefore carries no
 * information about what the node does.
 * @param {string} title
 * @param {string} classShortName
 * @returns {boolean}
 */
function titleIsClassName(title, classShortName) {
  if (title.length === 0) return true
  if (title === classShortName) return true
  // `K2Node_MacroInstance`, `EdGraphNode_Comment`, `AnimGraphNode_Root`
  return /^(K2Node_|EdGraphNode_|AnimGraphNode_|NiagaraOverviewNode)/.test(title)
}

/**
 * The user-visible name of an event node.
 *
 * Each event class stores its identity somewhere different, and none of them put
 * it in `title`:
 *
 * - `K2Node_CustomEvent` -> `CustomFunctionName` (`Abandon Drone`)
 * - `K2Node_InputKey`    -> `InputKey.KeyName` (`One`)
 * - `K2Node_EnhancedInputAction` -> `InputAction` (`/Game/.../IA_DroneLook`)
 * - `K2Node_ComponentBoundEvent` -> the delegate name on the delegate pin
 * - `K2Node_Event`       -> `title` already holds `ReceiveTick`
 *
 * @param {import('./types.js').Node} node
 * @param {string} classNameShort
 * @returns {string|undefined}
 */
function eventName(node, classNameShort) {
  const readString = (name) => {
    const value = readProperty(node, name)?.value
    return typeof value === 'string' && value.length > 0 ? value : undefined
  }

  if (classNameShort === 'K2Node_CustomEvent') {
    return readString('CustomFunctionName')
  }
  if (classNameShort === 'K2Node_InputKey' || classNameShort === 'K2Node_InputAxisKeyValue') {
    return readNested(node, 'InputKey', 'KeyName')
      ?? readNested(node, 'InputAxisKey', 'KeyName')
      ?? readString('InputKey')
  }
  if (classNameShort === 'K2Node_EnhancedInputAction') {
    const action = readString('InputAction')
    if (action === undefined) return undefined
    return objectPathToName(action)
  }
  if (classNameShort === 'K2Node_ComponentBoundEvent' || classNameShort === 'K2Node_ActorBoundEvent') {
    // The bound delegate is a pin, and its member reference names the component
    // property whose delegate fired.
    const delegatePin = (node.pins ?? []).find(
      (p) => String(p.pin_type?.category ?? '').toLowerCase() === 'delegate',
    )
    const member = delegatePin?.pin_type?.member_reference?.name
    if (typeof member === 'string' && member.length > 0) {
      // `BndEvt__BP_X_StaticMesh_K2Node_ComponentBoundEvent_2_ComponentBeginOverlapSignature__DelegateSignature`
      const cleaned = member.replace(/^BndEvt__/, '').replace(/__DelegateSignature$/, '')
      const trimmed = cleaned.split('_K2Node_').pop() ?? cleaned
      return trimmed.length > 0 ? trimmed : undefined
    }
  }
  return undefined
}

/**
 * Classify one node: its n2c `type` and its human-facing `name`.
 *
 * @param {import('./types.js').Node} node
 * @returns {{ type: string, name: string, isPure: boolean }}
 */
export function classifyNode(node) {
  const cls = className(node)
  let type = TYPE_BY_CLASS[cls] ?? 'other'
  const title = typeof node.title === 'string' ? node.title.trim() : ''

  // A macro's real identity is its macro graph, and the standard library macros
  // (ForLoop, Gate, IsValid...) are control flow, not opaque calls.
  let name = title
  const event = eventName(node, cls)
  if (event !== undefined) {
    name = event
  } else if (cls === 'K2Node_MacroInstance') {
    const path = macroGraphPath(node)
    const macro = macroName(node)
    if (macro !== undefined) {
      name = macro
      if (isStandardMacro(path)) {
        type = MACRO_TYPE[macro] ?? 'macro'
      } else {
        type = 'macro'
      }
    }
  } else if (cls === 'K2Node_DynamicCast' || cls === 'K2Node_ClassDynamicCast') {
    const target = castTarget(node)
    name = target !== undefined ? `Cast<${target}>` : 'Cast'
  } else if (cls === 'K2Node_Composite') {
    name = compositeGraphName(node) ?? 'Composite'
  } else if (cls === 'K2Node_Timeline') {
    const timeline = timelineName(node)
    name = timeline !== undefined ? `Timeline:${timeline}` : 'Timeline'
  } else if (cls === 'K2Node_ExecutionSequence') {
    name = 'Sequence'
  } else if (cls === 'K2Node_IfThenElse') {
    name = 'Branch'
  } else if (cls.startsWith('K2Node_Switch')) {
    name = cls.replace(/^K2Node_Switch/, 'Switch')
  } else if (cls === 'K2Node_Select') {
    name = 'Select'
  } else if (cls === 'K2Node_BreakStruct' || cls === 'K2Node_MakeStruct') {
    const structPin = node.pins?.find((p) => {
      const category = String(p.pin_type?.category ?? '').toLowerCase()
      return category === 'struct' && p.pin_type?.subcategory_object !== undefined
    })
    const structName = objectPathToName(structPin?.pin_type?.subcategory_object)
    name = structName.length > 0 ? `${cls === 'K2Node_MakeStruct' ? 'Make' : 'Break'}${structName}` : cls
  } else if (cls === 'K2Node_Knot') {
    name = 'Reroute'
  } else if (cls === 'K2Node_FunctionEntry') {
    name = title.length > 0 && !titleIsClassName(title, cls) ? title : 'Entry'
  } else if (cls === 'K2Node_FunctionResult') {
    name = title.length > 0 && !titleIsClassName(title, cls) ? title : 'Return'
  } else if (titleIsClassName(title, cls)) {
    // Fall back to the property that names the member, then the class itself.
    const member = calledFunctionName(node)
    name = member ?? (cls.length > 0 ? cls.replace(/^K2Node_/, '') : 'node')
  }

  // `K2Node_PromotableOperator` titles read `Add_IntInt`; the readable form is
  // `Add`, with the operand types already on the pins.
  if (cls === 'K2Node_PromotableOperator' && typeof node.title === 'string') {
    const op = node.title.split('_')[0]
    if (op.length > 0) name = op
  }

  const isPure = PURE_TYPES.has(type) || !nodeHasExecPins(node)
  return { type, name: name.length > 0 ? name : 'node', isPure }
}

/**
 * Whether a node exposes at least one execution pin.
 * @param {import('./types.js').Node} node
 * @returns {boolean}
 */
export function nodeHasExecPins(node) {
  const pins = node.pins
  if (!Array.isArray(pins)) return false
  return pins.some((p) => isExecPin(p.pin_type))
}

/**
 * Execution input pins, in declared order.
 * @param {import('./types.js').Node} node
 * @returns {import('./types.js').Pin[]}
 */
export function execInputPins(node) {
  return (node.pins ?? []).filter((p) => isExecPin(p.pin_type) && p.direction !== 'output')
}

/**
 * Execution output pins, in the order the schema declares them.
 *
 * `source_index` is the schema's own ordering, so it is preferred; the numeric
 * suffix of `then_0`/`then_1` is the fallback for sequences whose indexes tie.
 *
 * @param {import('./types.js').Node} node
 * @returns {import('./types.js').Pin[]}
 */
export function execOutputPins(node) {
  const outs = (node.pins ?? []).filter((p) => isExecPin(p.pin_type) && p.direction === 'output')
  return [...outs].sort((a, b) => {
    const ai = typeof a.source_index === 'number' ? a.source_index : 0
    const bi = typeof b.source_index === 'number' ? b.source_index : 0
    if (ai !== bi) return ai - bi
    const an = numericSuffix(a.name)
    const bn = numericSuffix(b.name)
    return an - bn
  })
}

/**
 * @param {string|undefined} name
 * @returns {number}
 */
function numericSuffix(name) {
  if (typeof name !== 'string') return Number.MAX_SAFE_INTEGER
  const match = /(\d+)$/.exec(name)
  return match === null ? Number.MAX_SAFE_INTEGER : Number(match[1])
}

/**
 * Whether a node type represents an execution entry point: the head of a chain
 * rather than something reached by an exec wire.
 * @param {string} type
 * @returns {boolean}
 */
export function isEntryType(type) {
  return type === 'event'
    || type === 'custom_event'
    || type === 'component_event'
    || type === 'actor_event'
    || type === 'input_event'
    || type === 'enhanced_input'
    || type === 'function_entry'
    || type === 'async'
}

/**
 * Whether a node should be excluded from the exported graph entirely.
 *
 * Comments and reroutes are pure layout: they contribute no behavior, and
 * keeping them would pad every node list with entries the translator must skip.
 * @param {string} type
 * @returns {boolean}
 */
export function isLayoutOnly(type) {
  return type === 'comment' || type === 'knot'
}

/**
 * A one-line pin description for the compact `input_pins`/`output_pins` arrays:
 * `Name:Type` with `=default` appended when the author set one.
 *
 * @param {import('./types.js').Pin} pin
 * @param {string|undefined} defaultValue
 * @returns {string}
 */
export function describePin(pin, defaultValue) {
  const name = typeof pin.name === 'string' && pin.name.length > 0 ? pin.name : '?'
  const type = normalizePinType(pin.pin_type)
  const base = `${name}:${type}`
  return defaultValue === undefined ? base : `${base}=${defaultValue}`
}
