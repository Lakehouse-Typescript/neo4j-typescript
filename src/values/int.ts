import { arithmeticError } from '../errors.ts'

/**
 * How numbers are held inside the engine.
 *
 * - INTEGER: a whole JavaScript `number` in the safe range, or a `bigint` outside it.
 * - FLOAT: a `number` with a fraction (or NaN or Infinity), or a {@link Float} when the value is whole.
 *
 * Most graph work is on small integers, so those stay unboxed, and `1` and `1.0` still differ.
 */
export type Int = number | bigint

/** A FLOAT with a whole value, such as `1.0`. */
export class Float {
  readonly value: number
  constructor(value: number) {
    this.value = value
  }
  valueOf(): number {
    return this.value
  }
  toString(): string {
    return formatFloat(this.value)
  }
  toJSON(): number {
    return this.value
  }
}

export const INT64_MAX = 9223372036854775807n
export const INT64_MIN = -9223372036854775808n

/** Makes a FLOAT, keeping whole values apart from integers. */
export function mkFloat(x: number): number | Float {
  return Number.isInteger(x) ? new Float(x) : x
}

export function isInt(v: unknown): v is Int {
  return typeof v === 'number' ? Number.isInteger(v) : typeof v === 'bigint'
}

export function isFloat(v: unknown): v is number | Float {
  return typeof v === 'number' ? !Number.isInteger(v) : v instanceof Float
}

export function isNumber(v: unknown): v is Int | Float {
  return typeof v === 'number' || typeof v === 'bigint' || v instanceof Float
}

/** Numeric value as a double. Integers beyond 2^53 lose precision. */
export function toDouble(v: number | bigint | Float): number {
  return typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : v.value
}

/** Brings a bigint into canonical form; throws outside the 64-bit range. */
export function normInt(v: bigint, what = 'long overflow'): Int {
  if (v >= -9007199254740991n && v <= 9007199254740991n) return Number(v)
  if (v > INT64_MAX || v < INT64_MIN) throw arithmeticError(what)
  return v
}

export function iadd(a: Int, b: Int): Int {
  if (typeof a === 'number' && typeof b === 'number') {
    const r = a + b
    if (r <= 9007199254740991 && r >= -9007199254740991) return r
  }
  return normInt(BigInt(a) + BigInt(b))
}

export function isub(a: Int, b: Int): Int {
  if (typeof a === 'number' && typeof b === 'number') {
    const r = a - b
    if (r <= 9007199254740991 && r >= -9007199254740991) return r
  }
  return normInt(BigInt(a) - BigInt(b))
}

export function imul(a: Int, b: Int): Int {
  if (typeof a === 'number' && typeof b === 'number') {
    const r = a * b
    if (r <= 9007199254740991 && r >= -9007199254740991) return r === 0 ? 0 : r
  }
  return normInt(BigInt(a) * BigInt(b))
}

export function idiv(a: Int, b: Int): Int {
  if (b === 0) throw arithmeticError('/ by zero', '22012', 'DivisionByZero')
  if (typeof a === 'number' && typeof b === 'number') {
    const r = Math.trunc(a / b)
    // The quotient of two safe integers can round up when it is close to a whole number.
    if (Math.abs(a) < 4503599627370496) return r === 0 ? 0 : r
  }
  return normInt(BigInt(a) / BigInt(b))
}

export function imod(a: Int, b: Int): Int {
  if (b === 0) throw arithmeticError('/ by zero', '22012', 'DivisionByZero')
  if (typeof a === 'number' && typeof b === 'number') {
    const r = a % b
    return r === 0 ? 0 : r
  }
  return normInt(BigInt(a) % BigInt(b))
}

export function ineg(a: Int): Int {
  return typeof a === 'number' ? (a === 0 ? 0 : -a) : normInt(-a)
}

/** Floor division for time arithmetic, where the divisor is positive. */
export function floorDiv(a: number, b: number): number {
  return Math.floor(a / b)
}
export function floorMod(a: number, b: number): number {
  const r = a % b
  return r < 0 ? r + b : r === 0 ? 0 : r
}

export function icmp(a: Int, b: Int): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Whole part of a double as an INTEGER. As in Java, NaN gives 0 and values that do not fit give the nearest INTEGER. */
export function doubleToInt(x: number): Int {
  if (Number.isNaN(x)) return 0
  const t = Math.trunc(x)
  if (Number.isSafeInteger(t)) return t === 0 ? 0 : t
  if (t >= 9223372036854775807) return INT64_MAX
  if (t <= -9223372036854775808) return INT64_MIN
  return normInt(BigInt(t))
}

/** Prints a double the way Java and Cypher do: `1.0`, `1.0E10`, `1.5E-7`. */
export function formatFloat(x: number): string {
  if (Number.isNaN(x)) return 'NaN'
  if (x === Infinity) return 'Infinity'
  if (x === -Infinity) return '-Infinity'
  if (x === 0) return Object.is(x, -0) ? '-0.0' : '0.0'
  const abs = Math.abs(x)
  if (abs >= 1e-3 && abs < 1e7) {
    const s = String(x)
    return s.includes('.') ? s : `${s}.0`
  }
  const [mantissa, exponent] = x.toExponential().split('e') as [string, string]
  return `${mantissa.includes('.') ? mantissa : `${mantissa}.0`}E${exponent.replace('+', '')}`
}
