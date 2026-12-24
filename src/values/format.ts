import { NodeRecord, PathRecord, RelRecord, Vector } from '../store/records.ts'
import { Float, formatFloat } from './int.ts'
import { isTemporal, Duration } from './temporal.ts'

/** The shortest decimal that is the same 32-bit float. */
function shortest32(x: number): number {
  for (let digits = 1; digits < 9; digits++) {
    const n = Number(x.toPrecision(digits))
    if (Math.fround(n) === x) return n
  }
  return x
}

/** Prints a value with its storage type, the way Neo4j does in error messages. */
export function debugValue(v: unknown): string {
  if (v === null || v === undefined) return 'NO_VALUE'
  if (typeof v === 'string') return `String("${v}")`
  if (typeof v === 'boolean') return `Boolean('${v}')`
  if (typeof v === 'bigint') return `Long(${v})`
  if (typeof v === 'number' && Number.isInteger(v)) return `Long(${v})`
  if (typeof v === 'number' || v instanceof Float) {
    const x = typeof v === 'number' ? v : v.value
    return `Double(${Number.isFinite(x) ? x.toExponential(6).replace(/e([+-])(\d)$/, 'e$10$2') : formatFloat(x)})`
  }
  if (Array.isArray(v)) return `List{${v.map(debugValue).join(', ')}}`
  if (v instanceof Map) return `Map{${[...v].map(([k, x]) => `${k} -> ${debugValue(x)}`).join(', ')}}`
  if (v instanceof RelRecord) return `-[${v.id}]-`
  if (v instanceof PathRecord) return `Path{${v.nodes.map((n, i) => (i === 0 ? '' : `-[${v.rels[i - 1]!.id}]-`) + `(${n.id})`).join('')}}`
  return formatValue(v)
}

/** Prints a value as a Cypher literal, for messages and plan details. */
export function formatValue(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'string') return `'${v}'`
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : formatFloat(v)
  if (typeof v === 'boolean' || typeof v === 'bigint') return String(v)
  if (v instanceof Float) return v.toString()
  if (Array.isArray(v)) return `[${v.map(formatValue).join(', ')}]`
  if (v instanceof Map) return `{${[...v].map(([k, x]) => `${k}: ${formatValue(x)}`).join(', ')}}`
  if (v instanceof NodeRecord) return `(${v.id})`
  if (v instanceof RelRecord) return `[${v.id}]`
  if (v instanceof PathRecord) return `<path of ${v.rels.length}>`
  if (v instanceof Vector) return `vector([${Array.from(v.values, (x) => (v.type === 'FLOAT32' ? formatFloat(shortest32(x)) : v.type === 'FLOAT64' ? formatFloat(x) : String(x))).join(', ')}], ${v.values.length}, ${v.type})`
  if (isTemporal(v) || v instanceof Duration) return v.toString()
  return String(v)
}
