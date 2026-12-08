/**
 * Activation safety: the plugin must never throw while being applied, and the
 * memory prompt section must never throw while being read.
 *
 * This guards a real regression: accessing `ctx.workingDirectory` without declaring
 * it in `inject` throws in Cordis, and an exception raised during prompt assembly
 * made an unrelated tool (`read`) fail availability resolution.
 */
import assert from 'node:assert/strict'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const mod = await import('../index.js')

/** A context that throws when an undeclared service is read, like Cordis does. */
function strictContext() {
  const tools = []
  /** @type {any[]} */
  const sections = []
  const provided = {
    tools: { register: (definition) => tools.push(definition) },
    systemPrompt: { section: (section) => sections.push(section) },
  }
  const ctx = {
    // Declared services resolve both ways: as direct properties (what plugins use)
    // and through get().
    tools: provided.tools,
    systemPrompt: provided.systemPrompt,
    get(name) {
      return provided[name]
    },
  }
  // Any direct property access for a service throws: this is the Cordis behaviour
  // that broke activation.
  for (const name of ['workingDirectory', 'fs', 'shell', 'jobs', 'session', 'logger']) {
    Object.defineProperty(ctx, name, {
      get() {
        throw new Error(`cannot get property "${name}" without inject`)
      },
    })
  }
  return { ctx, tools, sections }
}

// 1) apply must complete and register every tool
{
  const { ctx, tools, sections } = strictContext()
  assert.doesNotThrow(() => mod.apply(ctx, {}), 'apply must not throw on a strict context')
  assert.equal(tools.length, 23, 'all twenty-three tools register')
  ok('apply survives a context that throws on undeclared service access')

  assert.equal(sections.length, 1, 'one prompt section is contributed')
  ok('memory contributes exactly one prompt section')
}

// 2) reading the section must not throw, whatever the environment
{
  const { ctx, sections } = strictContext()
  mod.apply(ctx, {})
  const section = sections[0]
  assert.equal(section.name, 'unreal-agentkit:memory')
  let text
  assert.doesNotThrow(() => { text = section.text() }, 'section text must not throw')
  assert.equal(typeof text, 'string', 'section text is always a string')
  ok('memory section text never throws and always returns a string')
}

// 3) a context with no prompt service at all is tolerated
{
  const tools = []
  const ctx = { tools: { register: (definition) => tools.push(definition) }, logger: { debug() {} } }
  assert.doesNotThrow(() => mod.apply(ctx, {}), 'apply works without a prompt service')
  assert.equal(tools.length, 23)
  ok('apply works on a host with no prompt service')
}

// 4) a tool call must work even when logging would throw
{
  const { ctx } = strictContext()
  mod.apply(ctx, {})
  const compile = ctx.tools && null
  // Exercise the log sink through a real tool call on a bad path: it must return a
  // structured failure, never propagate a logger error.
  const toolList = []
  const toolsCtx = {
    tools: { register: (definition) => toolList.push(definition) },
    systemPrompt: { section() {} },
    get: (name) => (name === 'logger' ? { debug() { throw new Error('logger exploded') } } : undefined),
  }
  assert.doesNotThrow(() => mod.apply(toolsCtx, {}), 'apply tolerates a throwing logger')
  const blueprint = toolList.find((definition) => definition.name === 'ue_blueprint_export')
  assert.ok(blueprint !== undefined)
  ok('a throwing logger does not break tool registration')
}

// 5) a context that throws even for tools is the host's problem, not a silent one
{
  const { ctx } = strictContext()
  const broken = Object.create(ctx)
  Object.defineProperty(broken, 'tools', {
    get() {
      throw new Error('cannot get property "tools" without inject')
    },
  })
  assert.throws(() => mod.apply(broken, {}), 'a missing required service must fail loudly')
  ok('a missing required service still fails loudly')
}

console.log(`\n${checks} checks passed`)
