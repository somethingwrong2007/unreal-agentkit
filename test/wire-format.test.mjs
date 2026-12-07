/**
 * The wire format the tool registry enforces, and the sanitiser that satisfies it.
 *
 * `isWireLossless` is a transcription of the registry's own predicate (`visitJsonValue` in the
 * installed `process.js`). It is here so a result can be checked against the real rule before it is
 * returned, instead of discovering the rule from a `ToolOutputError` in someone else's session.
 *
 * The rule is stricter than "survives a JSON round trip". The two that bite:
 *
 * - `-0` is rejected even though `-0 === 0` and JSON prints it as `0`, so every round-trip
 *   comparison passes while the registry refuses the whole result;
 * - a number is checked with `Number.isFinite`, so `NaN` and `Infinity` are rejected rather than
 *   serialised to `null`.
 */
import assert from 'node:assert/strict'
import { sanitizeForWire } from '../src/lib/data-export.js'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

/**
 * The registry's predicate, transcribed.
 * @param {unknown} value
 * @returns {boolean}
 */
function isWireLossless(value) {
  const ancestors = new Set()

  const visit = (node) => {
    if (node === null || typeof node === 'string' || typeof node === 'boolean') return true
    if (typeof node === 'number') return Number.isFinite(node) && !Object.is(node, -0)
    if (typeof node !== 'object') return false
    if (ancestors.has(node)) return false
    ancestors.add(node)
    try {
      if (Array.isArray(node)) {
        if (Object.getPrototypeOf(node) !== Array.prototype) return false
        if (Reflect.ownKeys(node).length !== node.length + 1) return false
        for (let index = 0; index < node.length; index += 1) {
          if (!Object.hasOwn(node, index)) return false
          if (!visit(node[index])) return false
        }
        return true
      }
      const prototype = Object.getPrototypeOf(node)
      if (prototype !== Object.prototype && prototype !== null) return false
      for (const key of Reflect.ownKeys(node)) {
        if (typeof key !== 'string') return false
        if (Object.getOwnPropertyDescriptor(node, key)?.enumerable !== true) return false
        if (!visit(Reflect.get(node, key))) return false
      }
      return true
    } finally {
      ancestors.delete(node)
    }
  }

  return visit(value)
}

// 1) the rule rejects each shape, so the tests below mean something
{
  assert.equal(isWireLossless({ a: 1, b: 'x', c: [true, null] }), true)
  assert.equal(isWireLossless(-0), false, 'negative zero is rejected although -0 === 0')
  assert.equal(isWireLossless(NaN), false)
  assert.equal(isWireLossless(Infinity), false)
  assert.equal(isWireLossless({ a: undefined }), false, 'an own undefined property is rejected')
  assert.equal(isWireLossless([1, , 3]), false, 'a sparse array is rejected')
  assert.equal(isWireLossless(new Date()), false, 'a non-plain object is rejected')
  ok('the transcribed rule rejects -0, non-finite numbers, undefined properties and sparse arrays')
}

// 2) the sanitiser makes every rejected shape acceptable
{
  const dirty = {
    negativeZero: -0,
    nan: NaN,
    infinity: Infinity,
    unset: undefined,
    list: [1, undefined, -0],
    nested: { gone: undefined, zero: -0, kept: 2 },
  }
  assert.equal(isWireLossless(dirty), false, 'the input really is rejected')
  const clean = sanitizeForWire(dirty)
  assert.equal(isWireLossless(clean), true, 'the output is accepted')
  ok('a result the registry would refuse is made acceptable')
}

// 3) -0 becomes 0, and is distinguishable from a plain round trip
{
  const clean = sanitizeForWire({ y: -0 })
  assert.ok(Object.is(clean.y, 0), 'negative zero is normalised to positive zero')
  assert.ok(!Object.is(clean.y, -0))
  // The trap that hid this: a JSON round trip reports no change.
  assert.equal(JSON.stringify(-0), '0')
  assert.equal(-0 === 0, true)
  ok('negative zero is normalised, which a round-trip comparison could never catch')
}

// 4) a dropped key is gone, not nulled
{
  const clean = sanitizeForWire({ keep: 1, drop: undefined })
  assert.deepEqual(Object.keys(clean), ['keep'])
  assert.ok(!('drop' in clean), 'the key did not have a value, so it must not claim one')
  ok('an undefined property is dropped rather than turned into null')
}

// 5) arrays keep their length, so an index does not shift
{
  const clean = sanitizeForWire({ list: [1, undefined, -0] })
  assert.equal(clean.list.length, 3)
  assert.equal(clean.list[0], 1)
  assert.equal(clean.list[1], null)
  assert.ok(Object.is(clean.list[2], 0))
  assert.equal(isWireLossless(clean), true)
  ok('an array keeps its length while becoming acceptable')
}

// 6) a cycle is cut instead of followed
{
  const cyclic = { name: 'x' }
  cyclic.self = cyclic
  const clean = sanitizeForWire(cyclic)
  assert.equal(clean.name, 'x')
  assert.ok(!('self' in clean))
  assert.equal(isWireLossless(clean), true)
  ok('a cyclic value is cut and the result is still acceptable')
}

// 7) a real-shaped parse result clears the rule end to end
{
  const parserShape = {
    className: 'PDA_QuadData_C',
    properties: [
      {
        name: 'Map_QuadConfig',
        value: 'x',
        raw: {
          kind: 'value',
          type: 'MapProperty',
          value: {
            kind: 'm',
            entries: [
              { key: { kind: 'string', value: 'a' }, value: { kind: 'struct', fields: [{ name: 'Y', value: { kind: 'float', value: -0 } }] } },
            ],
          },
        },
      },
    ],
  }
  assert.equal(isWireLossless(parserShape), false, 'a rotation component of -0 rejects the result')
  assert.equal(isWireLossless(sanitizeForWire(parserShape)), true)
  ok('a parse result with a negative-zero component becomes acceptable')
}

console.log(`\n${checks} checks passed`)