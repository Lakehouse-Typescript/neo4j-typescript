import { NodeRecord, PathRecord, RelRecord, Vector } from '../store/records.ts'
import { Float, INT64_MAX, INT64_MIN } from './int.ts'
import { Point } from './spatial.ts'
import { compareTemporal, CypherDate, DateTime, Duration, durationAverageSeconds, isTemporal, LocalDateTime, LocalTime, Time, type Temporal } from './temporal.ts'

/** Type rank in the global sort order, ascending. */
function rank(v: unknown): number {
  switch (typeof v) {
    case 'string': return 12
    case 'boolean': return 13
    case 'number': case 'bigint': return 14
  }
  if (v === null || v === undefined) return 20
  if (v instanceof Float) return 14
  if (v instanceof NodeRecord) return 1
  if (v instanceof RelRecord) return 2
  if (Array.isArray(v)) return 3
  if (v instanceof PathRecord) return 4
  if (v instanceof Point) return 5
  if (v instanceof DateTime) return 6
  if (v instanceof LocalDateTime) return 7
  if (v instanceof CypherDate) return 8
  if (v instanceof Time) return 9
  if (v instanceof LocalTime) return 10
  if (v instanceof Duration) return 11
  if (v instanceof Vector) return 3.5
  if (v instanceof Uint8Array) return 16
  return 0
}

const num = (v: unknown): number | bigint => (v instanceof Float ? v.value : (v as number | bigint))

function numOrder(a: number | bigint, b: number | bigint): number {
  if (a < b) return -1
  if (a > b) return 1
  if (a == b) return 0
  // NaN sorts after every number.
  const an = a !== a, bn = b !== b
  return an === bn ? 0 : an ? 1 : -1
}

/** Total order over all values, used by ORDER BY, min, max and range indexes. */
export function compareOrder(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : a > b ? 1 : a === b ? 0 : numOrder(a, b)
  if (typeof a === 'string' && typeof b === 'string') return a === b ? 0 : compareStrings(a, b)
  const ra = rank(a), rb = rank(b)
  if (ra !== rb) return ra < rb ? -1 : 1
  switch (ra) {
    case 20: return 0
    case 14: return numOrder(num(a), num(b))
    case 13: return a === b ? 0 : a === false ? -1 : 1
    case 1: case 2: return Math.sign((a as NodeRecord).id - (b as NodeRecord).id)
    case 3: {
      const x = a as unknown[], y = b as unknown[]
      const n = Math.min(x.length, y.length)
      for (let i = 0; i < n; i++) {
        const c = compareOrder(x[i], y[i])
        if (c !== 0) return c
      }
      return Math.sign(x.length - y.length)
    }
    case 4: {
      const x = a as PathRecord, y = b as PathRecord
      const n = Math.min(x.nodes.length, y.nodes.length)
      for (let i = 0; i < n; i++) {
        let c = Math.sign(x.nodes[i]!.id - y.nodes[i]!.id)
        if (c !== 0) return c
        if (i < x.rels.length && i < y.rels.length) {
          c = Math.sign(x.rels[i]!.id - y.rels[i]!.id)
          if (c !== 0) return c
        }
      }
      return Math.sign(x.nodes.length - y.nodes.length)
    }
    case 5: {
      const x = a as Point, y = b as Point
      return Math.sign(x.srid - y.srid) || Math.sign(x.x - y.x) || Math.sign(x.y - y.y) || Math.sign((x.z ?? 0) - (y.z ?? 0))
    }
    case 6: case 7: case 8: case 9: case 10: return compareTemporal(a as Temporal, b as Temporal)
    case 11: {
      const x = a as Duration, y = b as Duration
      const p = durationAverageSeconds(x), q = durationAverageSeconds(y)
      return p < q ? -1 : p > q ? 1 : Math.sign(x.nanoseconds - y.nanoseconds) || numOrder(x.months, y.months) || numOrder(x.days, y.days) || numOrder(x.seconds, y.seconds)
    }
    case 3.5: {
      const x = a as Vector, y = b as Vector
      if (x.values.length !== y.values.length) return Math.sign(x.values.length - y.values.length)
      for (let i = 0; i < x.values.length; i++) if (x.values[i] !== y.values[i]) return Math.sign(x.values[i]! - y.values[i]!)
      return x.type < y.type ? -1 : x.type > y.type ? 1 : 0
    }
    case 16: return Buffer.compare(a as Uint8Array, b as Uint8Array)
    default: {
      const x = a as Map<string, unknown>, y = b as Map<string, unknown>
      if (x.size !== y.size) return Math.sign(x.size - y.size)
      const kx = [...x.keys()].sort(), ky = [...y.keys()].sort()
      for (let i = 0; i < kx.length; i++) if (kx[i] !== ky[i]) return compareStrings(kx[i]!, ky[i]!)
      for (const k of kx) {
        const c = compareOrder(x.get(k), y.get(k))
        if (c !== 0) return c
      }
      return 0
    }
  }
}

/** Compares by code point. JavaScript compares UTF-16 units, which differs above U+FFFF. */
export function compareStrings(a: string, b: string): number {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i), y = b.charCodeAt(i)
    if (x !== y) {
      const sx = x >= 0xd800 && x <= 0xdfff, sy = y >= 0xd800 && y <= 0xdfff
      return sx !== sy ? (sx ? 1 : -1) : x < y ? -1 : 1
    }
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1
}

/** Cypher `=`. `null` means unknown. */
export function equals(a: unknown, b: unknown): boolean | null {
  if (a === null || b === null) return null
  const ta = typeof a, tb = typeof b
  if (ta === 'string' || tb === 'string' || ta === 'boolean' || tb === 'boolean') return a === b
  if (ta === 'number' && tb === 'number') return a === b
  const na = ta !== 'object' || a instanceof Float, nb = tb !== 'object' || b instanceof Float
  if (na || nb) return na && nb ? num(a) == num(b) : false
  if (a === b && !Array.isArray(a) && !(a instanceof Map)) return true
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    let unknown = false
    for (let i = 0; i < a.length; i++) {
      const e = equals(a[i], b[i])
      if (e === false) return false
      if (e === null) unknown = true
    }
    return unknown ? null : true
  }
  if (a instanceof Map) {
    if (!(b instanceof Map) || a.size !== b.size) return false
    let unknown = false
    for (const [k, v] of a) {
      if (!b.has(k)) return false
      const e = equals(v, b.get(k))
      if (e === false) return false
      if (e === null) unknown = true
    }
    return unknown ? null : true
  }
  if (a instanceof NodeRecord || a instanceof RelRecord) return false
  if (a instanceof PathRecord) {
    return b instanceof PathRecord && a.rels.length === b.rels.length && a.nodes.every((n, i) => n === b.nodes[i]) && a.rels.every((r, i) => r === b.rels[i])
  }
  if (a instanceof Point) return b instanceof Point && a.srid === b.srid && a.x === b.x && a.y === b.y && a.z === b.z
  if (a instanceof Duration) return b instanceof Duration && a.months === b.months && a.days === b.days && a.seconds === b.seconds && a.nanoseconds === b.nanoseconds
  if (isTemporal(a)) return isTemporal(b) && rank(a) === rank(b) && compareTemporal(a, b) === 0
  return rank(a) === rank(b) && compareOrder(a, b) === 0
}

/** Cypher `<`, `>`, `<=`, `>=`. `null` when the values do not compare, `NaN` when a number is NaN. */
export function compareValues(a: unknown, b: unknown): number | null {
  if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : a > b ? 1 : a === b ? 0 : NaN
  if (a === null || b === null) return null
  if (typeof a === 'string') return typeof b === 'string' ? compareStrings(a, b) : null
  const r = rank(a)
  if (r !== rank(b)) return null
  switch (r) {
    case 14: {
      const x = num(a), y = num(b)
      return x < y ? -1 : x > y ? 1 : x == y ? 0 : NaN
    }
    case 13: return compareOrder(a, b)
    case 3: {
      const x = a as unknown[], y = b as unknown[]
      const n = Math.min(x.length, y.length)
      for (let i = 0; i < n; i++) {
        const e = equals(x[i], y[i])
        if (e === null) return null
        if (!e) return compareValues(x[i], y[i])
      }
      return Math.sign(x.length - y.length)
    }
    case 6: case 7: case 8: case 9: case 10: return compareTemporal(a as Temporal, b as Temporal)
    case 0: return equals(a, b) === null ? null : compareOrder(a, b)
    default: return null
  }
}

/**
 * Key under which a value groups in DISTINCT and aggregation: `null` equals `null`, `1` equals `1.0`.
 * Two values group together exactly when their keys are the same `Map` key.
 */
export function groupKey(v: unknown): unknown {
  switch (typeof v) {
    case 'string': return v.charCodeAt(0) === 0 ? `\0S${v}` : v
    case 'number': case 'boolean': case 'bigint': return v
  }
  if (v === null || v === undefined) return null
  if (v instanceof Float) return floatKey(v.value)
  if (v instanceof NodeRecord || v instanceof RelRecord) return v
  return `\0${encode(v)}`
}
function floatKey(x: number): number | bigint {
  if (Number.isSafeInteger(x) || !Number.isInteger(x)) return x
  const b = BigInt(x)
  return b <= INT64_MAX && b >= INT64_MIN ? b : x
}

/** Key for several values together. */
export function groupKeyOf(values: readonly unknown[]): unknown {
  if (values.length === 1) return groupKey(values[0])
  let s = ''
  for (let i = 0; i < values.length; i++) s += encode(values[i])
  return s
}

function encode(v: unknown): string {
  switch (typeof v) {
    case 'string': return `s${v.length}:${v}`
    case 'number': case 'bigint': return `#${v};`
    case 'boolean': return v ? 'T' : 'F'
  }
  if (v === null || v === undefined) return '_'
  if (v instanceof Float) return `#${floatKey(v.value)};`
  if (v instanceof NodeRecord) return `N${v.id};`
  if (v instanceof RelRecord) return `R${v.id};`
  if (Array.isArray(v)) {
    let s = `[${v.length}:`
    for (const x of v) s += encode(x)
    return s
  }
  if (v instanceof Map) {
    let s = `{${v.size}:`
    for (const k of [...v.keys()].sort()) s += `${k.length}:${k}${encode(v.get(k))}`
    return s
  }
  if (v instanceof PathRecord) return `P${v.nodes.map((n) => n.id).join(',')}/${v.rels.map((r) => r.id).join(',')};`
  if (v instanceof Point) return `p${v.srid},${v.x},${v.y},${v.z};`
  if (v instanceof DateTime) return `z${v.toString()};`
  if (v instanceof Duration) return `d${v.months},${v.days},${v.seconds},${v.nanoseconds};`
  if (isTemporal(v)) return `t${rank(v)}${v.toString()};`
  if (v instanceof Vector) return `v${v.type}${v.values.join(',')};`
  if (v instanceof Uint8Array) return `b${Buffer.from(v).toString('hex')};`
  return `?${String(v)}`
}

/** `true`/`false`/`null` for `x IN list`. */
export function listContains(list: readonly unknown[], x: unknown): boolean | null {
  if (x === null) return list.length === 0 ? false : null
  let unknown = false
  for (let i = 0; i < list.length; i++) {
    const e = equals(x, list[i])
    if (e === true) return true
    if (e === null) unknown = true
  }
  return unknown ? null : false
}
