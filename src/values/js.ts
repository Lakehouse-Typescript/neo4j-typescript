import { Neo4jError } from '../errors.ts'
import { Vector } from '../store/records.ts'
import { Float, INT64_MAX, INT64_MIN, mkFloat, normInt } from './int.ts'
import { Point } from './spatial.ts'
import { DateTime, Duration, isTemporal } from './temporal.ts'

/** Properties of a node or relationship, or any other map that comes back from a query. */
export type Properties = Record<string, unknown>

/** A node returned by a query. A copy: changing it does not change the graph. */
export class Node<P extends object = Properties> {
  /** Identifies the node in this database, for `elementId(n) = $id`. */
  readonly elementId: string
  readonly labels: readonly string[]
  readonly properties: P
  constructor(elementId: string, labels: readonly string[], properties: P) {
    this.elementId = elementId
    this.labels = labels
    this.properties = properties
  }
  toString(): string {
    return `(${this.labels.map((l) => `:${l}`).join('')} ${JSON.stringify(this.properties, printable)})`
  }
}

/** A relationship returned by a query. */
export class Relationship<P extends object = Properties> {
  readonly elementId: string
  readonly type: string
  readonly startNodeElementId: string
  readonly endNodeElementId: string
  readonly properties: P
  constructor(elementId: string, type: string, startNodeElementId: string, endNodeElementId: string, properties: P) {
    this.elementId = elementId
    this.type = type
    this.startNodeElementId = startNodeElementId
    this.endNodeElementId = endNodeElementId
    this.properties = properties
  }
  toString(): string {
    return `[:${this.type} ${JSON.stringify(this.properties, printable)}]`
  }
}

/** A path: `nodes[i]` and `nodes[i + 1]` are joined by `relationships[i]`. */
export class Path {
  readonly nodes: readonly Node[]
  readonly relationships: readonly Relationship[]
  constructor(nodes: readonly Node[], relationships: readonly Relationship[]) {
    this.nodes = nodes
    this.relationships = relationships
  }
  get start(): Node {
    return this.nodes[0]!
  }
  get end(): Node {
    return this.nodes[this.nodes.length - 1]!
  }
  /** Number of relationships. */
  get length(): number {
    return this.relationships.length
  }
}
const printable = (_: string, v: unknown): unknown => (typeof v === 'bigint' ? String(v) : v)

/**
 * Marks a number as a Cypher FLOAT. Whole JavaScript numbers are sent as INTEGER otherwise, so `float(1)`
 * stores `1.0` where `1` stores `1`.
 *
 * @example await db.query('CREATE (:Rate {value: $v})', { v: float(1) })
 */
export function float(value: number): Float {
  return new Float(Number(value))
}
/**
 * Makes a vector value for a vector index or a VECTOR property.
 *
 * @example await db.query('MATCH (d:Doc {id: 1}) SET d.embedding = $e', { e: vector([0.1, 0.2, 0.3]) })
 */
export function vector(values: Iterable<number>, type: 'FLOAT32' | 'FLOAT64' = 'FLOAT32'): Vector {
  return new Vector(type, type === 'FLOAT32' ? Float32Array.from(values) : Float64Array.from(values))
}

const refuse = (where: string, what: string): never => {
  throw new Neo4jError('Neo.ClientError.Statement.TypeError', `Parameter ${where} ${what}`, { gqlStatus: '22G03' })
}

/** Turns a JavaScript value into the form the engine and the wire format use. */
export function toEngine(v: unknown, where: string, depth = 0): unknown {
  switch (typeof v) {
    case 'string':
    case 'boolean':
      return v
    case 'number':
      if (!Number.isInteger(v)) return v
      return Number.isSafeInteger(v) ? (v === 0 ? 0 : v) : new Float(v)
    case 'bigint':
      if (v > INT64_MAX || v < INT64_MIN) refuse(where, `is ${v}, which does not fit in 64 bits`)
      return normInt(v)
    case 'undefined':
      return refuse(where, 'is undefined. Use null for a missing value')
    case 'function':
    case 'symbol':
      return refuse(where, `is a ${typeof v}, which cannot be stored`)
  }
  if (v === null) return null
  if (depth > 200) refuse(where, 'is nested too deeply, or contains itself')
  if (Array.isArray(v)) return v.map((x, i) => toEngine(x, `${where}[${i}]`, depth + 1))
  if (v instanceof Float || isTemporal(v) || v instanceof Duration || v instanceof Point || v instanceof Vector) return v
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) refuse(where, 'is an invalid Date')
    return DateTime.fromDate(v)
  }
  if (v instanceof Float32Array || v instanceof Float64Array) return Array.from(v, mkFloat)
  if (v instanceof Uint8Array) return v
  if (v instanceof Map) {
    const out = new Map<string, unknown>()
    for (const [k, x] of v) {
      if (typeof k !== 'string') refuse(where, 'is a Map with keys that are not strings')
      out.set(k as string, toEngine(x, `${where}.${String(k)}`, depth + 1))
    }
    return out
  }
  if (v instanceof Set) return Array.from(v, (x) => toEngine(x, where, depth + 1))
  if (v instanceof Node || v instanceof Relationship || v instanceof Path) return refuse(where, `is a ${v.constructor.name}. Pass its elementId and match it with elementId(n) = $id`)
  const proto = Object.getPrototypeOf(v) as object | null
  if (proto !== null && proto !== Object.prototype && Object.getPrototypeOf(proto) !== null) {
    if (typeof (v as { toJSON?: unknown }).toJSON !== 'function') return fromObject(v as object, where, depth)
    return toEngine((v as { toJSON(): unknown }).toJSON(), where, depth + 1)
  }
  return fromObject(v as object, where, depth)
}
function fromObject(v: object, where: string, depth: number): Map<string, unknown> {
  const out = new Map<string, unknown>()
  for (const k of Object.keys(v)) {
    const x = (v as Record<string, unknown>)[k]
    // As in JSON, an undefined property is a property that is not there.
    if (x !== undefined) out.set(k, toEngine(x, `${where}.${k}`, depth + 1))
  }
  return out
}
export function toParams(params: object | undefined): Map<string, unknown> {
  const out = new Map<string, unknown>()
  if (params === undefined || params === null) return out
  for (const [k, v] of params instanceof Map ? (params as Map<string, unknown>) : Object.entries(params)) out.set(k, toEngine(v, `$${k}`))
  return out
}

export function setKey(o: Properties, k: string, v: unknown): void {
  if (k === '__proto__') Object.defineProperty(o, k, { value: v, enumerable: true, configurable: true, writable: true })
  else o[k] = v
}

/** Turns an engine value into plain JavaScript. `entity` handles nodes, relationships, paths and unknown structures. */
export function fromEngine(v: unknown, entity: (v: object) => unknown): unknown {
  if (typeof v !== 'object' || v === null) return v
  if (v instanceof Float) return v.value
  if (Array.isArray(v)) return v.map((x) => fromEngine(x, entity))
  if (v instanceof Map) {
    const out: Properties = {}
    for (const [k, x] of v as Map<string, unknown>) setKey(out, k, fromEngine(x, entity))
    return out
  }
  if (isTemporal(v) || v instanceof Duration || v instanceof Point || v instanceof Vector || v instanceof Uint8Array) return v
  return entity(v)
}
