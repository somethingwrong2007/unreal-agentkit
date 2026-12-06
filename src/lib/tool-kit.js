/**
 * Minimal, self-contained tool definition kit.
 *
 * The plugin must load from a profile directory that cannot resolve the Host's
 * internal `@deepseek-ai/*` packages (they live under the dsh installation, not on
 * this drive), so it declares no Host imports. This module reproduces the small
 * part of `defineTool` this plugin actually needs: turn an author-style parameter
 * spec into raw JSON Schema, validate arguments, and hand the registry a
 * definition of the shape it expects.
 *
 * The spec dialect is the same one the Host uses: each property carries its own
 * `required: true`, and the compiler lifts those into the parent's `required`
 * array. Only the node kinds used by this plugin are supported; an unsupported
 * kind fails loudly at registration rather than producing a silent schema.
 *
 * @module unreal-agentkit/lib/tool-kit
 */

// @ts-check

/** Error naming the exact arguments a caller got wrong. */
export class ToolArgsError extends Error {
  /**
   * @param {string[]} violations
   */
  constructor(violations) {
    super(`invalid arguments: ${violations.join('; ')}`)
    this.name = 'ToolArgsError'
    this.code = 'INVALID_ARGS'
    this.violations = violations
  }
}

/**
 * Define one tool in the registry's expected shape.
 *
 * @param {object} options
 * @param {string} options.name
 * @param {string} options.description
 * @param {Record<string, any>} options.parameters Author-style parameter spec.
 * @param {{ schema: Record<string, any>, render: (args: any, value: any) => any[] }} options.output
 * @param {(args: any, exec: any) => Promise<any>} options.execute
 * @returns {any}
 */
export function defineTool(options) {
  const parameters = parameterSpecToJsonSchema(options.parameters)
  const outputSchema = specToJsonSchema(options.output.schema)

  return {
    name: options.name,
    description: options.description,
    parameters,
    output: {
      schema: outputSchema,
      render: options.output.render,
      // The Host does not read a `meta` key off the returned value. Card metadata comes from this
      // projection, called with the validated value; without it `ToolResultNode.meta` is always
      // undefined and a card can only ever show its pre-result state.
      ...(options.output.presentationMeta === undefined
        ? {}
        : { presentationMeta: options.output.presentationMeta }),
    },
    async execute(args, exec) {
      // Arguments arrive from a model, so a missing or mistyped field must fail
      // with a message the caller can act on, not a downstream TypeError.
      const violations = validate(parameters, args)
      if (violations.length > 0) throw new ToolArgsError(violations)
      const value = await options.execute(args, exec)

      // The Host validates a tool result against this schema and rejects the whole call with
      // "returned invalid output" when a returned key is not declared. That is a slow way to
      // learn, and the message names a path without the tool. With this flag on, the same check
      // runs here, where the tool is known — set it in tests so a drifted return is caught in
      // the suite instead of in the user's session.
      if (process.env.UE_CODE_PIPELINE_VALIDATE_OUTPUT === '1') {
        const outputViolations = validate(outputSchema, value, 'value')
        if (outputViolations.length > 0) {
          const error = new Error(
            `${options.name} returned a value its declared output schema does not allow: `
            + outputViolations.slice(0, 6).join('; '),
          )
          // @ts-expect-error coded error surfaced as a structured failure
          error.code = 'UE_OUTPUT_SCHEMA_MISMATCH'
          error.violations = outputViolations
          throw error
        }
      }

      return value
    },
  }
}

/**
 * Compile the implicit open parameter object (a bare property map) into raw JSON
 * Schema. Parameters carry no root node: the map itself is the object.
 *
 * @param {Record<string, any>} map
 * @returns {any}
 */
export function parameterSpecToJsonSchema(map) {
  if (map === null || typeof map !== 'object') throw new Error('parameter spec must be an object')
  /** @type {Record<string, any>} */
  const properties = {}
  /** @type {string[]} */
  const required = []
  for (const [name, child] of Object.entries(map)) {
    properties[name] = compileNode(child)
    if (child.required === true) required.push(name)
  }
  return { type: 'object', properties, ...(required.length > 0 ? { required } : {}) }
}

/**
 * Compile an author-style value spec into raw JSON Schema.
 *
 * @param {any} spec
 * @returns {any}
 */
export function specToJsonSchema(spec) {
  if (spec === null || typeof spec !== 'object') {
    throw new Error('schema spec must be an object')
  }
  return compileNode(spec)
}

/**
 * @param {any} spec
 * @returns {any}
 */
function compileNode(spec) {
  const type = spec.type
  switch (type) {
    case 'object': {
      const properties = {}
      /** @type {string[]} */
      const required = []
      const source = spec.properties ?? {}
      for (const [name, child] of Object.entries(source)) {
        const compiledChild = compileNode(/** @type {any} */ (child))
        properties[name] = compiledChild
        if (/** @type {any} */ (child).required === true) required.push(name)
      }
      /** @type {Record<string, any>} */
      const out = { type: 'object', properties }
      if (required.length > 0) out.required = required
      if (spec.additionalProperties !== undefined) out.additionalProperties = spec.additionalProperties
      if (typeof spec.description === 'string') out.description = spec.description
      return out
    }
    case 'array': {
      /** @type {Record<string, any>} */
      const out = { type: 'array' }
      if (spec.items !== undefined) out.items = compileNode(spec.items)
      if (typeof spec.description === 'string') out.description = spec.description
      return out
    }
    case 'string':
    case 'number':
    case 'integer':
    case 'boolean':
    case 'null': {
      /** @type {Record<string, any>} */
      const out = { type }
      if (Array.isArray(spec.enum)) out.enum = spec.enum
      if (typeof spec.description === 'string') out.description = spec.description
      return out
    }
    case 'json': {
      // Author-only "any JSON value" node: emit an empty schema, which accepts
      // anything and is valid JSON Schema on its own.
      /** @type {Record<string, any>} */
      const out = {}
      if (typeof spec.description === 'string') out.description = spec.description
      return out
    }
    default:
      throw new Error(`unsupported schema node type: ${String(type)}`)
  }
}

/**
 * Validate a value against the compiled schema subset this plugin emits.
 *
 * @param {any} schema
 * @param {any} value
 * @param {string} [path]
 * @returns {string[]} Path-qualified violations; empty means valid.
 */
export function validate(schema, value, path = '') {
  /** @type {string[]} */
  const violations = []
  const at = path.length === 0 ? 'arguments' : path

  // An empty schema accepts any value (the author `json` node).
  if (schema === undefined || schema === null || (schema.type === undefined && !Array.isArray(schema.enum))) {
    return violations
  }

  if (schema.type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      violations.push(`${at} must be an object`)
      return violations
    }
    for (const name of schema.required ?? []) {
      if (value[name] === undefined) violations.push(`${at}.${name} is required`)
    }
    for (const [name, child] of Object.entries(schema.properties ?? {})) {
      if (value[name] === undefined) continue
      violations.push(...validate(child, value[name], `${at}.${name}`))
    }
    if (schema.additionalProperties === false) {
      for (const name of Object.keys(value)) {
        if (!(name in (schema.properties ?? {}))) violations.push(`${at}.${name} is not allowed`)
      }
    }
    return violations
  }

  if (schema.type === 'array') {
    if (!Array.isArray(value)) {
      violations.push(`${at} must be an array`)
      return violations
    }
    if (schema.items !== undefined) {
      value.forEach((entry, index) => {
        violations.push(...validate(schema.items, entry, `${at}[${index}]`))
      })
    }
    return violations
  }

  if (schema.type === 'string' && typeof value !== 'string') violations.push(`${at} must be a string`)
  if (schema.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) violations.push(`${at} must be a number`)
  if (schema.type === 'integer' && !Number.isInteger(value)) violations.push(`${at} must be an integer`)
  if (schema.type === 'boolean' && typeof value !== 'boolean') violations.push(`${at} must be a boolean`)
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    violations.push(`${at} must be one of ${schema.enum.join(', ')}`)
  }
  return violations
}
