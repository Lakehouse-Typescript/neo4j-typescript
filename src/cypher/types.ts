import { Float } from '../values/int.ts'
import { NodeRecord, PathRecord, RelRecord, Vector } from '../store/records.ts'
import { Point } from '../values/spatial.ts'
import { CypherDate, DateTime, Duration, LocalDateTime, LocalTime, Time } from '../values/temporal.ts'

/** A Cypher type as written in `IS :: LIST<INTEGER NOT NULL>`. */
export type TypeSpec =
  | { k: 'scalar'; name: ScalarName; notNull: boolean }
  | { k: 'list'; of: TypeSpec; notNull: boolean }
  | { k: 'vector'; of: string | null; dimension: number | null; notNull: boolean }
  | { k: 'union'; types: TypeSpec[] }

export type ScalarName =
  | 'BOOLEAN' | 'STRING' | 'INTEGER' | 'FLOAT' | 'DATE' | 'LOCAL TIME' | 'ZONED TIME' | 'LOCAL DATETIME' | 'ZONED DATETIME'
  | 'DURATION' | 'POINT' | 'NODE' | 'RELATIONSHIP' | 'MAP' | 'PATH' | 'ANY' | 'PROPERTY VALUE' | 'NULL' | 'NOTHING'

export function scalarTypeOf(v: unknown): ScalarName | 'LIST' | 'VECTOR' | 'BYTES' {
  switch (typeof v) {
    case 'string': return 'STRING'
    case 'boolean': return 'BOOLEAN'
    case 'bigint': return 'INTEGER'
    case 'number': return Number.isInteger(v) ? 'INTEGER' : 'FLOAT'
  }
  if (v === null || v === undefined) return 'NULL'
  if (v instanceof Float) return 'FLOAT'
  if (Array.isArray(v)) return 'LIST'
  if (v instanceof Map) return 'MAP'
  if (v instanceof NodeRecord) return 'NODE'
  if (v instanceof RelRecord) return 'RELATIONSHIP'
  if (v instanceof PathRecord) return 'PATH'
  if (v instanceof CypherDate) return 'DATE'
  if (v instanceof DateTime) return 'ZONED DATETIME'
  if (v instanceof LocalDateTime) return 'LOCAL DATETIME'
  if (v instanceof Time) return 'ZONED TIME'
  if (v instanceof LocalTime) return 'LOCAL TIME'
  if (v instanceof Duration) return 'DURATION'
  if (v instanceof Point) return 'POINT'
  if (v instanceof Vector) return 'VECTOR'
  return 'BYTES'
}

const TYPE_ORDER = ['NOTHING', 'NULL', 'BOOLEAN', 'STRING', 'INTEGER', 'FLOAT', 'DATE', 'LOCAL TIME', 'ZONED TIME', 'LOCAL DATETIME', 'ZONED DATETIME', 'DURATION', 'POINT', 'NODE', 'RELATIONSHIP', 'MAP', 'VECTOR', 'LIST', 'PATH', 'ANY']
const typeRank = (t: string): number => {
  const i = TYPE_ORDER.findIndex((x) => t.startsWith(x))
  return i < 0 ? 99 : i
}

/** Text of `valueType(v)`. */
export function valueTypeName(v: unknown): string {
  const t = scalarTypeOf(v)
  if (t === 'NULL') return 'NULL'
  if (t === 'VECTOR') return `VECTOR<${(v as Vector).type === 'INTEGER64' ? 'INTEGER' : (v as Vector).type === 'FLOAT64' ? 'FLOAT' : (v as Vector).type} NOT NULL>(${(v as Vector).values.length}) NOT NULL`
  if (t !== 'LIST') return `${t} NOT NULL`
  const inner = new Set((v as unknown[]).map(valueTypeName))
  if (inner.size === 0) return 'LIST<NOTHING> NOT NULL'
  const nullable = inner.delete('NULL')
  if (inner.size === 0) return 'LIST<NULL> NOT NULL'
  const names = [...inner].sort((a, b) => typeRank(a) - typeRank(b) || (a < b ? -1 : 1)).map((n) => (nullable ? n.replace(/ NOT NULL$/, '') : n))
  return `LIST<${names.join(' | ')}> NOT NULL`
}

export function matchesType(v: unknown, t: TypeSpec): boolean {
  if (t.k === 'union') return t.types.some((x) => matchesType(v, x))
  if (v === null || v === undefined) return t.k === 'scalar' && t.name === 'NOTHING' ? false : !t.notNull
  if (t.k === 'list') return Array.isArray(v) && v.every((x) => matchesType(x, t.of))
  if (t.k === 'vector') return v instanceof Vector && (t.of === null || t.of === v.type) && (t.dimension === null || t.dimension === v.values.length)
  const actual = scalarTypeOf(v)
  switch (t.name) {
    case 'ANY': return true
    case 'NOTHING': case 'NULL': return false
    case 'PROPERTY VALUE': return isStorable(v)
    default: return actual === t.name
  }
}

const STORABLE = new Set(['BOOLEAN', 'STRING', 'INTEGER', 'FLOAT', 'DATE', 'LOCAL TIME', 'ZONED TIME', 'LOCAL DATETIME', 'ZONED DATETIME', 'DURATION', 'POINT', 'VECTOR', 'BYTES'])

/** Whether a value can be a property: a simple value, or a list of simple values of one type without nulls. */
export function isStorable(v: unknown): boolean {
  if (!Array.isArray(v)) return STORABLE.has(scalarTypeOf(v))
  if (v.length === 0) return true
  const first = scalarTypeOf(v[0])
  if (first === 'VECTOR' || !STORABLE.has(first)) return false
  for (const x of v) {
    const t = scalarTypeOf(x)
    if (t !== first && !(isNumeric(t) && isNumeric(first))) return false
  }
  return true
}
const isNumeric = (t: string): boolean => t === 'INTEGER' || t === 'FLOAT'

export function typeSpecName(t: TypeSpec): string {
  if (t.k === 'union') return t.types.map(typeSpecName).join(' | ')
  const suffix = t.notNull ? ' NOT NULL' : ''
  if (t.k === 'list') return `LIST<${typeSpecName(t.of)}>${suffix}`
  if (t.k === 'vector') return `VECTOR${t.of === null ? '' : `<${t.of} NOT NULL>`}${t.dimension === null ? '' : `(${t.dimension})`}${suffix}`
  return `${t.name}${suffix}`
}
