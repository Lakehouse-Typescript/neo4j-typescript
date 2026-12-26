import { argumentError, typeError } from '../errors.ts'
import { grow, room } from '../memory.ts'
import { compareOrder, groupKey } from '../values/compare.ts'
import { iadd, isInt, isNumber, mkFloat, toDouble, type Int } from '../values/int.ts'
import { Duration, plusDuration, scaleDuration } from '../values/temporal.ts'
import type { Exec, Fn, Row } from './exec.ts'
import { describe } from './functions.ts'

export interface Aggregator {
  add(value: unknown, row: Row, ctx: Exec): void
  result(): unknown
}

/** Compiled once per query. Only the accumulator returned by make belongs to a group. */
export interface AggregateCall {
  slot: number
  value: Fn
  make: () => Aggregator
  distinct: boolean
  /** The entity slot for count(entity), '*' for count(*), or null for other expressions. */
  counts: number | '*' | null
}

export function aggregateCall(slot: number, name: string, args: Fn[], distinct: boolean, counts: AggregateCall['counts']): AggregateCall {
  const make = plain(name, args[1])
  // count(*) counts every row, including rows whose variables are all null.
  const value = args[0] ?? (() => 1)
  return { slot, value, distinct, counts, make: distinct ? () => new Distinct(make()) : make }
}

function plain(name: string, at?: Fn): () => Aggregator {
  switch (name) {
    case 'count': return () => new Count()
    case 'sum': case 'avg': return () => new Total(name === 'avg')
    case 'min': return () => new Extreme(-1)
    case 'max': return () => new Extreme(1)
    case 'collect': case 'collect_list': return () => new Collect()
    case 'stdev': case 'stdev_samp': return () => new Deviation(1)
    case 'stdevp': case 'stdev_pop': return () => new Deviation(0)
    case 'percentilecont': case 'percentile_cont': return () => new Percentile(at!, true)
    case 'percentiledisc': case 'percentile_disc': return () => new Percentile(at!, false)
  }
  throw new Error(`unknown aggregate ${name}`)
}

class Count implements Aggregator {
  n = 0
  add(v: unknown): void {
    if (v !== null) this.n++
  }
  result(): unknown {
    return this.n
  }
}
/** Passes each value on once, without evaluating the expression again. */
class Distinct implements Aggregator {
  readonly seen = new Set<unknown>()
  readonly inner: Aggregator
  constructor(inner: Aggregator) {
    this.inner = inner
  }
  add(v: unknown, row: Row, ctx: Exec): void {
    const k = groupKey(v)
    if (this.seen.has(k)) return
    grow(this.seen.size)
    this.seen.add(k)
    this.inner.add(v, row, ctx)
  }
  result(): unknown {
    return this.inner.result()
  }
}

/** Low bits lost when an integer is converted to a double. */
function remainder(v: Int): number {
  return typeof v === 'bigint' ? Number(v - BigInt(Number(v))) : 0
}

/** Neumaier's correction for a rounded addition. */
function roundoff(a: number, b: number, sum: number): number {
  return Math.abs(a) >= Math.abs(b) ? a - sum + b : b - sum + a
}

class Total implements Aggregator {
  readonly average: boolean
  n = 0
  duration: Duration | null = null
  ints: Int = 0
  floating = false
  sum = 0
  carry = 0
  scale = 1
  constructor(average: boolean) {
    this.average = average
  }
  add(v: unknown): void {
    if (v === null) return
    // A safe integer subtotal is exact for both SUM and AVG.
    if (typeof v === 'number' && Number.isSafeInteger(v) && typeof this.ints === 'number' && !this.duration) {
      const total = this.ints + v
      if (Number.isSafeInteger(total)) {
        this.ints = total
        this.n++
        return
      }
    }
    if (v instanceof Duration) {
      if (this.n > 0 && !this.duration) throw this.#mixed()
      this.duration = this.duration ? plusDuration(this.duration, v) : v
    } else if (isNumber(v)) {
      if (this.duration) throw this.#mixed()
      // Only integer SUM must check for signed 64-bit overflow. AVG can have a larger numerator.
      if (!this.average && isInt(v)) this.ints = iadd(this.ints, v)
      else {
        this.floating = true
        this.#addFloat(toDouble(v))
        if (typeof v === 'bigint') this.carry += remainder(v) / this.scale
      }
    } else throw typeError(`${this.average ? 'avg' : 'sum'}() can only handle numerical values, duration, and null. Got ${describe(v)}`)
    this.n++
  }
  #mixed(): Error {
    return typeError(`${this.average ? 'avg' : 'sum'}() cannot mix number and duration`)
  }
  #addFloat(value: number): void {
    let x = value / this.scale
    let total = this.sum + x
    // Keep a finite numerator even when its unscaled value would overflow.
    if (!Number.isFinite(total) && Number.isFinite(x) && Number.isFinite(this.sum)) {
      this.sum /= 2
      this.carry /= 2
      this.scale *= 2
      x /= 2
      total = this.sum + x
    }
    if (Number.isFinite(total)) this.carry += roundoff(this.sum, x, total)
    this.sum = total
  }
  result(): unknown {
    if (this.n === 0) return this.average ? null : 0
    if (this.duration) return this.average ? scaleDuration(this.duration, this.n, true) : this.duration
    if (!this.floating) return this.average ? mkFloat(Number(this.ints) / this.n) : this.ints
    // Combine the integer subtotal before applying the correction, so cancellation preserves it.
    const x = Number(this.ints) / this.scale
    const total = this.sum + x
    if (!Number.isFinite(total)) return total
    const carry = this.carry + roundoff(this.sum, x, total) + remainder(this.ints) / this.scale
    const value = this.average ? total / this.n + carry / this.n : total + carry
    return mkFloat(value * this.scale)
  }
}
class Extreme implements Aggregator {
  best: unknown = null
  readonly sign: number
  constructor(sign: number) {
    this.sign = sign
  }
  add(v: unknown): void {
    if (v === null) return
    if (this.best === null || compareOrder(v, this.best) * this.sign > 0) this.best = v
  }
  result(): unknown {
    return this.best
  }
}
class Collect implements Aggregator {
  readonly items: unknown[] = []
  /** Length from which on the next larger array is worth a look at the memory. */
  #large = 1 << 19
  add(v: unknown): void {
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
  origin: Int = 0
  scale = 0
  mean = 0
  m2 = 0
  readonly less: number
  constructor(less: number) {
    this.less = less
  }
  add(v: unknown): void {
    if (v === null) return
    if (!isNumber(v)) throw typeError(`stDev() can only handle numerical values, and null. Got ${describe(v)}`)
    const x = typeof v === 'bigint' ? v : toDouble(v)
    if (this.n++ === 0) this.origin = x
    // Welford's recurrence on shifted, scaled values. Keep squares in range even for tiny or huge inputs.
    const size = Math.abs(Number(x))
    if (!Number.isFinite(size)) {
      this.m2 = NaN
      return
    }
    if (size > 2 * this.scale) {
      // Scaling by powers of two preserves the significand. log2(MAX_VALUE) rounds up to 1024.
      const scale = 2 ** Math.min(1023, Math.floor(Math.log2(size)))
      const ratio = this.scale / scale
      this.mean *= ratio
      this.m2 *= ratio * ratio
      this.scale = scale
    }
    if (this.scale === 0) return
    // Subtract integers before conversion so adjacent 64-bit values stay distinct.
    const a = this.origin
    const delta = (typeof x === 'bigint' || typeof a === 'bigint') && isInt(x) && isInt(a)
      ? Number(BigInt(x) - BigInt(a)) : Number(x) - Number(a)
    const offset = Number.isFinite(delta) ? delta / this.scale : Number(x) / this.scale - Number(a) / this.scale
    const d = offset - this.mean
    this.mean += d / this.n
    this.m2 += d * (offset - this.mean)
  }
  result(): unknown {
    if (this.n === 0) return null
    return mkFloat(this.n > 1 ? this.scale * Math.sqrt(this.m2 / (this.n - this.less)) : 0)
  }
}
class Percentile implements Aggregator {
  readonly raw: unknown[] = []
  p: number | null = null
  readonly at: Fn
  readonly continuous: boolean
  constructor(at: Fn, continuous: boolean) {
    this.at = at
    this.continuous = continuous
  }
  add(v: unknown, row: Row, ctx: Exec): void {
    if (this.p === null) {
      const p = this.at(row, ctx)
      if (!isNumber(p)) throw typeError('The percentile must be a number between 0.0 and 1.0')
      this.p = toDouble(p)
      if (!(this.p >= 0 && this.p <= 1)) throw argumentError(`Invalid input '${this.p}' is not a valid argument, must be a number in the range 0.0 to 1.0`, 'NumberOutOfRange')
    }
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
