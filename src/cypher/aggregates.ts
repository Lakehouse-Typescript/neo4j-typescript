import { argumentError, typeError } from '../errors.ts'
import { grow, room } from '../memory.ts'
import { compareOrder, groupKey } from '../values/compare.ts'
import { iadd, isInt, isNumber, mkFloat, toDouble, type Int } from '../values/int.ts'
import { Duration, plusDuration, scaleDuration } from '../values/temporal.ts'
import type { Exec, Fn, Row } from './exec.ts'
import { describe } from './functions.ts'

export interface Aggregator {
  add(row: Row, ctx: Exec): void
  result(): unknown
}

/** Makes a factory for one aggregating call, used once per group. */
export function aggregatorFactory(name: string, args: Fn[], distinct: boolean): () => Aggregator {
  const value = args[0]
  if (!value) return () => new CountRows()
  const make = plain(name, args)
  if (!distinct) return make
  return () => new Distinct(value, make())
}

function plain(name: string, args: Fn[]): () => Aggregator {
  const value = args[0]!
  switch (name) {
    case 'count': return () => new Count(value)
    case 'sum': return () => new Sum(value)
    case 'avg': return () => new Avg(value)
    case 'min': return () => new Extreme(value, -1)
    case 'max': return () => new Extreme(value, 1)
    case 'collect': case 'collect_list': return () => new Collect(value)
    case 'stdev': case 'stdev_samp': return () => new Deviation(value, 1)
    case 'stdevp': case 'stdev_pop': return () => new Deviation(value, 0)
    case 'percentilecont': case 'percentile_cont': return () => new Percentile(value, args[1]!, true)
    case 'percentiledisc': case 'percentile_disc': return () => new Percentile(value, args[1]!, false)
  }
  throw new Error(`unknown aggregate ${name}`)
}

class CountRows implements Aggregator {
  n = 0
  add(): void {
    this.n++
  }
  result(): unknown {
    return this.n
  }
}
class Count implements Aggregator {
  n = 0
  readonly f: Fn
  constructor(f: Fn) {
    this.f = f
  }
  add(row: Row, ctx: Exec): void {
    if (this.f(row, ctx) !== null) this.n++
  }
  result(): unknown {
    return this.n
  }
}
/** Passes each value on once. */
class Distinct implements Aggregator {
  readonly seen = new Set<unknown>()
  readonly f: Fn
  readonly inner: Aggregator
  constructor(f: Fn, inner: Aggregator) {
    this.f = f
    this.inner = inner
  }
  add(row: Row, ctx: Exec): void {
    const k = groupKey(this.f(row, ctx))
    if (this.seen.has(k)) return
    grow(this.seen.size)
    this.seen.add(k)
    this.inner.add(row, ctx)
  }
  result(): unknown {
    return this.inner.result()
  }
}
class Sum implements Aggregator {
  ints: Int = 0
  /** Neumaier summation keeps long sums of doubles exact to the last digits. */
  floats = 0
  carry = 0
  isFloat = false
  duration: Duration | null = null
  readonly f: Fn
  constructor(f: Fn) {
    this.f = f
  }
  add(row: Row, ctx: Exec): void {
    const v = this.f(row, ctx)
    if (v === null) return
    if (isInt(v)) this.ints = iadd(this.ints, v)
    else if (isNumber(v)) {
      const x = toDouble(v)
      this.isFloat = true
      const t = this.floats + x
      if (Number.isFinite(t)) this.carry += Math.abs(this.floats) >= Math.abs(x) ? this.floats - t + x : x - t + this.floats
      this.floats = t
    } else if (v instanceof Duration) this.duration = this.duration ? plusDuration(this.duration, v) : v
    else throw typeError(`sum() can only handle numerical values, duration, and null. Got ${describe(v)}`)
  }
  result(): unknown {
    if (this.duration) {
      if (this.isFloat || this.ints !== 0) throw typeError('sum() cannot mix number and duration')
      return this.duration
    }
    return this.isFloat ? mkFloat(this.floats + (Number.isFinite(this.floats) ? this.carry : 0) + toDouble(this.ints)) : this.ints
  }
}
class Avg implements Aggregator {
  n = 0
  mean = 0
  duration: Duration | null = null
  readonly f: Fn
  constructor(f: Fn) {
    this.f = f
  }
  add(row: Row, ctx: Exec): void {
    const v = this.f(row, ctx)
    if (v === null) return
    this.n++
    if (isNumber(v)) this.mean += (toDouble(v) - this.mean) / this.n
    else if (v instanceof Duration) this.duration = this.duration ? plusDuration(this.duration, v) : v
    else throw typeError(`avg() can only handle numerical values, duration, and null. Got ${describe(v)}`)
  }
  result(): unknown {
    if (this.n === 0) return null
    return this.duration ? scaleDuration(this.duration, this.n, true) : mkFloat(this.mean)
  }
}
class Extreme implements Aggregator {
  best: unknown = null
  readonly f: Fn
  readonly sign: number
  constructor(f: Fn, sign: number) {
    this.f = f
    this.sign = sign
  }
  add(row: Row, ctx: Exec): void {
    const v = this.f(row, ctx)
    if (v === null) return
    if (this.best === null || compareOrder(v, this.best) * this.sign > 0) this.best = v
  }
  result(): unknown {
    return this.best
  }
}
class Collect implements Aggregator {
  readonly items: unknown[] = []
  readonly f: Fn
  /** Length from which on the next larger array is worth a look at the memory. */
  #large = 1 << 19
  constructor(f: Fn) {
    this.f = f
  }
  add(row: Row, ctx: Exec): void {
    const v = this.f(row, ctx)
    if (v === null) return
    if (this.items.length === this.#large) {
      room(12 * this.#large)
      this.#large += this.#large >> 2
    }
    this.items.push(v)
  }
  result(): unknown {
    return this.items
  }
}
class Deviation implements Aggregator {
  n = 0
  mean = 0
  m2 = 0
  readonly f: Fn
  readonly less: number
  constructor(f: Fn, less: number) {
    this.f = f
    this.less = less
  }
  add(row: Row, ctx: Exec): void {
    const v = this.f(row, ctx)
    if (v === null) return
    if (!isNumber(v)) throw typeError(`stDev() can only handle numerical values, and null. Got ${describe(v)}`)
    const x = toDouble(v)
    const d = x - this.mean
    this.n++
    this.mean += d / this.n
    this.m2 += d * (x - this.mean)
  }
  result(): unknown {
    if (this.n === 0) return null
    return mkFloat(this.n > 1 ? Math.sqrt(this.m2 / (this.n - this.less)) : 0)
  }
}
class Percentile implements Aggregator {
  readonly values: (Int | number)[] = []
  raw: unknown[] = []
  p: number | null = null
  readonly f: Fn
  readonly at: Fn
  readonly continuous: boolean
  constructor(f: Fn, at: Fn, continuous: boolean) {
    this.f = f
    this.at = at
    this.continuous = continuous
  }
  add(row: Row, ctx: Exec): void {
    if (this.p === null) {
      const p = this.at(row, ctx)
      if (!isNumber(p)) throw typeError('The percentile must be a number between 0.0 and 1.0')
      this.p = toDouble(p)
      if (!(this.p >= 0 && this.p <= 1)) throw argumentError(`Invalid input '${this.p}' is not a valid argument, must be a number in the range 0.0 to 1.0`, 'NumberOutOfRange')
    }
    const v = this.f(row, ctx)
    if (v === null) return
    if (!isNumber(v)) throw typeError(`percentile functions can only handle numerical values. Got ${describe(v)}`)
    this.raw.push(v)
  }
  result(): unknown {
    const n = this.raw.length
    if (n === 0) return null
    if (n === 1) return this.raw[0]
    this.raw.sort(compareOrder)
    const p = this.p!
    if (!this.continuous) return this.raw[p === 0 ? 0 : Math.ceil(p * n) - 1]
    const x = p * (n - 1), lo = Math.floor(x), hi = Math.ceil(x)
    const a = toDouble(this.raw[lo] as number), b = toDouble(this.raw[hi] as number)
    return mkFloat(lo === hi ? a : a * (hi - x) + b * (x - lo))
  }
}
