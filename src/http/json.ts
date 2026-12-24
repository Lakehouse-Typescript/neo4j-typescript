import type { Exec } from '../cypher/exec.ts'
import { elementIdOf } from '../cypher/functions.ts'
import { Neo4jError } from '../errors.ts'
import { NodeRecord, PathRecord, RelRecord, Vector } from '../store/records.ts'
import { Float, mkFloat, normInt } from '../values/int.ts'
import { Point } from '../values/spatial.ts'
import { CypherDate, DateTime, Duration, LocalDateTime, LocalTime, Time } from '../values/temporal.ts'

const invalid = (message: string): Neo4jError => new Neo4jError('Neo.ClientError.Request.Invalid', message, { gqlStatus: '08N06' })
const str = JSON.stringify as (v: string) => string

/** A JSON number that is read back as a FLOAT. */
function floatText(v: number): string {
  if (Number.isNaN(v)) return '"NaN"'
  if (!Number.isFinite(v)) return v > 0 ? '"Infinity"' : '"-Infinity"'
  const s = Object.is(v, -0) ? '-0' : String(v)
  return /[.e]/.test(s) ? s : `${s}.0`
}
function pointText(p: Point): string {
  const c = [p.x, p.y, ...(p.z === undefined ? [] : [p.z])].map((x) => floatText(x).replaceAll('"', ''))
  return `SRID=${p.srid};POINT${p.z === undefined ? '' : ' Z'} (${c.join(' ')})`
}
function propsJson(v: NodeRecord | RelRecord, ctx: Exec, json: (v: unknown, ctx: Exec) => string): string {
  if (!ctx.tx.exists(v)) return '{}'
  const { shape, values } = ctx.tx.props(v)
  let out = '{'
  for (let i = 0; i < values.length; i++) out += `${i === 0 ? '' : ','}${str(shape.keys[i]!)}:${json(values[i], ctx)}`
  return `${out}}`
}
const labelsOf = (v: NodeRecord, ctx: Exec): readonly string[] => (ctx.tx.exists(v) ? ctx.tx.labels(v).names : [])
const typeOf = (v: RelRecord, ctx: Exec): string => ctx.tx.graph.types.names[v.type]!
/** Nodes and relationships of a path, in turn. */
function* steps(p: PathRecord): Generator<NodeRecord | RelRecord> {
  yield p.nodes[0]!
  for (let i = 0; i < p.rels.length; i++) {
    yield p.rels[i]!
    yield p.nodes[i + 1]!
  }
}

/** A value as ordinary JSON, as the Query API sends it. */
export function plainJson(v: unknown, ctx: Exec): string {
  switch (typeof v) {
    case 'string': return str(v)
    case 'number': return Number.isInteger(v) ? String(v) : floatText(v)
    case 'boolean': case 'bigint': return String(v)
  }
  if (v === null || v === undefined) return 'null'
  if (v instanceof Float) return floatText(v.value)
  if (Array.isArray(v)) return `[${v.map((x) => plainJson(x, ctx)).join(',')}]`
  if (v instanceof Map) return `{${[...(v as Map<string, unknown>)].map(([k, x]) => `${str(k)}:${plainJson(x, ctx)}`).join(',')}}`
  if (v instanceof NodeRecord) return `{"elementId":${str(elementIdOf(ctx, v))},"labels":${JSON.stringify(labelsOf(v, ctx))},"properties":${propsJson(v, ctx, plainJson)}}`
  if (v instanceof RelRecord) return `{"elementId":${str(elementIdOf(ctx, v))},"startNodeElementId":${str(elementIdOf(ctx, v.start))},"endNodeElementId":${str(elementIdOf(ctx, v.end))},"type":${str(typeOf(v, ctx))},"properties":${propsJson(v, ctx, plainJson)}}`
  if (v instanceof PathRecord) return `[${[...steps(v)].map((x) => plainJson(x, ctx)).join(',')}]`
  if (v instanceof Point) return str(pointText(v))
  if (v instanceof Vector) return `[${Array.from(v.values, (x) => (v.type.startsWith('F') ? floatText(x) : String(x))).join(',')}]`
  if (v instanceof Uint8Array) return str(Buffer.from(v).toString('base64'))
  return str(String(v))
}

/** A value with its type, for `application/vnd.neo4j.query`. */
export function typedJson(v: unknown, ctx: Exec): string {
  const tag = (type: string, value: string): string => `{"$type":"${type}","_value":${value}}`
  switch (typeof v) {
    case 'string': return tag('String', str(v))
    case 'number': return Number.isInteger(v) ? tag('Integer', `"${v}"`) : tag('Float', str(floatText(v).replaceAll('"', '')))
    case 'boolean': return tag('Boolean', String(v))
    case 'bigint': return tag('Integer', `"${v}"`)
  }
  if (v === null || v === undefined) return tag('Null', 'null')
  if (v instanceof Float) return tag('Float', str(floatText(v.value).replaceAll('"', '')))
  if (Array.isArray(v)) return tag('List', `[${v.map((x) => typedJson(x, ctx)).join(',')}]`)
  if (v instanceof Map) return tag('Map', `{${[...(v as Map<string, unknown>)].map(([k, x]) => `${str(k)}:${typedJson(x, ctx)}`).join(',')}}`)
  if (v instanceof NodeRecord) return tag('Node', `{"_element_id":${str(elementIdOf(ctx, v))},"_labels":${JSON.stringify(labelsOf(v, ctx))},"_properties":${propsJson(v, ctx, typedJson)}}`)
  if (v instanceof RelRecord) {
    return tag('Relationship', `{"_element_id":${str(elementIdOf(ctx, v))},"_start_node_element_id":${str(elementIdOf(ctx, v.start))},"_end_node_element_id":${str(elementIdOf(ctx, v.end))},"_type":${str(typeOf(v, ctx))},"_properties":${propsJson(v, ctx, typedJson)}}`)
  }
  if (v instanceof PathRecord) return tag('Path', `[${[...steps(v)].map((x) => typedJson(x, ctx)).join(',')}]`)
  if (v instanceof Point) return tag('Point', str(pointText(v)))
  if (v instanceof Vector) return tag('List', `[${Array.from(v.values, (x) => typedJson(v.type.startsWith('F') ? mkFloat(x) : x, ctx)).join(',')}]`)
  if (v instanceof Uint8Array) return tag('Base64', str(Buffer.from(v).toString('base64')))
  const type = v instanceof CypherDate ? 'Date' : v instanceof LocalTime ? 'LocalTime' : v instanceof Time ? 'Time' : v instanceof LocalDateTime ? 'LocalDateTime' : v instanceof Duration ? 'Duration' : v instanceof DateTime ? (v.zone === undefined ? 'OffsetDateTime' : 'ZonedDateTime') : 'String'
  return tag(type, str(String(v)))
}

/** The `row` form of the transaction API, where a node is only its properties. */
export function rowJson(v: unknown, ctx: Exec): string {
  if (v instanceof NodeRecord || v instanceof RelRecord) return propsJson(v, ctx, rowJson)
  if (v instanceof PathRecord) return `[${[...steps(v)].map((x) => rowJson(x, ctx)).join(',')}]`
  if (Array.isArray(v)) return `[${v.map((x) => rowJson(x, ctx)).join(',')}]`
  if (v instanceof Map) return `{${[...(v as Map<string, unknown>)].map(([k, x]) => `${str(k)}:${rowJson(x, ctx)}`).join(',')}}`
  if (v instanceof Point) {
    const crs: Record<number, [string, string]> = { 4326: ['wgs-84', 'http://spatialreference.org/ref/epsg/4326/'], 4979: ['wgs-84-3d', 'http://spatialreference.org/ref/epsg/4979/'], 7203: ['cartesian', 'http://spatialreference.org/ref/sr-org/7203/'], 9157: ['cartesian-3d', 'http://spatialreference.org/ref/sr-org/9157/'] }
    return `{"type":"Point","coordinates":[${[v.x, v.y, ...(v.z === undefined ? [] : [v.z])].map(floatText).join(',')}],"crs":{"srid":${v.srid},"name":"${crs[v.srid]?.[0]}","type":"link","properties":{"href":"${crs[v.srid]?.[1]}ogcwkt/","type":"ogcwkt"}}}`
  }
  return plainJson(v, ctx)
}
/** What `row` leaves out: ids of nodes and relationships, and types of values that JSON has no form for. */
export function metaJson(v: unknown, ctx: Exec): string {
  if (v instanceof NodeRecord || v instanceof RelRecord) return `{"id":${v.id},"elementId":${str(elementIdOf(ctx, v))},"type":"${v instanceof NodeRecord ? 'node' : 'relationship'}","deleted":${!ctx.tx.exists(v)}}`
  if (v instanceof PathRecord) return `[${[...steps(v)].map((x) => metaJson(x, ctx)).join(',')}]`
  if (Array.isArray(v)) {
    const inner = v.map((x) => metaJson(x, ctx))
    return inner.every((x) => x === 'null') ? 'null' : `[${inner.join(',')}]`
  }
  if (v instanceof Map) {
    const inner = [...(v as Map<string, unknown>).values()].map((x) => metaJson(x, ctx)).filter((x) => x !== 'null')
    return inner.length === 0 ? 'null' : `[${inner.join(',')}]`
  }
  const type = v instanceof CypherDate ? 'date' : v instanceof LocalTime ? 'localtime' : v instanceof Time ? 'time' : v instanceof LocalDateTime ? 'localdatetime' : v instanceof DateTime ? 'datetime' : v instanceof Duration ? 'duration' : v instanceof Point ? 'point' : null
  return type === null ? 'null' : `{"type":"${type}"}`
}
/** All nodes and relationships in a row, for the `graph` form. */
export function graphJson(values: readonly unknown[], ctx: Exec): string {
  const nodes = new Set<NodeRecord>(), rels = new Set<RelRecord>()
  const visit = (v: unknown): void => {
    if (v instanceof NodeRecord) nodes.add(v)
    else if (v instanceof RelRecord) {
      rels.add(v)
      nodes.add(v.start)
      nodes.add(v.end)
    } else if (v instanceof PathRecord) for (const x of steps(v)) visit(x)
    else if (Array.isArray(v)) v.forEach(visit)
    else if (v instanceof Map) for (const x of v.values()) visit(x)
  }
  values.forEach(visit)
  const n = [...nodes].map((v) => `{"id":"${v.id}","elementId":${str(elementIdOf(ctx, v))},"labels":${JSON.stringify(labelsOf(v, ctx))},"properties":${propsJson(v, ctx, rowJson)}}`)
  const r = [...rels].map((v) => `{"id":"${v.id}","elementId":${str(elementIdOf(ctx, v))},"type":${str(typeOf(v, ctx))},"startNode":"${v.start.id}","startNodeElementId":${str(elementIdOf(ctx, v.start))},"endNode":"${v.end.id}","endNodeElementId":${str(elementIdOf(ctx, v.end))},"properties":${propsJson(v, ctx, rowJson)}}`)
  return `{"nodes":[${n.join(',')}],"relationships":[${r.join(',')}]}`
}

/** One row of the transaction API, in the forms that were asked for. */
export function dataJson(values: readonly unknown[], ctx: Exec, contents: readonly string[]): string {
  const parts = contents.map((c) => {
    if (c === 'graph') return `"graph":${graphJson(values, ctx)}`
    return `"row":[${values.map((v) => rowJson(v, ctx)).join(',')}],"meta":[${values.map((v) => metaJson(v, ctx)).join(',')}]`
  })
  return `{${parts.join(',')}}`
}

/** Parses a request. Numbers keep what JavaScript would lose: large integers, and whether there was a decimal point. */
export function parseJson(text: string): unknown {
  return JSON.parse(text, ((_: string, v: unknown, context: { source?: string }): unknown => {
    if (typeof v !== 'number') return v
    const source = context.source ?? String(v)
    if (/[.eE]/.test(source)) return mkFloat(v)
    if (Number.isSafeInteger(v)) return v === 0 ? 0 : v
    const n = BigInt(source)
    if (n > 9223372036854775807n || n < -9223372036854775808n) throw invalid(`Integer ${source} does not fit in 64 bits`)
    return normInt(n)
  }) as (this: unknown, key: string, value: unknown) => unknown)
}
/** Turns parsed JSON into parameters. With `typed`, objects with `$type` stand for the value they describe. */
export function fromJson(v: unknown, typed: boolean, depth = 0): unknown {
  if (typeof v !== 'object' || v === null || v instanceof Float) return v
  if (depth > 200) throw invalid('Parameters are nested too deeply')
  if (Array.isArray(v)) return v.map((x) => fromJson(x, typed, depth + 1))
  const o = v as Record<string, unknown>
  if (typed && typeof o['$type'] === 'string') return typedValue(o['$type'], o['_value'], depth)
  return new Map(Object.entries(o).map(([k, x]) => [k, fromJson(x, typed, depth + 1)]))
}
function typedValue(type: string, v: unknown, depth: number): unknown {
  const bad = (): Neo4jError => invalid(`Value is not a valid ${type}`)
  switch (type) {
    case 'Null': return null
    case 'Boolean':
      if (typeof v !== 'boolean') throw bad()
      return v
    case 'List':
      if (!Array.isArray(v)) throw bad()
      return v.map((x) => fromJson(x, true, depth + 1))
    case 'Map':
      if (typeof v !== 'object' || v === null || Array.isArray(v)) throw bad()
      return new Map(Object.entries(v).map(([k, x]) => [k, fromJson(x, true, depth + 1)]))
  }
  if (typeof v !== 'string') throw bad()
  switch (type) {
    case 'String': return v
    case 'Integer': {
      if (!/^-?\d{1,19}$/.test(v)) throw bad()
      const n = BigInt(v)
      if (n > 9223372036854775807n || n < -9223372036854775808n) throw bad()
      return normInt(n)
    }
    case 'Float': {
      const n = Number(v)
      if (v.trim() === '' || (Number.isNaN(n) && v !== 'NaN')) throw bad()
      return mkFloat(n)
    }
    case 'Date': return CypherDate.parse(v)
    case 'LocalTime': return LocalTime.parse(v)
    case 'Time': return Time.parse(v)
    case 'LocalDateTime': return LocalDateTime.parse(v)
    case 'OffsetDateTime': case 'ZonedDateTime': return DateTime.parse(v)
    case 'Duration': return Duration.parse(v)
    case 'Base64': return new Uint8Array(Buffer.from(v, 'base64'))
    case 'Point': {
      const m = /^SRID=(\d+);\s*POINT(?: Z)? ?\((\S+) (\S+)(?: (\S+))?\)$/.exec(v)
      if (!m) throw bad()
      return new Point(Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? undefined : Number(m[4]))
    }
  }
  throw invalid(`Unknown type ${type}`)
}
