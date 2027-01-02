import { randomUUID } from 'node:crypto'
import { argumentError, arithmeticError, Neo4jError, typeError } from '../errors.ts'
import { countList } from '../memory.ts'
import type { Transaction } from '../store/transaction.ts'
import { NodeRecord, PathRecord, RelRecord, Vector, type VectorType } from '../store/records.ts'
import { similarity, toFloats } from '../store/vector.ts'
import { compareOrder, equals, groupKey } from '../values/compare.ts'
import { doubleToInt, Float, formatFloat, INT64_MAX, INT64_MIN, isFloat, isInt, isNumber, mkFloat, normInt, toDouble, type Int } from '../values/int.ts'
import { Point, pointDistance, pointFromMap, pointWithinBox } from '../values/spatial.ts'
import {
  type BetweenUnit, DateTime, dateTimeFromEpoch, Duration, durationBetween, durationFromFields, isTemporal, parseDuration, parseZone, temporalFromMap, temporalFromString,
  temporalFromTemporal, temporalNow, truncateTemporal, type TemporalKind,
} from '../values/temporal.ts'
import { formatDuration, formatTemporal, parseDurationPattern, parseTemporal } from '../values/pattern.ts'
import type { Exec } from './exec.ts'
import { debugValue, formatValue } from '../values/format.ts'
import { replaceAll } from './regex.ts'
import { scalarTypeOf, valueTypeName } from './types.ts'

/** Static types as bit sets. */
export const T = {
  NULL: 1, BOOL: 2, INT: 4, FLOAT: 8, STR: 16, LIST: 32, MAP: 64, NODE: 128, REL: 256, PATH: 512, DATE: 1024, LTIME: 2048, TIME: 4096, LDT: 8192, DT: 16384,
  DUR: 32768, POINT: 65536, VECTOR: 131072, BYTES: 262144,
} as const
export const ANY = 524287
export const NUM = T.INT | T.FLOAT
export const TEMPORAL = T.DATE | T.LTIME | T.TIME | T.LDT | T.DT

const TYPE_NAMES: [number, string][] = [
  [T.BOOL, 'Boolean'], [T.STR, 'String'], [T.FLOAT, 'Float'], [T.INT, 'Integer'], [T.MAP, 'Map'], [T.NODE, 'Node'], [T.REL, 'Relationship'], [T.PATH, 'Path'], [T.POINT, 'Point'], [T.DUR, 'Duration'],
  [T.DATE, 'Date'], [T.TIME, 'Time'], [T.LTIME, 'LocalTime'], [T.LDT, 'LocalDateTime'], [T.DT, 'DateTime'], [T.BYTES, 'ByteArray'], [T.VECTOR, 'Vector'], [T.LIST, 'List<T>'],
]
export function typeNames(mask: number): string {
  if ((mask & ANY) === ANY) return 'Any'
  const names = TYPE_NAMES.filter(([bit]) => mask & bit).map(([, n]) => n)
  return names.length < 2 ? (names[0] ?? 'Null') : `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`
}

export interface FunctionSpec {
  name: string
  /** Accepted types by position. */
  args: number[]
  /** How many of `args` are required. */
  min: number
  /** Takes any number of arguments. */
  variadic?: boolean
  ret: number
  /** Called for null arguments too. Otherwise null in gives null out. */
  nulls?: boolean
  fn: (args: unknown[], ctx: Exec) => unknown
  /** May give different results for the same arguments. */
  volatile?: boolean
  category: string
}

export const FUNCTIONS = new Map<string, FunctionSpec>()

function def(category: string, name: string, args: number[], ret: number, fn: FunctionSpec['fn'], extra: Partial<FunctionSpec> = {}): void {
  const spec: FunctionSpec = { name, args, min: args.length, ret, fn, category, ...extra }
  FUNCTIONS.set(name.toLowerCase(), spec)
}
function alias(name: string, of: string): void {
  const spec = FUNCTIONS.get(of.toLowerCase())!
  FUNCTIONS.set(name.toLowerCase(), { ...spec, name })
}

function bad(fn: string, expected: string, v: unknown): Neo4jError {
  return typeError(`Invalid input for function '${fn}()': Expected ${expected}, got: ${debugValue(v)}`, 'InvalidArgumentValue')
}
export function describe(v: unknown): string {
  return valueTypeName(v).replace(/ NOT NULL$/, '')
}

// ---------------------------------------------------------------- numbers
const math = (name: string, f: (x: number) => number): void =>
  def('Trigonometric', name, [NUM], T.FLOAT, ([x]) => mkFloat(f(numArg(name, x))))
function numArg(fn: string, v: unknown): number {
  if (!isNumber(v)) throw bad(fn, 'a Float or Integer', v)
  return toDouble(v)
}
math('sin', Math.sin)
math('cos', Math.cos)
math('tan', Math.tan)
math('cot', (x) => 1 / Math.tan(x))
math('asin', Math.asin)
math('acos', Math.acos)
math('atan', Math.atan)
math('sinh', Math.sinh)
math('cosh', Math.cosh)
math('tanh', Math.tanh)
math('coth', (x) => (x === 0 ? NaN : 1 / Math.tanh(x)))
// One multiplication, as in Java, so that the last digit is the same.
math('degrees', (x) => x * (180 / Math.PI))
math('radians', (x) => x * (Math.PI / 180))
math('haversin', (x) => (1 - Math.cos(x)) / 2)
math('exp', Math.exp)
math('log', Math.log)
math('ln', Math.log)
math('log10', Math.log10)
math('sqrt', Math.sqrt)
math('ceil', Math.ceil)
math('ceiling', Math.ceil)
math('floor', Math.floor)
def('Trigonometric', 'atan2', [NUM, NUM], T.FLOAT, ([y, x]) => mkFloat(Math.atan2(numArg('atan2', y), numArg('atan2', x))))
def('Trigonometric', 'pi', [], T.FLOAT, () => Math.PI)
def('Logarithmic', 'e', [], T.FLOAT, () => Math.E)
def('Numeric', 'rand', [], T.FLOAT, () => mkFloat(Math.random()), { volatile: true })
def('Numeric', 'abs', [NUM], NUM, ([x]) => {
  if (isInt(x)) return x < 0 ? (typeof x === 'number' ? -x : normInt(-x)) : x
  if (isFloat(x)) return mkFloat(Math.abs(toDouble(x)))
  throw bad('abs', 'a Float or Integer', x)
})
def('Numeric', 'sign', [NUM], T.INT, ([x]) => {
  const n = numArg('sign', x)
  return n > 0 ? 1 : n < 0 ? -1 : 0
})
def('Numeric', 'isNaN', [NUM], T.BOOL, ([x]) => Number.isNaN(numArg('isNaN', x)))
const ROUNDING = ['CEILING', 'FLOOR', 'UP', 'DOWN', 'HALF_EVEN', 'HALF_UP', 'HALF_DOWN']
def('Numeric', 'round', [NUM, NUM, T.STR], T.FLOAT, ([x, p, mode]) => {
  const n = numArg('round', x)
  const places = p === undefined ? 0 : Math.trunc(numArg('round', p)) || 0
  if (places < 0) throw argumentError(`Precision argument to 'round()' cannot be negative`)
  if (!Number.isFinite(n)) return n
  const m = mode === undefined ? (places === 0 && p === undefined ? 'JAVA' : 'HALF_UP') : String(mode).toUpperCase()
  if (mode !== undefined && !ROUNDING.includes(m)) throw argumentError(`Unknown rounding mode. Valid values are: ${ROUNDING.join(', ')}.`)
  return mkFloat(roundTo(n, Math.min(places, 300), m) + 0)
}, { min: 1 })

function roundTo(n: number, places: number, mode: string): number {
  // Without a precision, ties go towards positive infinity.
  if (mode === 'JAVA') return Math.round(n)
  const digits = decimalDigits(Math.abs(n))
  const cut = digits.int.length + places
  const all = digits.int + digits.frac
  if (cut >= all.length) return n
  const keep = BigInt(all.slice(0, cut) || '0')
  const rest = all.slice(cut)
  const first = Number(rest[0])
  const exactHalf = first === 5 && /^0*$/.test(rest.slice(1))
  const any = /[1-9]/.test(rest)
  let up: boolean
  switch (mode) {
    case 'UP': up = any; break
    case 'DOWN': up = false; break
    case 'CEILING': up = any && n > 0; break
    case 'FLOOR': up = any && n < 0; break
    case 'HALF_UP': up = first >= 5; break
    case 'HALF_DOWN': up = first > 5 || (first === 5 && !exactHalf); break
    case 'HALF_EVEN': up = first > 5 || (first === 5 && (!exactHalf || keep % 2n === 1n)); break
    default: throw argumentError(`Unknown rounding mode. Valid values are: CEILING, FLOOR, UP, DOWN, HALF_EVEN, HALF_UP, HALF_DOWN, UNNECESSARY.`)
  }
  const s = String(keep + (up ? 1n : 0n)).padStart(places + 1, '0')
  const value = Number(places === 0 ? s : `${s.slice(0, -places)}.${s.slice(-places)}`)
  return n < 0 ? -value : value
}
/** Decimal digits of the shortest text that reads back as `n`, like Java's BigDecimal.valueOf. */
function decimalDigits(n: number): { int: string; frac: string } {
  const [mantissa, exp] = n.toExponential().split('e') as [string, string]
  const digits = mantissa.replace('.', '')
  const point = 1 + Number(exp)
  if (point <= 0) return { int: '', frac: '0'.repeat(-point) + digits }
  return { int: digits.padEnd(point, '0').slice(0, point), frac: digits.slice(point) }
}

// ---------------------------------------------------------------- strings
const SURROGATE = /[\ud800-\udfff]/
/** Text as code points when it has characters outside the basic plane. */
function chars(s: string): string | string[] {
  return SURROGATE.test(s) ? [...s] : s
}
export function textLength(s: string): number {
  return SURROGATE.test(s) ? [...s].length : s.length
}
function sliceText(s: string, from: number, to?: number): string {
  const c = chars(s)
  return typeof c === 'string' ? c.slice(from, to) : c.slice(from, to).join('')
}
function str(fn: string, v: unknown): string {
  if (typeof v !== 'string') throw bad(fn, 'a String', v)
  return v
}
function count(fn: string, v: unknown): number {
  if (!isInt(v)) throw bad(fn, 'an Integer', v)
  return Number(v)
}
/** A position or length. Neo4j cuts the fraction off here, which lets drivers that send every number as FLOAT work. */
export function whole(v: unknown): Int | null {
  return isInt(v) ? v : isFloat(v) ? doubleToInt(toDouble(v)) : null
}
function position(fn: string, v: unknown): number {
  const n = whole(v)
  if (n === null) throw bad(fn, 'an Integer', v)
  return Number(n)
}
const S = 'String'
def(S, 'toLower', [T.STR], T.STR, ([s]) => str('toLower', s).toLowerCase())
def(S, 'toUpper', [T.STR], T.STR, ([s]) => str('toUpper', s).toUpperCase())
alias('lower', 'toLower')
alias('upper', 'toUpper')
const trimmer = (left: boolean, right: boolean) => ([s, set]: unknown[]): string => {
  const text = str('trim', s)
  if (set === undefined) return (left ? (right ? text.trim() : text.trimStart()) : text.trimEnd())
  const drop = new Set(str('trim', set))
  const c = [...text]
  let a = 0, b = c.length
  if (left) while (a < b && drop.has(c[a]!)) a++
  if (right) while (b > a && drop.has(c[b - 1]!)) b--
  return c.slice(a, b).join('')
}
def(S, 'trim', [T.STR], T.STR, trimmer(true, true))
def(S, 'btrim', [T.STR, T.STR], T.STR, trimmer(true, true), { min: 1 })
def(S, 'ltrim', [T.STR, T.STR], T.STR, trimmer(true, false), { min: 1 })
def(S, 'rtrim', [T.STR, T.STR], T.STR, trimmer(false, true), { min: 1 })
def(S, 'replace', [T.STR, T.STR, T.STR, T.INT], T.STR, ([s, from, to, limit]) => {
  const text = str('replace', s), a = str('replace', from), b = str('replace', to)
  if (limit === undefined) return text.split(a === '' ? /(?:)/u : a).length === 1 && a !== '' ? text : a === '' ? b + [...text].map((c) => c + b).join('') : text.split(a).join(b)
  let rest = count('replace', limit), at = 0, out = ''
  for (;;) {
    const i = rest-- > 0 ? text.indexOf(a, at) : -1
    if (i < 0) return out + text.slice(at)
    out += text.slice(at, i) + b
    at = i + a.length
  }
}, { min: 3 })
def(S, 'substring', [T.STR, T.INT, T.INT], T.STR, ([s, start, length]) => {
  const from = position('substring', start)
  const n = length === undefined ? undefined : position('substring', length)
  if (from < 0 || (n !== undefined && n < 0)) throw argumentError('Cannot handle negative start index nor negative length')
  return sliceText(str('substring', s), from, n === undefined ? undefined : from + n)
}, { min: 2 })
def(S, 'left', [T.STR, T.INT], T.STR, ([s, n]) => {
  const k = position('left', n)
  if (k < 0) throw argumentError('Cannot handle negative length')
  return sliceText(str('left', s), 0, k)
})
def(S, 'right', [T.STR, T.INT], T.STR, ([s, n]) => {
  const k = position('right', n)
  if (k < 0) throw argumentError('Cannot handle negative length')
  const text = str('right', s)
  return k === 0 ? '' : k >= textLength(text) ? text : sliceText(text, -k)
})
def(S, 'split', [T.STR, T.STR | T.LIST], T.LIST, ([s, sep]) => {
  const text = str('split', s)
  if (Array.isArray(sep)) {
    if (sep.includes(null)) return null
    for (const x of sep) str('split', x)
    const seps = (sep as string[]).slice().sort((a, b) => b.length - a.length)
    const out: string[] = []
    let at = 0, i = 0
    while (i < text.length) {
      const hit = seps.find((x) => x !== '' && text.startsWith(x, i))
      if (hit === undefined) i++
      else {
        out.push(text.slice(at, i))
        at = i += hit.length
      }
    }
    return [...out, text.slice(at)]
  }
  const by = str('split', sep)
  if (by === '') return text === '' ? [''] : [...text]
  return text.split(by)
})
def(S, 'normalize', [T.STR, T.STR], T.STR, ([s, form]) => {
  if (form !== undefined && !/^NFK?[CD]$/.test(str('normalize', form))) throw argumentError('Invalid normal form, expected NFC, NFD, NFKC, NFKD')
  return str('normalize', s).normalize(form as string | undefined)
}, { min: 1 })
const lengthOf = (fn: string) => ([v]: unknown[]): number => textLength(str(fn, v))
def('Scalar', 'char_length', [T.STR], T.INT, lengthOf('char_length'))
def('Scalar', 'character_length', [T.STR], T.INT, lengthOf('character_length'))
def('Scalar', 'size', [T.STR | T.LIST | T.VECTOR], T.INT, ([v]) => {
  if (typeof v === 'string') return textLength(v)
  if (Array.isArray(v)) return v.length
  if (v instanceof Vector) return v.values.length
  throw bad('size', 'a String or List', v)
})
def('Scalar', 'cardinality', [T.LIST | T.MAP | T.PATH], T.INT, ([v]) => (Array.isArray(v) ? v.length : v instanceof Map ? v.size : v instanceof PathRecord ? v.nodes.length + v.rels.length : (() => { throw bad('cardinality', 'a List', v) })()))
def(S, 'string.join', [T.LIST, T.STR], T.STR, ([l, sep]) => (l as unknown[]).map((x) => str('string.join', x)).join(sep === undefined ? '' : str('string.join', sep)), { min: 1 })
def(S, 'string.indexOf', [T.STR, T.STR], T.INT, ([s, x]) => {
  const text = str('string.indexOf', s)
  const i = text.indexOf(str('string.indexOf', x))
  return i <= 0 ? i : textLength(text.slice(0, i))
})
def(S, 'string.regexReplace', [T.STR, T.STR, T.STR], T.STR, ([s, re, to]) => replaceAll(str('string.regexReplace', s), str('string.regexReplace', re), str('string.regexReplace', to)))

// ---------------------------------------------------------------- conversion
export function toText(v: unknown): string | null {
  switch (typeof v) {
    case 'string': return v
    case 'boolean': case 'bigint': return String(v)
    case 'number': return Number.isInteger(v) ? String(v) : formatFloat(v)
  }
  if (v === null) return null
  if (v instanceof Float || isTemporal(v) || v instanceof Duration || v instanceof Point) return v.toString()
  return undefined as unknown as null
}
/** Text of any value. Strings inside lists and maps are not quoted. */
function anyText(v: unknown, ctx: Exec): string {
  const s = toText(v)
  if (typeof s === 'string') return s
  if (v === null) return 'null'
  if (Array.isArray(v)) return `[${v.map((x) => anyText(x, ctx)).join(', ')}]`
  if (v instanceof Map) return `{${[...v].map(([k, x]) => `${k}: ${anyText(x, ctx)}`).join(', ')}}`
  const node = (n: NodeRecord): string => `(${ctx.tx.labels(n).names.map((l) => `:${l}`).join('')})`
  const rel = (r: RelRecord): string => `[:${ctx.tx.graph.types.names[r.type]!}]`
  if (v instanceof NodeRecord) return node(v)
  if (v instanceof RelRecord) return rel(v)
  if (v instanceof PathRecord) return v.nodes.map((n, i) => (i === 0 ? '' : v.rels[i - 1]!.start === n ? `<-${rel(v.rels[i - 1]!)}-` : `-${rel(v.rels[i - 1]!)}->`) + node(n)).join('')
  return formatValue(v)
}
def('Scalar', 'toString', [ANY], T.STR, ([v], ctx) => anyText(v, ctx))
def('Scalar', 'toStringOrNull', [ANY], T.STR, ([v], ctx) => anyText(v, ctx))
const FLOAT_TEXT = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?[fFdD]?\s*$/
function parseFloatText(s: string): number | Float | null {
  if (FLOAT_TEXT.test(s)) return mkFloat(Number(s.trim().replace(/[fFdD]$/, '')))
  if (OTHER_BASE.test(s.trim())) {
    const n = parseIntText(s)
    return n === null ? null : mkFloat(Number(n))
  }
  const m = /^\s*([+-]?)(NaN|Infinity)\s*$/.exec(s)
  return m ? (m[2] === 'NaN' ? NaN : m[1] === '-' ? -Infinity : Infinity) : null
}
const OTHER_BASE = /^[+-]?0(x[\da-fA-F]+|o[0-7]+)$/
function parseIntText(s: string): Int | null {
  const t = s.trim().replace(/(?<=\d)_(?=\d)/g, '')
  if (OTHER_BASE.test(t)) {
    const n = BigInt(t.replace(/^[+-]/, '')) * (t.startsWith('-') ? -1n : 1n)
    return BigInt.asIntN(64, n) === n ? normInt(n) : null
  }
  if (/^[+-]?\d+$/.test(t)) {
    try {
      return normInt(BigInt(t.replace(/^\+/, '')))
    } catch {
      throw argumentError(`integer, ${t}, is too large`)
    }
  }
  const f = parseFloatText(s)
  return f === null ? null : floatToInt(toDouble(f))
}
function floatToInt(x: number): Int | null {
  if (Number.isNaN(x)) return 0
  if (x >= 9223372036854775807) return INT64_MAX
  if (x <= -9223372036854775808) return INT64_MIN
  return doubleToInt(x)
}
function convertInt(v: unknown): Int | null | undefined {
  if (v === null || isInt(v)) return v as Int | null
  if (isFloat(v)) return floatToInt(toDouble(v))
  if (typeof v === 'boolean') return v ? 1 : 0
  return typeof v === 'string' ? parseIntText(v) : undefined
}
function convertFloat(v: unknown): number | Float | null | undefined {
  if (v === null) return null
  if (isNumber(v)) return isFloat(v) ? v : mkFloat(toDouble(v))
  return typeof v === 'string' ? parseFloatText(v) : undefined
}
function convertBool(v: unknown): boolean | null | undefined {
  if (v === null || typeof v === 'boolean') return v
  if (isInt(v)) return v != 0
  if (typeof v !== 'string') return undefined
  const t = v.trim().toLowerCase()
  return t === 'true' ? true : t === 'false' ? false : null
}
const converters: [string, number, number, string, (v: unknown) => unknown][] = [
  ['toInteger', T.BOOL | NUM | T.STR | T.LIST, T.INT, 'a String, Float, Integer or Boolean', convertInt],
  ['toFloat', NUM | T.STR, T.FLOAT, 'a String, Float or Integer', convertFloat],
  ['toBoolean', T.BOOL | T.INT | T.STR, T.BOOL, 'a Boolean, Integer or String', convertBool],
]
for (const [name, accepts, ret, expected, convert] of converters) {
  def('Scalar', name, [accepts], ret, ([v]) => {
    const r = convert(v)
    if (r === undefined) throw bad(name, expected, v)
    return r
  })
  def('Scalar', `${name}OrNull`, [ANY], ret, ([v]) => convert(v) ?? null)
  def('List', `${name}List`, [name === 'toBoolean' ? T.LIST : T.LIST | T.VECTOR], T.LIST, ([l]) =>
    (l instanceof Vector ? Array.from(l.values, (x) => (l.type.startsWith('FLOAT') ? mkFloat(x) : x)) : list(`${name}List`, l)).map((v) => convert(v) ?? null))
}
// Neo4j writes 'null' here, although its manual says null.
def('List', 'toStringList', [T.LIST], T.LIST, ([l], ctx) => (l as unknown[]).map((v) => anyText(v, ctx)))
def('Scalar', 'valueType', [ANY], T.STR, ([v]) => valueTypeName(v), { nulls: true })
def('Scalar', 'nullIf', [ANY, ANY], ANY, ([a, b]) => (equals(a, b) === true ? null : a), { nulls: true })
def('Scalar', 'coalesce', [ANY], ANY, (args) => args.find((a) => a !== null) ?? null, { nulls: true, variadic: true })
def('Scalar', 'timestamp', [], T.INT, (_, ctx) => ctx.statementTime.getTime())
def('Scalar', 'randomUUID', [], T.STR, () => randomUUID(), { volatile: true })
def('Scalar', 'uuid', [], T.STR, () => randomUUID(), { volatile: true })

// ---------------------------------------------------------------- lists
const L = 'List'
function list(fn: string, v: unknown): unknown[] {
  if (Array.isArray(v)) return v
  throw bad(fn, 'a List', v)
}
def(L, 'head', [T.LIST], ANY, ([l]) => list('head', l)[0] ?? null)
def(L, 'last', [T.LIST], ANY, ([l]) => list('last', l).at(-1) ?? null)
def(L, 'tail', [T.LIST], T.LIST, ([l]) => list('tail', l).slice(1))
def(L, 'reverse', [ANY], T.LIST | T.STR, ([v]) => {
  if (typeof v === 'string') return [...v].reverse().join('')
  if (Array.isArray(v)) return v.slice().reverse()
  throw typeError("Invalid input for function 'reverse()': Expected a string or a list; consider converting the value to a string with toString() or creating a list.", 'InvalidArgumentValue')
})
const MAX_LIST = 100_000_000
export function rangeBounds(args: unknown[]): { from: Int; to: Int; step: Int } {
  const [a, b, s] = args
  for (const [i, x] of args.entries()) if (x === null) throw typeError(`Invalid input for ${['start', 'end', 'step'][i]} value in function 'range()': Expected a numeric value but got: NO_VALUE`)
  const [from, to, step] = [a, b, s ?? 1].map((x) => {
    const n = whole(x)
    if (n === null) throw bad('range', 'an Integer', x)
    return n
  })
  if (step === 0) throw argumentError("Step argument to 'range()' cannot be zero", 'NumberOutOfRange')
  return { from, to, step }
}
def(L, 'range', [T.INT, T.INT, T.INT], T.LIST, (args) => {
  const { from, to, step } = rangeBounds(args)
  if (step > 0 ? from > to : from < to) return []
  // Subtract before converting to Number so close int64 endpoints stay distinct.
  const n = (BigInt(to) - BigInt(from)) / BigInt(step) + 1n
  if (n > MAX_LIST) throw new Neo4jError('Neo.TransientError.General.OutOfMemoryError', `range() would create a list with ${n} entries. UNWIND range(...) does not build the list.`, { gqlStatus: '50N42' })
  countList(Number(n))
  const out: Int[] = []
  if (typeof from === 'number' && typeof to === 'number' && typeof step === 'number') {
    if (step > 0) for (let i = from; i <= to; i += step) out.push(i)
    else for (let i = from; i >= to; i += step) out.push(i)
  } else {
    const st = BigInt(step), end = BigInt(to)
    for (let i = BigInt(from); st > 0n ? i <= end : i >= end; i += st) out.push(normInt(i))
  }
  return out
}, { min: 2, nulls: true })
def('Predicate', 'isEmpty', [T.LIST | T.MAP | T.STR | T.NODE | T.REL], T.BOOL, ([v]) => {
  if (typeof v === 'string' || Array.isArray(v)) return v.length === 0
  if (v instanceof Map) return v.size === 0
  throw bad('isEmpty', 'a List, Map, or String', v)
})
def(L, 'coll.distinct', [T.LIST], T.LIST, ([l]) => [...new Map(list('coll.distinct', l).map((x) => [groupKey(x), x])).values()])
def(L, 'coll.flatten', [T.LIST, T.INT], T.LIST, ([l, depth]) => {
  const d = depth === undefined ? 1 : count('coll.flatten', depth)
  if (d < 0) throw argumentError('Depth cannot be negative')
  return list('coll.flatten', l).flat(Math.min(d, 1000))
}, { min: 1 })
def(L, 'coll.indexOf', [T.LIST, ANY], T.INT, ([l, v]) => list('coll.indexOf', l).findIndex((x) => equals(x, v) === true))
def(L, 'coll.insert', [T.LIST, T.INT, ANY], T.LIST, ([l, i, v]) => {
  if (l === null || i === null) return null
  const xs = list('coll.insert', l), at = count('coll.insert', i)
  if (at < 0 || at > xs.length) throw argumentError(`Index ${at} is out of bounds for a list with ${xs.length} entries`)
  return xs.toSpliced(at, 0, v)
}, { nulls: true })
def(L, 'coll.remove', [T.LIST, T.INT], T.LIST, ([l, i]) => {
  const xs = list('coll.remove', l), at = count('coll.remove', i)
  if (at < 0 || at >= xs.length) throw argumentError(`Index ${at} is out of bounds for a list with ${xs.length} entries`)
  return xs.toSpliced(at, 1)
})
def(L, 'coll.max', [T.LIST], ANY, ([l]) => {
  // null is the greatest of all values.
  const xs = list('coll.max', l)
  return xs.length === 0 ? null : xs.reduce((m: unknown, x) => (compareOrder(x, m) > 0 ? x : m))
})
def(L, 'coll.min', [T.LIST], ANY, ([l]) => list('coll.min', l).reduce((m: unknown, x) => (x === null ? m : m === null || compareOrder(x, m) < 0 ? x : m), null))
def(L, 'coll.sort', [T.LIST], T.LIST, ([l]) => list('coll.sort', l).slice().sort(compareOrder))
def(L, 'coll.zip', [T.LIST, T.LIST], T.LIST, ([a, b]) => {
  const y = list('coll.zip', b)
  return list('coll.zip', a).slice(0, y.length).map((x, i) => [x, y[i]])
})
function membership(values: unknown[], probes: unknown[]): (x: unknown) => boolean {
  // Avoid allocating an index for short lists or a single lookup.
  if (values.length < 16 || probes.length < 4) return (x) => {
    const key = groupKey(x)
    return values.some((y) => groupKey(y) === key)
  }
  // Index only the prefix visited, so an early match can still stop the scan.
  const seen = new Set<unknown>()
  let next = 0
  return (x) => {
    const key = groupKey(x)
    // Set considers NaN equal to itself, unlike the strict comparison above.
    if (Number.isNaN(key)) return false
    if (seen.has(key)) return true
    while (next < values.length) {
      const candidate = groupKey(values[next++])
      seen.add(candidate)
      if (candidate === key) return true
    }
    return false
  }
}
for (const name of ['coll.hasAllOf', 'coll.hasAnyOf', 'coll.hasNoneOf']) {
  def(L, name, [T.LIST, T.LIST], T.BOOL, ([a, b]) => {
    const probes = list(name, b)
    const has = membership(list(name, a), probes)
    if (name === 'coll.hasAllOf') return probes.every(has)
    const any = probes.some(has)
    return name === 'coll.hasAnyOf' ? any : !any
  })
}

// ---------------------------------------------------------------- graph values
const G = 'Scalar'
export function elementIdOf(ctx: { db: { id: string } }, v: NodeRecord | RelRecord): string {
  return `${v instanceof NodeRecord ? 4 : 5}:${ctx.db.id}:${v.id}`
}
/** Reads the numeric id back out of an element id. -1 when it belongs elsewhere. */
export function parseElementId(ctx: { db: { id: string } }, text: string, kind: 4 | 5): number {
  const prefix = `${kind}:${ctx.db.id}:`
  if (text.startsWith(prefix) && /^\d{1,15}$/.test(text.slice(prefix.length))) return Number(text.slice(prefix.length))
  return -1
}
def(G, 'id', [T.NODE | T.REL], T.INT, ([v]) => {
  if (v instanceof NodeRecord || v instanceof RelRecord) return v.id
  throw bad('id', 'a Node or Relationship', v)
})
def(G, 'elementId', [T.NODE | T.REL], T.STR, ([v], ctx) => {
  if (v instanceof NodeRecord || v instanceof RelRecord) return elementIdOf(ctx, v)
  throw bad('elementId', 'a Node or Relationship', v)
})
def(G, 'type', [T.REL], T.STR, ([v], ctx) => {
  if (v instanceof RelRecord) return ctx.tx.graph.types.names[v.type]
  throw bad('type', 'a Relationship', v)
})
def(L, 'labels', [T.NODE], T.LIST, ([v], ctx) => {
  if (v instanceof NodeRecord) return ctx.tx.labels(v).names.slice()
  throw bad('labels', 'a Node', v)
})
def(G, 'startNode', [T.REL], T.NODE, ([v]) => {
  if (v instanceof RelRecord) return v.start
  throw bad('startNode', 'a Relationship', v)
})
def(G, 'endNode', [T.REL], T.NODE, ([v]) => {
  if (v instanceof RelRecord) return v.end
  throw bad('endNode', 'a Relationship', v)
})
export function propertiesOf(tx: Transaction, v: NodeRecord | RelRecord): Map<string, unknown> {
  const { shape, values } = tx.props(v)
  return new Map(shape.keys.map((k, i) => [k, values[i]]))
}
const ENTITY = T.NODE | T.REL | T.MAP
def(G, 'properties', [ENTITY], T.MAP, ([v], ctx) => {
  if (v instanceof Map) return v
  if (v instanceof NodeRecord || v instanceof RelRecord) return propertiesOf(ctx.tx, v)
  throw bad('properties', 'a Node, Relationship or Map', v)
})
def(L, 'keys', [ENTITY], T.LIST, ([v], ctx) => {
  if (v instanceof Map) return [...v.keys()]
  if (v instanceof NodeRecord || v instanceof RelRecord) return ctx.tx.props(v).shape.keys.slice()
  throw bad('keys', 'a Node, Relationship or Map', v)
})
def(L, 'nodes', [T.PATH], T.LIST, ([v]) => {
  if (v instanceof PathRecord) return v.nodes.slice()
  throw bad('nodes', 'a Path', v)
})
def(L, 'relationships', [T.PATH], T.LIST, ([v]) => {
  if (v instanceof PathRecord) return v.rels.slice()
  throw bad('relationships', 'a Path', v)
})
alias('rels', 'relationships')
const pathLength = (fn: string) => ([v]: unknown[]): number => {
  if (v instanceof PathRecord) return v.rels.length
  throw bad(fn, 'a Path', v)
}
def(G, 'length', [T.PATH], T.INT, pathLength('length'))
def(G, 'path_length', [T.PATH], T.INT, pathLength('path_length'))
/** Number of relationships; used by the planner for `COUNT { (n)-->() }`. */
export function degreeOf(ctx: Exec, n: NodeRecord, dir: 'out' | 'in' | 'both', types: readonly number[] | null): number {
  return ctx.tx.degree(n, dir, types)
}
def(G, 'linenumber', [], T.INT, (_, ctx) => ctx.csv?.line ?? null, { volatile: true })
def(G, 'file', [], T.STR, (_, ctx) => ctx.csv?.file ?? null, { volatile: true })

// ---------------------------------------------------------------- temporal
const statementClock = (ctx: Exec): [number, number] => split(ctx.statementTime)
function split(d: Date): [number, number] {
  const ms = d.getTime()
  return [Math.floor(ms / 1000), (((ms % 1000) + 1000) % 1000) * 1_000_000]
}
function realtime(): [number, number] {
  const us = Math.floor((performance.timeOrigin + performance.now()) * 1000)
  return [Math.floor(us / 1e6), (us % 1e6) * 1000]
}
const EMPTY_MAP: ReadonlyMap<string, unknown> = new Map()
function onlyZone(m: ReadonlyMap<string, unknown>): ReturnType<typeof parseZone> | undefined {
  return m.size === 1 && typeof m.get('timezone') === 'string' ? parseZone(m.get('timezone') as string) : undefined
}
const failedCall = (message: string, gqlStatus: string, options: { description?: string; gqlCause?: { gqlStatus: string; description: string } } = {}): Neo4jError =>
  new Neo4jError('Neo.ClientError.Procedure.ProcedureCallFailed', message, { gqlStatus, ...options })
/** A call with values that the function does not take, which only shows when it runs. */
function wrongCall(name: string, ...given: unknown[]): Neo4jError {
  const between = /^duration\.(.)(.*)$/.exec(name)
  const signature = between ? `${name}(from :: ANY, to :: ANY) :: DURATION`
    : `${name}(input${name === 'duration' ? '' : ' = DEFAULT_TEMPORAL_ARGUMENT'} :: ANY, pattern = DEFAULT_TEMPORAL_ARGUMENT :: STRING) :: ${CALLS[name]![1]}`
  const input = given.map(debugValue)
  if (!between) input.push('String("DEFAULT_TEMPORAL_ARGUMENT")')
  return failedCall(`Invalid call signature for ${between ? between[1]!.toUpperCase() + between[2]! : CALLS[name]![0]}: Provided input was [${input.join(', ')}]`, '42001', {
    gqlCause: { gqlStatus: '42I51', description: `error: syntax error or access rule violation - invalid call signature. The procedure or function ${name}() must have the signature: ${signature}.` },
  })
}
const CALLS: Record<string, [string, string]> = {
  date: ['DateFunction', 'DATE'], localtime: ['LocalTimeFunction', 'LOCAL TIME'], time: ['TimeFunction', 'ZONED TIME'], localdatetime: ['LocalDateTimeFunction', 'LOCAL DATETIME'], datetime: ['DateTimeFunction', 'ZONED DATETIME'],
  duration: ['DurationFunction', 'DURATION'],
}
function patternInput(name: string, v: unknown): string {
  if (typeof v === 'string') return v
  throw failedCall('A pattern can only be used in conjunction with a `STRING` input.', '53N33', {
    description: `error: function exception - function invocation failed. Failed to invoke function ${name}() caused by: A pattern can only be used in conjunction with a \`STRING\` input.`,
  })
}
const temporalTypes: [string, TemporalKind, number][] = [['date', 'date', T.DATE], ['localtime', 'localtime', T.LTIME], ['time', 'time', T.TIME], ['localdatetime', 'localdatetime', T.LDT], ['datetime', 'datetime', T.DT]]
for (const [name, kind, ret] of temporalTypes) {
  const now = (clock: [number, number], zone?: ReturnType<typeof parseZone>): unknown => temporalNow(kind, clock[0], clock[1], zone)
  def('Temporal', name, [ANY, T.STR], ret, ([v, pattern], ctx) => {
    if (v === undefined) return now(statementClock(ctx))
    if (pattern !== undefined) return parseTemporal(kind, patternInput(name, v), str(name, pattern))
    if (typeof v === 'string') return temporalFromString(kind, v)
    if (isTemporal(v)) return temporalFromTemporal(kind, v)
    if (v instanceof Map) {
      const zone = onlyZone(v)
      if (zone) return now(statementClock(ctx), zone)
      return temporalFromMap(kind, v)
    }
    throw wrongCall(name, v)
  }, { min: 0 })
  for (const source of ['transaction', 'statement', 'realtime'] as const) {
    def('Temporal', `${name}.${source}`, [T.STR], ret, ([zone], ctx) =>
      now(source === 'realtime' ? realtime() : source === 'statement' ? statementClock(ctx) : split(ctx.transactionTime), zone === undefined ? undefined : parseZone(str(name, zone))), { min: 0, volatile: source === 'realtime' })
  }
  def('Temporal', `${name}.truncate`, [T.STR, TEMPORAL, T.MAP], ret, ([unit, v, fields], ctx) => {
    const value = v === undefined ? temporalNow(kind, ...statementClock(ctx)) : v
    if (!isTemporal(value)) throw bad(`${name}.truncate`, 'a temporal value', v)
    return truncateTemporal(kind, str(`${name}.truncate`, unit), value, (fields as Map<string, unknown> | undefined) ?? EMPTY_MAP)
  }, { min: 1 })
}
alias('local_time', 'localtime')
alias('zoned_time', 'time')
alias('local_datetime', 'localdatetime')
alias('zoned_datetime', 'datetime')
def('Temporal', 'datetime.fromepoch', [NUM, NUM], T.DT, ([s, n]) => dateTimeFromEpoch(numArg('datetime.fromepoch', s), numArg('datetime.fromepoch', n)))
def('Temporal', 'datetime.fromepochmillis', [NUM], T.DT, ([ms]) => DateTime.fromDate(new Date(numArg('datetime.fromepochmillis', ms))))
def('Temporal', 'duration', [ANY, T.STR], T.DUR, ([v, pattern]) => {
  if (pattern !== undefined) return parseDurationPattern(patternInput('duration', v), str('duration', pattern))
  if (v instanceof Duration) return v
  if (typeof v === 'string') return parseDuration(v)
  if (!(v instanceof Map)) throw wrongCall('duration', v)
  const given = new Map([...v].filter(([, x]) => x !== null))
  if (given.size === 0) throw argumentError('At least one temporal unit must be specified.')
  return durationFromFields(given as Map<string, unknown>)
}, { min: 1 })
for (const [name, unit] of [['between', 'all'], ['inMonths', 'months'], ['inDays', 'days'], ['inSeconds', 'seconds']] as [string, BetweenUnit][]) {
  def('Temporal', `duration.${name}`, [ANY, ANY], T.DUR, ([a, b]) => {
    if (!isTemporal(a) || !isTemporal(b)) throw wrongCall(`duration.${name}`, a, b)
    return durationBetween(a, b, unit)
  })
}
alias('duration_between', 'duration.between')
def('Temporal', 'format', [TEMPORAL | T.DUR, T.STR], T.STR, ([v, pattern]) => {
  if (!(v instanceof Duration) && !isTemporal(v)) throw bad('format', 'a temporal value', v)
  if (pattern === undefined) return v.toString()
  return v instanceof Duration ? formatDuration(v, str('format', pattern)) : formatTemporal(v, str('format', pattern))
}, { min: 1 })

// ---------------------------------------------------------------- spatial
def('Spatial', 'point', [T.MAP | T.NODE | T.REL], T.POINT, ([m], ctx) => {
  if (m instanceof Point) return m
  if (m instanceof NodeRecord || m instanceof RelRecord) return pointFromMap(propertiesOf(ctx.tx, m)!)
  if (!(m instanceof Map)) throw bad('point', 'a Map', m)
  return pointFromMap(m)
})
def('Spatial', 'point.distance', [ANY, ANY], T.FLOAT, ([a, b]) => {
  if (!(a instanceof Point) || !(b instanceof Point)) return null
  const d = pointDistance(a, b)
  return d === null ? null : mkFloat(d)
})
def('Spatial', 'point.withinBBox', [ANY, ANY, ANY], T.BOOL, ([p, lo, hi]) => (p instanceof Point && lo instanceof Point && hi instanceof Point ? pointWithinBox(p, lo, hi) : null))

// ---------------------------------------------------------------- vectors
const VECTOR_TYPES: Record<string, VectorType> = {
  FLOAT64: 'FLOAT64', FLOAT: 'FLOAT64', FLOAT32: 'FLOAT32', INTEGER64: 'INTEGER64', INT64: 'INTEGER64', INTEGER: 'INTEGER64', INT: 'INTEGER64', 'SIGNED INTEGER': 'INTEGER64', INTEGER32: 'INTEGER32',
  INT32: 'INTEGER32', INTEGER16: 'INTEGER16', INT16: 'INTEGER16', INTEGER8: 'INTEGER8', INT8: 'INTEGER8',
}
const INT_LIMIT: Partial<Record<VectorType, number>> = { INTEGER8: 127, INTEGER16: 32767, INTEGER32: 2147483647, INTEGER64: Number.MAX_SAFE_INTEGER }
def('Vector', 'vector', [T.LIST | T.STR, T.INT, T.STR], T.VECTOR, ([v, dim, typeName]) => {
  const type = VECTOR_TYPES[String(typeName).replace(/ NOT NULL$/, '')]
  if (!type) throw argumentError(`Unknown vector coordinate type: ${String(typeName)}`)
  let items: unknown[]
  if (typeof v === 'string') {
    try {
      items = (JSON.parse(v) as number[]).map((x) => (Number.isInteger(x) ? x : mkFloat(x)))
    } catch {
      throw argumentError(`Cannot parse vector: ${v}`)
    }
  } else items = list('vector', v)
  const n = count('vector', dim)
  if (n < 1 || n > 4096) throw argumentError(`Vector dimension must be between 1 and 4096, got ${n}`)
  if (items.length !== n) throw argumentError(`Expected ${n} vector coordinates, got ${items.length}`)
  const limit = INT_LIMIT[type]
  const out = items.map((x) => {
    let d = numArg('vector', x)
    if (limit !== undefined) d = Math.trunc(d)
    else if (type === 'FLOAT32') d = Math.fround(d)
    if (!Number.isFinite(d) || (limit !== undefined && (d > limit || d < -limit - 1))) throw arithmeticError(`Vector coordinate ${String(x)} is outside the range of ${type}`)
    return d
  })
  return new Vector(type, out)
})
def('Vector', 'vector_dimension_count', [T.VECTOR], T.INT, ([v]) => (v as Vector).values.length)
for (const kind of ['cosine', 'euclidean'] as const) {
  def('Vector', `vector.similarity.${kind}`, [T.LIST | T.VECTOR, T.LIST | T.VECTOR], T.FLOAT, ([a, b]) => {
    const x = toFloats(a), y = toFloats(b)
    if (!x || !y) throw argumentError(`Invalid input for 'vector.similarity.${kind}()': the arguments must be lists of numbers`)
    if (x.length !== y.length || x.length === 0) throw argumentError(`Invalid input for 'vector.similarity.${kind}()': The supplied vectors do not have the same number of dimensions.`)
    const s = similarity(kind, x, y)
    if (s === null) throw argumentError(`Invalid input for 'vector.similarity.${kind}()': The vectors must have a positive and finite l2-norm.`)
    return mkFloat(Math.fround(s))
  })
}
const numbersOf = (fn: string, v: unknown): number[] => {
  if (v instanceof Vector) return [...v.values]
  throw bad(fn, 'a Vector', v)
}
def('Vector', 'vector_norm', [T.VECTOR, T.STR], T.FLOAT, ([v, metric]) => {
  const xs = numbersOf('vector_norm', v)
  return mkFloat(metric === 'MANHATTAN' ? xs.reduce((s, x) => s + Math.abs(x), 0) : Math.hypot(...xs))
})
def('Vector', 'vector_distance', [T.VECTOR, T.VECTOR, T.STR], T.FLOAT, ([a, b, metric]) => {
  const x = numbersOf('vector_distance', a), y = numbersOf('vector_distance', b)
  if (x.length !== y.length) throw argumentError('The vectors do not have the same number of dimensions.')
  const sum = (f: (p: number, q: number) => number): number => x.reduce((s, p, i) => s + f(p, y[i]!), 0)
  const dotp = sum((p, q) => p * q)
  switch (metric) {
    case 'EUCLIDEAN': return mkFloat(Math.sqrt(sum((p, q) => (p - q) ** 2)))
    case 'EUCLIDEAN_SQUARED': return mkFloat(sum((p, q) => (p - q) ** 2))
    case 'MANHATTAN': return mkFloat(sum((p, q) => Math.abs(p - q)))
    case 'HAMMING': return mkFloat(sum((p, q) => (p === q ? 0 : 1)))
    case 'DOT': return mkFloat(-dotp)
    case 'COSINE': return mkFloat(1 - dotp / (Math.hypot(...x) * Math.hypot(...y)))
  }
  throw argumentError(`Unknown vector metric: ${String(metric)}`)
})
export { scalarTypeOf }

/** Aggregating functions, which the planner handles itself. */
export const AGGREGATES: Record<string, { args: number[]; ret: number }> = {
  count: { args: [ANY], ret: T.INT },
  sum: { args: [NUM | T.DUR], ret: NUM | T.DUR },
  avg: { args: [NUM | T.DUR], ret: T.FLOAT | T.DUR },
  min: { args: [ANY], ret: ANY },
  max: { args: [ANY], ret: ANY },
  collect: { args: [ANY], ret: T.LIST },
  collect_list: { args: [ANY], ret: T.LIST },
  stdev: { args: [NUM], ret: T.FLOAT },
  stdevp: { args: [NUM], ret: T.FLOAT },
  stdev_samp: { args: [NUM], ret: T.FLOAT },
  stdev_pop: { args: [NUM], ret: T.FLOAT },
  percentilecont: { args: [NUM, NUM], ret: T.FLOAT },
  percentiledisc: { args: [NUM, NUM], ret: NUM },
  percentile_cont: { args: [NUM, NUM], ret: T.FLOAT },
  percentile_disc: { args: [NUM, NUM], ret: NUM },
}
