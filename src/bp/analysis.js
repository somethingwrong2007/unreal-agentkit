/**
 * Blueprint risk analysis: what will hurt if translated literally.
 *
 * Exporting a graph answers "what is in it". It does not answer "which parts are traps",
 * and a translator that copies a Blueprint's bad patterns into C++ has translated the
 * problem rather than fixing it. Rebuilding a widget inside Tick is wrong in Blueprint
 * *and* in C++; knowing that before writing the code is worth more than discovering it
 * after.
 *
 * Every rule here is derived from the exported structure alone — no editor, no project
 * conventions file. A rule reports a node and a reason, never a score, because a score
 * invites optimisation of the score.
 *
 * @module unreal-agentkit/src/bp/analysis
 */

// @ts-check

/** Node types whose presence in a per-frame chain is expensive. */
const HEAVY_IN_TICK = new Set([
  'spawn_actor',
  'create_widget',
  'cast',
  'other',
])

/** Executable node types that do real work (as opposed to pure data reads). */
const WORK_TYPES = new Set(['call', 'spawn_actor', 'create_widget', 'cast', 'other'])

/** A Tick chain longer than this is doing too much per frame. */
const TICK_CHAIN_WARN = 12

/** A BeginPlay chain longer than this is a candidate for splitting into functions. */
const BEGINPLAY_CHAIN_WARN = 40

/**
 * @typedef {object} Risk
 * @property {'high'|'medium'|'low'} severity
 * @property {string} rule
 * @property {string} [nodeId]
 * @property {string} [graph]
 * @property {string} title What the node or chain is, for a human.
 * @property {string} reason Why it is a risk.
 * @property {string} fix What to do differently in the translated code.
 */

/**
 * Analyse a normalized n2c document.
 *
 * @param {any} document The `n2c/v1` document (not the projection envelope).
 * @returns {{ risks: Risk[], chains: number, summary: string }}
 */
export function analyzeDocument(document) {
  /** @type {Risk[]} */
  const risks = []
  const graphs = Array.isArray(document?.graphs) ? document.graphs : []

  for (const graph of graphs) {
    const graphName = typeof graph?.name === 'string' ? graph.name : 'graph'
    const nodes = Array.isArray(graph?.nodes) ? graph.nodes : []
    const byId = new Map(nodes.map((/** @type {any} */ node) => [node.id, node]))
    const chains = parseChains(graph?.flows?.execution)

    // ── per-frame work ───────────────────────────────────────────────────────
    for (const chain of chains) {
      const ids = chain.split('->')
      const start = byId.get(ids[0])
      if (start === undefined) continue
      if (!isTickEntry(start)) continue

      if (ids.length > TICK_CHAIN_WARN) {
        risks.push({
          severity: 'high',
          rule: 'tick-chain-length',
          nodeId: String(start.id),
          graph: graphName,
          title: `${start.name} chain (${ids.length} nodes)`,
          reason: `This chain runs per frame and is ${ids.length} nodes long.`,
          fix: 'Move the per-frame body into a named function and early-out on the cheap conditions first; '
            + 'a long Tick chain is usually several unrelated concerns sharing one event.',
        })
      }

      for (const id of ids) {
        const node = byId.get(id)
        if (node === undefined) continue
        if (!HEAVY_IN_TICK.has(node.type)) continue
        risks.push({
          severity: node.type === 'cast' ? 'high' : 'medium',
          rule: 'tick-expensive-node',
          nodeId: String(node.id),
          graph: graphName,
          title: `${node.name} in ${start.name}`,
          reason: `A ${describeType(node.type)} runs every frame in this chain.`,
          fix: fixForType(node.type),
        })
      }
    }

    // ── BeginPlay bloat ──────────────────────────────────────────────────────
    for (const chain of chains) {
      const ids = chain.split('->')
      const start = byId.get(ids[0])
      if (start === undefined) continue
      if (!/beginplay|BeginPlay/i.test(String(start.name))) continue
      if (ids.length <= BEGINPLAY_CHAIN_WARN) continue
      risks.push({
        severity: 'medium',
        rule: 'beginplay-bloat',
        nodeId: String(start.id),
        graph: graphName,
        title: `${start.name} chain (${ids.length} nodes)`,
        reason: `Initialisation is ${ids.length} nodes in one chain.`,
        fix: 'Split into named functions per concern (components, input, UI, save state). One long BeginPlay chain '
          + 'cannot be reused, tested, or ordered reliably.',
      })
    }

    // ── repeated casts of one type ───────────────────────────────────────────
    /** @type {Map<string, any[]>} */
    const castsByTarget = new Map()
    for (const node of nodes) {
      if (node.type !== 'cast') continue
      const target = castTargetOf(String(node.name))
      const list = castsByTarget.get(target) ?? []
      list.push(node)
      castsByTarget.set(target, list)
    }
    for (const [target, list] of castsByTarget) {
      if (list.length < 2) continue
      risks.push({
        severity: 'medium',
        rule: 'repeated-cast',
        nodeId: String(list[0].id),
        graph: graphName,
        title: `Cast to ${target} × ${list.length}`,
        reason: 'The same cast is repeated; each one costs a type check at runtime.',
        fix: 'Cache the result once (a local in C++, a cached variable in Blueprint) and reuse it. '
          + 'In C++ prefer a typed member set in BeginPlay over a cast per use.',
      })
    }

    // ── duplicate work in one graph ──────────────────────────────────────────
    /** @type {Map<string, any[]>} */
    const callsByName = new Map()
    for (const node of nodes) {
      if (node.type !== 'call') continue
      const key = String(node.name)
      const list = callsByName.get(key) ?? []
      list.push(node)
      callsByName.set(key, list)
    }
    for (const [name, list] of callsByName) {
      if (list.length < 4) continue
      risks.push({
        severity: 'low',
        rule: 'repeated-call',
        nodeId: String(list[0].id),
        graph: graphName,
        title: `${name} × ${list.length}`,
        reason: 'The same function is called many times in one graph.',
        fix: `Consider a helper that wraps ${name} with the shared setup, so the translation has one place to change.`,
      })
    }

    // ── cycles in the execution flow ─────────────────────────────────────────
    const cycle = findCycle(chains)
    if (cycle !== null) {
      risks.push({
        severity: 'high',
        rule: 'execution-cycle',
        graph: graphName,
        title: `cycle: ${cycle.join(' -> ')}`,
        reason: 'The execution flow returns to a node it already visited without a loop node.',
        fix: 'This is usually a mis-wired loop or a re-entrant call. In C++ the equivalent is an unbounded '
          + 'recursion; add the loop explicitly and make the exit condition obvious.',
      })
    }
  }

  const summary = risks.length === 0
    ? `No structural risks found across ${graphs.length} graph(s).`
    : `${risks.length} risk(s) across ${graphs.length} graph(s) — `
      + `${risks.filter((risk) => risk.severity === 'high').length} high, `
      + `${risks.filter((risk) => risk.severity === 'medium').length} medium.`

  return { risks, chains: graphs.reduce((sum, graph) => sum + (Array.isArray(graph?.flows?.execution) ? graph.flows.execution.length : 0), 0), summary }
}

/**
 * Whether a node is a per-frame entry point.
 *
 * `Tick` and `ReceiveTick` are the usual names; an input action bound to a held key is
 * not per-frame in the same sense, so it is not included.
 *
 * @param {any} node
 * @returns {boolean}
 */
function isTickEntry(node) {
  const name = String(node?.name ?? '')
  return /^(?:Event\s+)?(?:Receive)?Tick$/i.test(name) || /Tick$/i.test(name) && /^(?:Event\s+)?Tick/i.test(name)
}

/**
 * @param {string[]|undefined} execution
 * @returns {string[]}
 */
function parseChains(execution) {
  if (!Array.isArray(execution)) return []
  return execution.filter((chain) => typeof chain === 'string' && chain.length > 0)
}

/**
 * The class a cast node targets, from its title (`Cast<APawn>` or `Cast To Pawn`).
 * @param {string} name
 * @returns {string}
 */
function castTargetOf(name) {
  const generic = /Cast\s*<\s*([^>]+)\s*>/.exec(name)
  if (generic !== null) return generic[1].trim()
  const plain = /Cast\s+(?:To\s+)?(\w+)/i.exec(name)
  return plain === null ? name : plain[1]
}

/**
 * @param {string} type
 * @returns {string}
 */
function describeType(type) {
  switch (type) {
    case 'cast': return 'cast'
    case 'spawn_actor': return 'spawn'
    case 'create_widget': return 'widget creation'
    default: return type
  }
}

/**
 * @param {string} type
 * @returns {string}
 */
function fixForType(type) {
  switch (type) {
    case 'cast':
      return 'Resolve the type once (cache it, or take it as a typed parameter) instead of casting every frame.'
    case 'spawn_actor':
      return 'Spawn once and pool the instance, or defer the spawn to an event that fires when it is needed.'
    case 'create_widget':
      return 'Create the widget once and toggle its visibility; creating UI per frame is a known hitch source.'
    default:
      return 'Move the work out of the per-frame path, or guard it behind a cheap condition that rarely passes.'
  }
}

/**
 * Find one execution cycle, if any.
 *
 * Each chain is a linear path, so a cycle appears when a path revisits a node. Cross
 * chain revisits are normal (two events can both call a shared function) and are not
 * flagged.
 *
 * @param {string[]} chains
 * @returns {string[]|null}
 */
function findCycle(chains) {
  for (const chain of chains) {
    const ids = chain.split('->')
    const seen = new Set()
    for (const id of ids) {
      if (seen.has(id)) return ids
      seen.add(id)
    }
  }
  return null
}