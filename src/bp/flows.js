/**
 * Execution-flow derivation.
 *
 * This is the part the parser deliberately does not do: `uasset-inspection-wasm`
 * reports the *saved layout and wiring* of a Blueprint graph and stops there.
 * It never says "this runs after that". A translator, on the other hand, needs
 * the order, because a Blueprint is procedural and C++ is procedural.
 *
 * Execution is recovered from the exec pins alone. In an Unreal graph every
 * exec pin is a directed edge from an output pin (`then`, `then_0`, `Is Valid`,
 * `CastFailed`, `Completed`...) to an input pin (`execute`), and each output pin
 * may fan out while each input pin takes exactly one incoming edge. That makes
 * the exec subgraph a collection of directed chains with fan-out points:
 *
 * ```
 *   ReceiveBeginPlay ──> Branch ──then──> SetTimer ──> (end)
 *                         └──else──> PrintString ──> (end)
 * ```
 *
 * which is emitted as linear segments, one per branch arm:
 *
 * ```
 *   ["N1->N2", "N2.then->N3", "N2.else->N4"]
 * ```
 *
 * A segment that continues from a node already printed carries that origin in
 * its prefix (`N2.then->N3`), so no segment is ever ambiguous about where it
 * starts, and no node is printed twice inside a single segment.
 *
 * Reroute knots and comment nodes are layout, not behavior: they are spliced out
 * of both exec and data edges so a translator never sees them, and a chain that
 * passes through a knot reads as a direct connection.
 *
 * @module unreal-agentkit/src/bp/flows
 */

// @ts-check

import { classifyNode, execOutputPins, isLayoutOnly, className } from './node-kind.js'
import { isExecPin } from './pin-type.js'

/** Hard ceiling on a single chain, so a malformed cycle cannot hang the tool. */
const MAX_CHAIN_STEPS = 20_000

/**
 * A resolved graph, indexed for traversal.
 * @typedef {object} GraphIndex
 * @property {Map<string, import('./types.js').Node>} byPath
 * @property {Map<string, import('./types.js').Pin>} pinByKey `nodePath\u0000pinId` -> pin
 * @property {(nodePath: string|undefined) => string|null} resolveFromKnot
 * @property {Map<string, { pin: string, target: string }[]>} execOut
 * @property {Map<string, string[]>} execIn
 * @property {string[]} rootPaths
 * @property {Set<string>} excluded
 */

/**
 * @param {string|undefined} nodePath
 * @param {string|undefined} pinId
 * @returns {string}
 */
function pinKey(nodePath, pinId) {
  return `${nodePath ?? ''}\u0000${pinId ?? ''}`
}

/**
 * Index one graph so traversal is O(1) per hop.
 *
 * @param {import('./types.js').Graph} graph
 * @returns {GraphIndex}
 */
export function indexGraph(graph) {
  /** @type {Map<string, import('./types.js').Node>} */
  const byPath = new Map()
  /** @type {Map<string, import('./types.js').Pin>} */
  const pinByKey = new Map()

  const nodes = Array.isArray(graph.nodes) ? graph.nodes : []
  for (const node of nodes) {
    const path = node.object_path
    if (typeof path !== 'string' || path.length === 0) continue
    byPath.set(path, node)
    for (const pin of node.pins ?? []) {
      if (typeof pin.id === 'string') pinByKey.set(pinKey(path, pin.id), pin)
    }
  }

  // Layout-only nodes are spliced, never printed. A knot is transparent: an
  // edge into it continues out of its single output pin, so resolving "through"
  // a knot collapses an arbitrary chain of reroutes to one hop.
  /** @type {Set<string>} */
  const excluded = new Set()
  for (const [path, node] of byPath) {
    const { type } = classifyNode(node)
    if (isLayoutOnly(type)) excluded.add(path)
  }

  /**
   * Follow layout nodes forward until a printable node is reached.
   * @param {string|undefined} nodePath
   * @returns {string|null}
   */
  const resolveFromKnot = (nodePath) => {
    if (typeof nodePath !== 'string') return null
    let current = nodePath
    for (let hops = 0; hops < 64; hops += 1) {
      if (!excluded.has(current)) return current
      const node = byPath.get(current)
      if (node === undefined) return null
      // A reroute has exactly one in and one out; take the single output link.
      const outLinks = (node.pins ?? [])
        .filter((p) => p.direction === 'output')
        .flatMap((p) => p.linked_to ?? [])
      const next = outLinks[0]?.node_object_path
      if (typeof next !== 'string' || next === current) return null
      current = next
    }
    return null
  }

  /** @type {Map<string, { pin: string, target: string }[]>} */
  const execOut = new Map()
  /** @type {Map<string, string[]>} */
  const execIn = new Map()

  const links = Array.isArray(graph.links) ? graph.links : []
  for (const link of links) {
    const fromPath = link.from?.node_object_path
    const toPath = link.to?.node_object_path
    if (typeof fromPath !== 'string' || typeof toPath !== 'string') continue
    const fromPin = pinByKey.get(pinKey(fromPath, link.from?.pin_id))
    const toPin = pinByKey.get(pinKey(toPath, link.to?.pin_id))
    if (fromPin === undefined || toPin === undefined) continue
    if (!isExecPin(fromPin.pin_type) || !isExecPin(toPin.pin_type)) continue

    // Splice layout nodes on both ends so a chain never enters or leaves one.
    const realFrom = resolveFromKnot(fromPath)
    const realTo = resolveFromKnot(toPath)
    if (realFrom === null || realTo === null) continue
    if (realFrom === realTo) continue

    const list = execOut.get(realFrom) ?? []
    // `links[]` carries each connection once, but a spliced knot can produce
    // duplicates; dedupe on (pin, target).
    if (!list.some((entry) => entry.pin === fromPin.name && entry.target === realTo)) {
      list.push({ pin: String(fromPin.name ?? 'then'), target: realTo })
    }
    execOut.set(realFrom, list)

    const ins = execIn.get(realTo) ?? []
    if (!ins.includes(realFrom)) ins.push(realFrom)
    execIn.set(realTo, ins)
  }

  // A chain starts where execution has no incoming edge but does have an exit:
  // an event node, a bound component delegate, an async node's callback, or any
  // orphaned node whose entry edge was never saved.
  /** @type {string[]} */
  const rootPaths = []
  for (const [path, node] of byPath) {
    if (excluded.has(path)) continue
    const hasExecOut = (execOut.get(path) ?? []).length > 0
    if (!hasExecOut) continue
    if ((execIn.get(path) ?? []).length === 0) rootPaths.push(path)
  }

  return { byPath, pinByKey, resolveFromKnot, execOut, execIn, rootPaths, excluded }
}

/**
 * @typedef {object} DerivedFlow
 * @property {Map<string,string>} idByPath
 * @property {string[]} order Node paths, in assigned-id order.
 * @property {string[]} segments
 * @property {{ from: string, to: string }[]} dataFlows
 * @property {number} chainCount
 */

/**
 * Assign ids and derive every execution chain of one graph.
 *
 * Ids are `N1`, `N2`, ... in execution order: chain roots first, each chain
 * followed to its end, then any node never reached by an exec edge (a pure
 * function feeding a branch condition, a disconnected setter) in the graph's own
 * saved order. That ordering is stable across runs for the same asset, which is
 * what lets a caller diff two exports.
 *
 * @param {import('./types.js').Graph} graph
 * @param {GraphIndex} index
 * @returns {DerivedFlow}
 */
export function deriveFlows(graph, index) {
  void graph
  /** @type {Map<string, string>} */
  const idByPath = new Map()
  /** @type {string[]} */
  const order = []
  let nextId = 1

  /**
   * @param {string} path
   * @returns {string}
   */
  const assign = (path) => {
    const existing = idByPath.get(path)
    if (existing !== undefined) return existing
    const id = `N${nextId}`
    nextId += 1
    idByPath.set(path, id)
    order.push(path)
    return id
  }

  /** @type {string[]} */
  const segments = []
  /** @type {Set<string>} */
  const visited = new Set()

  /** @typedef {{ prefix: string|null, path: string }} Task */
  /** @type {Task[]} */
  const tasks = index.rootPaths.map((path) => ({ prefix: null, path }))

  // Process breadth-first so every root's opening chain is numbered before any
  // branch arm, which keeps ids roughly reading order and therefore reviewable.
  let cursor = 0
  while (cursor < tasks.length) {
    const task = /** @type {Task} */ (tasks[cursor])
    cursor += 1
    if (visited.has(task.path)) continue

    /** @type {string[]} */
    const chain = []
    let current = task.path
    let steps = 0
    while (steps < MAX_CHAIN_STEPS && !visited.has(current)) {
      steps += 1
      visited.add(current)
      chain.push(assign(current))

      const outs = index.execOut.get(current) ?? []
      const live = outs.filter((edge) => {
        if (visited.has(edge.target)) return false
        const node = index.byPath.get(edge.target)
        return node !== undefined
      })

      if (live.length === 0) break
      if (live.length === 1) {
        const only = /** @type {{ pin: string, target: string }} */ (live[0])
        current = only.target
        continue
      }
      // Fan-out: this chain ends at the fork, and each arm becomes its own
      // segment prefixed with the pin that reaches it.
      for (const edge of live) {
        tasks.push({ prefix: `${idByPath.get(current)}.${edge.pin}`, path: edge.target })
      }
      break
    }

    if (chain.length > 0) {
      const body = chain.join('->')
      segments.push(task.prefix === null ? body : `${task.prefix}->${body}`)
    }
  }

  // Anything with exec pins that no root reached — a cycle with no entry, or a
  // node whose wire was dropped — still gets an id so data flows can name it.
  for (const [path, node] of index.byPath) {
    if (index.excluded.has(path) || visited.has(path)) continue
    const hasExec = (index.execOut.get(path) ?? []).length > 0 || (index.execIn.get(path) ?? []).length > 0
    if (!hasExec) continue
    visited.add(path)
    assign(path)
    segments.push(assign(path))
    void node
  }

  // Finally every remaining printable node (pure functions, variable reads) is
  // numbered in saved order so the node table is complete.
  for (const [path] of index.byPath) {
    if (index.excluded.has(path) || idByPath.has(path)) continue
    assign(path)
  }

  const dataFlows = deriveDataFlows(index, idByPath)
  return { idByPath, order, segments: dedupeSegments(segments), dataFlows, chainCount: segments.length }
}

/**
 * Collapse a spliced knot's duplicate segments while preserving order.
 * @param {string[]} segments
 * @returns {string[]}
 */
function dedupeSegments(segments) {
  /** @type {string[]} */
  const out = []
  /** @type {Set<string>} */
  const seen = new Set()
  for (const segment of segments) {
    if (seen.has(segment)) continue
    seen.add(segment)
    out.push(segment)
  }
  return out
}

/**
 * Every non-execution value edge between two printable nodes.
 *
 * Both endpoints must exist in the id table: a data edge that reaches a node we
 * did not export would produce a dangling reference the translator cannot
 * follow, so it is dropped rather than emitted half-valid.
 *
 * @param {GraphIndex} index
 * @param {Map<string,string>} idByPath
 * @returns {{ from: string, to: string }[]}
 */
function deriveDataFlows(index, idByPath) {
  /** @type {{ from: string, to: string }[]} */
  const flows = []
  /** @type {Set<string>} */
  const seen = new Set()

  for (const [nodePath, node] of index.byPath) {
    if (index.excluded.has(nodePath)) continue
    const nodeId = idByPath.get(nodePath)
    if (nodeId === undefined) continue

    for (const pin of node.pins ?? []) {
      if (pin.direction !== 'output') continue
      if (isExecPin(pin.pin_type)) continue
      const outPinName = typeof pin.name === 'string' ? pin.name : '?'
      for (const link of pin.linked_to ?? []) {
        const targetPath = index.resolveFromKnot(link.node_object_path)
        if (targetPath === null) continue
        const targetId = idByPath.get(targetPath)
        if (targetId === undefined) continue
        const targetPin = index.pinByKey.get(pinKey(targetPath, link.pin_id))
        if (targetPin === undefined) continue
        if (isExecPin(targetPin.pin_type)) continue
        const inPinName = typeof targetPin.name === 'string' ? targetPin.name : '?'

        const from = `${nodeId}.${outPinName}`
        const to = `${targetId}.${inPinName}`
        const key = `${from}\u0000${to}`
        if (seen.has(key)) continue
        seen.add(key)
        flows.push({ from, to })
      }
    }
  }
  return flows
}

/**
 * A compact per-graph overview for `summarizeOnly`.
 *
 * @param {import('./types.js').Graph} graph
 * @param {GraphIndex} index
 * @param {DerivedFlow} derived
 * @param {(node: import('./types.js').Node) => { type: string, name: string }} classify
 * @returns {{
 *   name: string, kind: string, nodeCount: number, execChainCount: number,
 *   entryPoints: string[], calledFunctions: string[]
 * }}
 */
export function summarizeGraph(graph, index, derived, classify) {
  /** @type {string[]} */
  const entryPoints = []
  /** @type {string[]} */
  const calledFunctions = []
  /** @type {Set<string>} */
  const seenCalls = new Set()
  let nodeCount = 0

  for (const [path, node] of index.byPath) {
    if (index.excluded.has(path)) continue
    nodeCount += 1
    const { type, name } = classify(node)

    if (type === 'event' || type === 'custom_event' || type === 'component_event'
      || type === 'actor_event' || type === 'input_event' || type === 'enhanced_input'
      || type === 'function_entry' || type === 'async') {
      entryPoints.push(name)
    }
    if (type === 'call' || type === 'call_parent' || type === 'call_delegate' || type === 'async') {
      // `K2Node_CallFunction` titles carry the UFunction name, which is exactly
      // what a translator maps onto a C++ method.
      const resolved = name
      if (resolved.length > 0 && !seenCalls.has(resolved)) {
        seenCalls.add(resolved)
        calledFunctions.push(resolved)
      }
    }
  }

  return {
    name: typeof graph.name === 'string' && graph.name.length > 0 ? graph.name : 'graph',
    kind: graphKind(graph),
    nodeCount,
    execChainCount: derived.segments.length,
    entryPoints,
    calledFunctions,
  }
}

/**
 * Classify a graph by its name and contents.
 *
 * Unreal's public graph names (`EventGraph`, `UserConstructionScript`,
 * `AnimGraph`) are authoritative; a "function graph" is really any named graph
 * whose entry node is a `K2Node_FunctionEntry`, and a macro's own body is the
 * same shape with tunnels instead. Name alone cannot tell those apart, so the
 * entry node decides.
 *
 * @param {import('./types.js').Graph} graph
 * @returns {string}
 */
export function graphKind(graph) {
  const name = typeof graph.name === 'string' ? graph.name : ''
  if (/^EventGraph$/i.test(name)) return 'event'
  if (/^UserConstructionScript$/i.test(name)) return 'construction'
  if (/^AnimGraph$/i.test(name) || /^AnimGraphNode/i.test(name)) return 'animation'
  if (/^Macro/i.test(name)) return 'macro'

  const nodes = Array.isArray(graph.nodes) ? graph.nodes : []
  const has = (suffix) => nodes.some((n) => String(n.class_path ?? '').endsWith(suffix))
  // A tunnel pair is how a collapsed graph or macro body communicates with its
  // outer graph.
  if (has('K2Node_Tunnel')) return 'macro'
  if (has('K2Node_FunctionEntry') || has('K2Node_FunctionResult')) return 'function'
  if (/^Function/i.test(name)) return 'function'
  return 'other'
}

/**
 * Whether a node is one of the execution entry kinds, for the markdown renderer.
 * @param {import('./types.js').Node} node
 * @returns {string}
 */
export function nodeClassShortName(node) {
  return className(node)
}
