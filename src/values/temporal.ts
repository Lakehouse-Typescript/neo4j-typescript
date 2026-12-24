import { argumentError, arithmeticError, Neo4jError, typeError } from '../errors.ts'
import { Float, floorDiv, floorMod, iadd, icmp, idiv, imod, imul, ineg, isInt, isNumber, isub, normInt, toDouble, type Int } from './int.ts'

export const NANOS_PER_SECOND = 1_000_000_000
export const NANOS_PER_DAY = 86_400_000_000_000
const SECONDS_PER_DAY = 86_400
/** Average month in the Gregorian calendar: 30.436875 days. */
const SECONDS_PER_MONTH = 2_629_746
const MAX_YEAR = 999_999_999

// ---------------------------------------------------------------- calendar

/** Days since 1970-01-01 of a proleptic Gregorian date. */
export function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year
  const era = Math.floor(y / 400)
  const yoe = y - era * 400
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy
  return era * 146097 + doe - 719468
}

export interface Civil {
  year: number
  month: number
  day: number
}

export function civilFromDays(days: number): Civil {
  const z = days + 719468
  const era = Math.floor(z / 146097)
  const doe = z - era * 146097
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365)
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100))
  const mp = Math.floor((5 * doy + 2) / 153)
  const month = mp < 10 ? mp + 3 : mp - 9
  return { year: yoe + era * 400 + (month <= 2 ? 1 : 0), month, day: doy - Math.floor((153 * mp + 2) / 5) + 1 }
}

function isLeap(y: number): boolean {
  return y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)
}
export function monthLength(y: number, m: number): number {
  return m === 2 ? (isLeap(y) ? 29 : 28) : m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31
}
/** ISO day of week, Monday = 1. */
export function dayOfWeek(days: number): number {
  return floorMod(days + 3, 7) + 1
}
function week1Monday(weekYear: number): number {
  const jan4 = daysFromCivil(weekYear, 1, 4)
  return jan4 - (dayOfWeek(jan4) - 1)
}
function isoWeek(days: number): { weekYear: number; week: number } {
  const thursday = days - (dayOfWeek(days) - 1) + 3
  const weekYear = civilFromDays(thursday).year
  return { weekYear, week: Math.floor((thursday - daysFromCivil(weekYear, 1, 1)) / 7) + 1 }
}
function quarterStart(year: number, quarter: number): number {
  return daysFromCivil(year, (quarter - 1) * 3 + 1, 1)
}
function plusMonths(days: number, months: number): number {
  if (months === 0) return days
  const c = civilFromDays(days)
  const total = c.year * 12 + (c.month - 1) + months
  const year = Math.floor(total / 12)
  const month = floorMod(total, 12) + 1
  checkYear(year)
  return daysFromCivil(year, month, Math.min(c.day, monthLength(year, month)))
}
function checkYear(year: number): void {
  if (year > MAX_YEAR || year < -MAX_YEAR) {
    throw argumentError(`Invalid value for Year (valid values -999999999 - 999999999): ${year}`)
  }
}

// ---------------------------------------------------------------- time zones

const formatters = new Map<string, Intl.DateTimeFormat>()
const offsetCache = new Map<string, Map<number, number>>()

function zoneFormatter(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone)
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: zone, calendar: 'gregory', numberingSystem: 'latn', hourCycle: 'h23',
        era: 'short', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
      })
    } catch {
      throw argumentError(`Invalid value for TimeZone: Text '${zone}' could not be parsed at index 0`)
    }
    if (formatters.size > 1000) formatters.clear()
    formatters.set(zone, f)
  }
  return f
}

/** Seconds east of UTC in a named zone at an instant. */
export function zoneOffsetAt(zone: string, epochSecond: number): number {
  if (zone === 'UTC' || zone === 'Z' || zone === 'GMT') return 0
  // Beyond the range of JavaScript dates the rules of the last known year repeat.
  const second = Math.max(-8.63e12, Math.min(8.63e12, epochSecond))
  const bucket = second >= 0 ? Math.floor(second / 900) : NaN
  let cache = offsetCache.get(zone)
  if (cache && bucket === bucket) {
    const hit = cache.get(bucket)
    if (hit !== undefined) return hit
  }
  let year = 0, month = 0, day = 0, hour = 0, minute = 0, sec = 0, bc = false
  for (const p of zoneFormatter(zone).formatToParts(second * 1000)) {
    switch (p.type) {
      case 'year': year = +p.value; break
      case 'month': month = +p.value; break
      case 'day': day = +p.value; break
      case 'hour': hour = +p.value; break
      case 'minute': minute = +p.value; break
      case 'second': sec = +p.value; break
      case 'era': bc = p.value.startsWith('B'); break
    }
  }
  const local = daysFromCivil(bc ? 1 - year : year, month, day) * SECONDS_PER_DAY + hour * 3600 + minute * 60 + sec
  const offset = local - Math.floor(second)
  if (bucket === bucket) {
    if (!cache) offsetCache.set(zone, (cache = new Map()))
    if (cache.size > 20000) cache.clear()
    cache.set(bucket, offset)
  }
  return offset
}

/** Attaches a zone to a local date-time. Gaps move forward, overlaps take the earlier offset, as in `java.time`. */
function resolveZoned(days: number, nanos: number, zone: string, preferred?: number): DateTime {
  const local = days * SECONDS_PER_DAY + Math.floor(nanos / NANOS_PER_SECOND)
  const before = zoneOffsetAt(zone, local - SECONDS_PER_DAY)
  const after = zoneOffsetAt(zone, local + SECONDS_PER_DAY)
  if (before === after) {
    const mid = zoneOffsetAt(zone, local - before)
    if (mid === before) return new DateTime(days, nanos, before, zone)
  }
  const okBefore = zoneOffsetAt(zone, local - before) === before
  const okAfter = zoneOffsetAt(zone, local - after) === after
  if (okBefore && okAfter) return new DateTime(days, nanos, preferred === after ? after : before, zone)
  if (okBefore) return new DateTime(days, nanos, before, zone)
  if (okAfter) return new DateTime(days, nanos, after, zone)
  const shifted = shiftLocal(days, nanos, after - before)
  return new DateTime(shifted.days, shifted.nanos, after, zone)
}

function shiftLocal(days: number, nanos: number, seconds: number): { days: number; nanos: number } {
  const total = nanos + seconds * NANOS_PER_SECOND
  return { days: days + Math.floor(total / NANOS_PER_DAY), nanos: floorMod(total, NANOS_PER_DAY) }
}

export interface Zone {
  offset?: number
  name?: string
}

/** Zone used when a query does not name one. */
export const UTC_ZONE: Zone = { offset: 0 }

export function parseZone(text: string): Zone {
  if (text === 'Z' || text === 'z') return { offset: 0 }
  const m = /^([+-])(\d{2})(?::?(\d{2}))?(?::?(\d{2}))?$/.exec(text)
  if (m) {
    const offset = (+m[2]! * 3600 + +(m[3] ?? 0) * 60 + +(m[4] ?? 0)) * (m[1] === '-' ? -1 : 1)
    if (Math.abs(offset) > 64800) throw argumentError(`Zone offset not in valid range: -18:00 to +18:00`)
    return { offset: offset === 0 ? 0 : offset }
  }
  zoneFormatter(text)
  return { name: text }
}

export function attachZone(days: number, nanos: number, zone: Zone, preferred?: number): DateTime {
  return zone.name === undefined ? new DateTime(days, nanos, zone.offset ?? 0) : resolveZoned(days, nanos, zone.name, preferred)
}

/** Builds a zoned value from an instant. */
export function dateTimeFromEpoch(epochSecond: number, nano: number, zone: Zone = UTC_ZONE): DateTime {
  const offset = zone.name === undefined ? (zone.offset ?? 0) : zoneOffsetAt(zone.name, epochSecond)
  const local = epochSecond + offset
  return new DateTime(floorDiv(local, SECONDS_PER_DAY), floorMod(local, SECONDS_PER_DAY) * NANOS_PER_SECOND + nano, offset, zone.name)
}

// ---------------------------------------------------------------- formatting

const pad = (n: number, width = 2): string => String(n).padStart(width, '0')

function formatDate(days: number): string {
  const { year, month, day } = civilFromDays(days)
  const abs = Math.abs(year)
  const y = year < 0 ? `-${pad(abs, 4)}` : year > 9999 ? `+${year}` : pad(year, 4)
  return `${y}-${pad(month)}-${pad(day)}`
}
function formatTime(nanos: number): string {
  const sec = Math.floor(nanos / NANOS_PER_SECOND)
  const frac = nanos % NANOS_PER_SECOND
  let s = `${pad(Math.floor(sec / 3600))}:${pad(Math.floor(sec / 60) % 60)}:${pad(sec % 60)}`
  if (frac !== 0) {
    s += `.${pad(frac, 9).replace(/0+$/, '')}`
  }
  return s
}
export function formatOffset(offset: number): string {
  if (offset === 0) return 'Z'
  const abs = Math.abs(offset)
  const s = `${offset < 0 ? '-' : '+'}${pad(Math.floor(abs / 3600))}:${pad(Math.floor(abs / 60) % 60)}`
  return abs % 60 === 0 ? s : `${s}:${pad(abs % 60)}`
}

// ---------------------------------------------------------------- value classes

/** A calendar date without a time zone. */
export class CypherDate {
  /** Days since 1970-01-01. */
  readonly days: number
  constructor(days: number) {
    this.days = days
  }
  /** Builds a date from calendar fields. */
  static of(year: number, month = 1, day = 1): CypherDate {
    return new CypherDate(makeDate(year, month, day))
  }
  static parse(text: string): CypherDate {
    return parseDate(text)
  }
  get year(): number { return civilFromDays(this.days).year }
  get month(): number { return civilFromDays(this.days).month }
  get day(): number { return civilFromDays(this.days).day }
  /** Midnight UTC on this date as a JavaScript `Date`. */
  toDate(): Date { return new Date(this.days * 86_400_000) }
  toString(): string { return formatDate(this.days) }
  toJSON(): string { return this.toString() }
}

/** A time of day without a time zone. */
export class LocalTime {
  /** Nanoseconds since midnight. */
  readonly nanos: number
  constructor(nanos: number) {
    this.nanos = nanos
  }
  static parse(text: string): LocalTime {
    return fromText('LocalTime', text, () => new LocalTime(parseTimeText(text, false).nanos))
  }
  toString(): string { return formatTime(this.nanos) }
  toJSON(): string { return this.toString() }
}

/** A time of day with a UTC offset. */
export class Time {
  /** Nanoseconds since local midnight. */
  readonly nanos: number
  /** Seconds east of UTC. */
  readonly offset: number
  constructor(nanos: number, offset: number) {
    this.nanos = nanos
    this.offset = offset
  }
  static parse(text: string): Time {
    return fromText('Time', text, () => {
      const t = parseTimeText(text, true)
      return new Time(t.nanos, t.zone?.offset ?? 0)
    })
  }
  toString(): string { return formatTime(this.nanos) + formatOffset(this.offset) }
  toJSON(): string { return this.toString() }
}

/** A date and time without a time zone. */
export class LocalDateTime {
  readonly days: number
  readonly nanos: number
  constructor(days: number, nanos: number) {
    this.days = days
    this.nanos = nanos
  }
  static parse(text: string): LocalDateTime {
    return fromText('LocalDateTime', text, () => {
      const p = parseDateTimeText(text, false)
      return new LocalDateTime(p.days, p.nanos)
    })
  }
  toString(): string { return `${formatDate(this.days)}T${formatTime(this.nanos)}` }
  toJSON(): string { return this.toString() }
}

/** An instant with a UTC offset and, optionally, a named time zone. */
export class DateTime {
  /** Local days since 1970-01-01. */
  readonly days: number
  /** Local nanoseconds since midnight. */
  readonly nanos: number
  /** Seconds east of UTC. */
  readonly offset: number
  /** IANA zone name, when the value has one. */
  readonly zone: string | undefined
  constructor(days: number, nanos: number, offset: number, zone?: string) {
    this.days = days
    this.nanos = nanos
    this.offset = offset
    this.zone = zone
  }
  static parse(text: string): DateTime {
    return fromText('DateTime', text, () => {
      const p = parseDateTimeText(text, true)
      return attachZone(p.days, p.nanos, p.zone ?? UTC_ZONE, p.offsetHint)
    })
  }
  static fromDate(date: Date): DateTime {
    const ms = date.getTime()
    if (Number.isNaN(ms)) throw argumentError('Invalid Date cannot be stored')
    return dateTimeFromEpoch(Math.floor(ms / 1000), floorMod(ms, 1000) * 1_000_000)
  }
  static fromEpoch(epochSecond: number, nano = 0, zone: Zone = UTC_ZONE): DateTime {
    return dateTimeFromEpoch(epochSecond, nano, zone)
  }
  get epochSecond(): number {
    return this.days * SECONDS_PER_DAY + Math.floor(this.nanos / NANOS_PER_SECOND) - this.offset
  }
  get nanosecond(): number { return this.nanos % NANOS_PER_SECOND }
  /** The same instant as a JavaScript `Date`, cut to milliseconds. */
  toDate(): Date { return new Date(this.epochSecond * 1000 + Math.floor(this.nanosecond / 1_000_000)) }
  toString(): string {
    return `${formatDate(this.days)}T${formatTime(this.nanos)}${formatOffset(this.offset)}${this.zone === undefined ? '' : `[${this.zone}]`}`
  }
  toJSON(): string { return this.toString() }
}

/** An amount of time in months, days, seconds and nanoseconds, which do not convert into each other. */
export class Duration {
  readonly months: Int
  readonly days: Int
  readonly seconds: Int
  /** 0 to 999,999,999. */
  readonly nanoseconds: number
  constructor(months: Int, days: Int, seconds: Int, nanoseconds: Int) {
    let nanos = nanoseconds
    let secs = seconds
    if (nanos < 0 || nanos >= NANOS_PER_SECOND) {
      const rem = imod(nanos, NANOS_PER_SECOND)
      let carry = idiv(nanos, NANOS_PER_SECOND)
      nanos = rem
      if (nanos < 0) {
        nanos = iadd(nanos, NANOS_PER_SECOND)
        carry = isub(carry, 1)
      }
      secs = iadd(secs, carry)
    }
    this.months = months
    this.days = days
    this.seconds = secs
    this.nanoseconds = Number(nanos)
  }
  static parse(text: string): Duration {
    return parseDuration(text)
  }
  static of(fields: { years?: number; months?: number; weeks?: number; days?: number; hours?: number; minutes?: number; seconds?: number; milliseconds?: number; nanoseconds?: number }): Duration {
    return durationFromFields(new Map(Object.entries(fields)))
  }
  toString(): string {
    let s = 'P'
    const years = idiv(this.months, 12)
    const months = imod(this.months, 12)
    if (years !== 0) s += `${years}Y`
    if (months !== 0) s += `${months}M`
    if (this.days !== 0) s += `${this.days}D`
    if (this.seconds !== 0 || this.nanoseconds !== 0) {
      const negative = this.seconds < 0
      let secs = this.seconds
      let nanos = this.nanoseconds
      if (negative && nanos > 0) {
        secs = iadd(secs, 1)
        nanos = NANOS_PER_SECOND - nanos
      }
      const h = idiv(secs, 3600)
      const m = idiv(imod(secs, 3600), 60)
      const sec = imod(secs, 60)
      s += 'T'
      if (h !== 0) s += `${h}H`
      if (m !== 0) s += `${m}M`
      if (sec !== 0 || nanos !== 0) {
        s += sec === 0 && negative ? '-0' : String(sec)
        if (nanos !== 0) s += `.${pad(nanos, 9).replace(/0+$/, '')}`
        s += 'S'
      }
    }
    return s === 'P' ? 'PT0S' : s
  }
  toJSON(): string { return this.toString() }
}

export type Temporal = CypherDate | LocalTime | Time | LocalDateTime | DateTime

export function isTemporal(v: unknown): v is Temporal {
  return v instanceof CypherDate || v instanceof DateTime || v instanceof LocalDateTime || v instanceof LocalTime || v instanceof Time
}

// ---------------------------------------------------------------- parsing

function fieldError(field: string, range: string, value: unknown): Error {
  return argumentError(`Invalid value for ${field} (valid values ${range}): ${String(value)}`)
}

function makeDate(year: number, month: number, day: number): number {
  checkYear(year)
  if (month < 1 || month > 12) throw fieldError('MonthOfYear', '1 - 12', month)
  if (day < 1 || day > 31) throw fieldError('DayOfMonth', '1 - 28/31', day)
  if (day > monthLength(year, month)) {
    throw argumentError(day === 29 ? `Invalid date 'February 29' as '${year}' is not a leap year` : `Invalid date '${MONTHS[month - 1]} ${day}'`)
  }
  return daysFromCivil(year, month, day)
}
const MONTHS = ['JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE', 'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER']

function makeWeekDate(weekYear: number, week: number, dow: number): number {
  checkYear(weekYear)
  if (week < 1 || week > 53) throw fieldError('WeekOfWeekBasedYear', '1 - 52/53', week)
  if (dow < 1 || dow > 7) throw fieldError('DayOfWeek', '1 - 7', dow)
  const days = week1Monday(weekYear) + (week - 1) * 7
  if (week === 53 && isoWeek(days).weekYear !== weekYear) {
    throw argumentError(`Year ${weekYear} does not contain ${week} weeks.`)
  }
  return days + dow - 1
}
function makeQuarterDate(year: number, quarter: number, day: number): number {
  checkYear(year)
  if (quarter < 1 || quarter > 4) throw fieldError('QuarterOfYear', '1 - 4', quarter)
  const start = quarterStart(year, quarter)
  const length = (quarter === 4 ? daysFromCivil(year + 1, 1, 1) : quarterStart(year, quarter + 1)) - start
  if (day < 1 || day > 92) throw fieldError('DayOfQuarter', '1 - 90/92', day)
  if (day > length) throw argumentError(`Quarter ${quarter} of ${year} only has ${length} days.`)
  return start + day - 1
}
function makeOrdinalDate(year: number, day: number): number {
  checkYear(year)
  if (day < 1 || day > 366) throw fieldError('DayOfYear', '1 - 365/366', day)
  if (day === 366 && !isLeap(year)) throw argumentError(`Invalid date 'DayOfYear 366' as '${year}' is not a leap year`)
  return daysFromCivil(year, 1, 1) + day - 1
}

const DATE_PATTERN =
  /^([+-]\d{1,9}(?=-|$)|[+-]?\d{4})(?:-(\d{2})(?:-(\d{2}))?|-?W(\d{2})(?:-?(\d))?|-?Q(\d)(?:-?(\d{2}))?|-(\d{3})|(\d{2})(\d{2})?(?!\d)|(\d{3}))?$/

function parseDateText(text: string): number {
  const m = DATE_PATTERN.exec(text)
  if (!m) throw argumentError(`Text cannot be parsed to a Date\n"${text}"\n ^`)
  const year = Number(m[1])
  if (m[4] !== undefined) return makeWeekDate(year, +m[4], m[5] === undefined ? 1 : +m[5])
  if (m[6] !== undefined) return makeQuarterDate(year, +m[6], m[7] === undefined ? 1 : +m[7])
  const ordinal = m[8] ?? m[11]
  if (ordinal !== undefined) return makeOrdinalDate(year, +ordinal)
  return makeDate(year, +(m[2] ?? m[9] ?? 1), +(m[3] ?? m[10] ?? 1))
}
export function parseDate(text: string): CypherDate {
  return fromText('Date', text, () => new CypherDate(parseDateText(text.trim())))
}
/** Text that cannot be read is a `SyntaxError` that names the type asked for. */
function fromText<V>(type: string, text: string, parse: () => V): V {
  try {
    return parse()
  } catch (e) {
    if (!(e instanceof Neo4jError)) throw e
    const unread = e.message.startsWith('Text cannot be parsed')
    const zone = /^Invalid value for TimeZone: Text '(.*)' could/.exec(e.message)
    throw new Neo4jError('Neo.ClientError.Statement.SyntaxError', unread ? `Text cannot be parsed to a ${type}\n"${text}"\n ^` : e.message, {
      detail: 'InvalidArgumentValue',
      ...(unread ? { gqlStatus: '22007', gqlCause: { gqlStatus: '22N36', description: `error: data exception - invalid temporal format. Cannot parse '${text}' as a ${type}.` } }
        : { gqlStatus: '22000', gqlCause: { gqlStatus: '22N11', description: `error: data exception - invalid argument. Invalid argument: cannot process '${zone ? zone[1] : text}'.` } }),
    })
  }
}

const TIME_PATTERN = /^(\d{2})(?::?(\d{2})(?::?(\d{2})(?:[.,](\d{1,9}))?)?)?(Z|[+-]\d{2}(?::?\d{2}(?::?\d{2})?)?)?(?:\[([^\]]+)\])?$/i

interface ParsedTime {
  nanos: number
  zone?: Zone
  offsetHint?: number
}

function parseTimeText(text: string, zoned: boolean): ParsedTime {
  const m = TIME_PATTERN.exec(text.trim())
  if (!m || (!zoned && (m[5] !== undefined || m[6] !== undefined))) {
    throw argumentError(`Text cannot be parsed to a ${zoned ? 'Time' : 'LocalTime'}\n"${text}"\n ^`)
  }
  const nanos = makeTime(+m[1]!, +(m[2] ?? 0), +(m[3] ?? 0), m[4] === undefined ? 0 : +m[4].padEnd(9, '0'))
  const out: ParsedTime = { nanos }
  if (m[5] !== undefined) out.zone = parseZone(m[5].toUpperCase())
  if (m[6] !== undefined) {
    if (out.zone?.offset !== undefined) out.offsetHint = out.zone.offset
    out.zone = parseZone(m[6])
  }
  return out
}

function makeTime(h: number, m: number, s: number, n: number): number {
  if (h < 0 || h > 23) throw fieldError('HourOfDay', '0 - 23', h)
  if (m < 0 || m > 59) throw fieldError('MinuteOfHour', '0 - 59', m)
  if (s < 0 || s > 59) throw fieldError('SecondOfMinute', '0 - 59', s)
  return (h * 3600 + m * 60 + s) * NANOS_PER_SECOND + n
}

function parseDateTimeText(text: string, zoned: boolean): ParsedTime & { days: number } {
  const t = text.trim()
  const at = t.search(/[Tt]/)
  if (at < 0) {
    if (zoned) {
      const z = /^(.*?)(\[[^\]]+\])$/.exec(t)
      if (z) return { days: parseDateText(z[1]!), nanos: 0, zone: parseZone(z[2]!.slice(1, -1)) }
    }
    return { days: parseDateText(t), nanos: 0 }
  }
  const time = parseTimeText(t.slice(at + 1), zoned)
  const days = parseDateText(t.slice(0, at))
  if (time.zone?.name !== undefined && time.offsetHint !== undefined) {
    const local = days * SECONDS_PER_DAY + Math.floor(time.nanos / NANOS_PER_SECOND)
    if (zoneOffsetAt(time.zone.name, local - time.offsetHint) !== time.offsetHint) {
      throw argumentError(`Timezone and offset do not match: ${text}`)
    }
  }
  return { ...time, days }
}

const DURATION_PATTERN =
  /^([+-])?P(?:([+-]?\d+(?:[.,]\d+)?)Y)?(?:([+-]?\d+(?:[.,]\d+)?)M)?(?:([+-]?\d+(?:[.,]\d+)?)W)?(?:([+-]?\d+(?:[.,]\d+)?)D)?(T(?:([+-]?\d+(?:[.,]\d+)?)H)?(?:([+-]?\d+(?:[.,]\d+)?)M)?(?:([+-]?\d+(?:[.,]\d+)?)S)?)?$/i
const DURATION_DATE_PATTERN = /^([+-])?P(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2}(?:[.,]\d{1,9})?)$/

export function parseDuration(text: string): Duration {
  return fromText('Duration', text, () => readDuration(text))
}
function readDuration(text: string): Duration {
  const t = text.trim()
  const m = DURATION_PATTERN.exec(t)
  const units = ['years', 'months', 'weeks', 'days', 'hours', 'minutes', 'seconds']
  if (m && m[0].length > 1 && !/[PT]$/i.test(t)) {
    const values = [m[2], m[3], m[4], m[5], m[7], m[8], m[9]]
    return fromDecimals(units.map((u, i) => [u, values[i]] as const), m[1] === '-')
  }
  const d = DURATION_DATE_PATTERN.exec(t)
  if (d) {
    return fromDecimals([['years', d[2]], ['months', d[3]], ['days', d[4]], ['hours', d[5]], ['minutes', d[6]], ['seconds', d[7]]], d[1] === '-')
  }
  throw argumentError(`Text cannot be parsed to a Duration\n"${text}"\n ^`)
}

function fromDecimals(parts: (readonly [string, string | undefined])[], negate: boolean): Duration {
  const fields = new Map<string, number | bigint | Float>()
  for (const [unit, raw] of parts) {
    if (raw === undefined) continue
    const value = raw.replace(',', '.')
    if (unit === 'seconds' && value.includes('.')) {
      // Keep nanosecond precision, which a double would lose.
      const [whole, frac] = value.split('.') as [string, string]
      fields.set('seconds', normInt(BigInt(whole)))
      const nanos = Number(frac.padEnd(9, '0').slice(0, 9))
      fields.set('nanoseconds', whole.startsWith('-') ? -nanos : nanos)
    } else fields.set(unit, value.includes('.') ? Number(value) : normInt(BigInt(value)))
  }
  const d = durationFromFields(fields)
  return negate ? negateDuration(d) : d
}

// ---------------------------------------------------------------- construction from maps

const DURATION_FIELDS = new Set(['years', 'quarters', 'months', 'weeks', 'days', 'hours', 'minutes', 'seconds', 'milliseconds', 'microseconds', 'nanoseconds'])

export function durationFromFields(fields: ReadonlyMap<string, unknown>): Duration {
  const get = (name: string): Int | number | Float => {
    const v = fields.get(name)
    if (v === undefined) return 0
    if (!isNumber(v)) throw argumentError(`${name} must be a number value`)
    return v
  }
  for (const k of fields.keys()) if (!DURATION_FIELDS.has(k)) throw argumentError(`Unknown field: ${k}`)
  const all = [...DURATION_FIELDS].map(get)
  if (all.every(isInt)) {
    const [years, quarters, months, weeks, days, hours, minutes, seconds, ms, us, ns] = all as Int[]
    const subNanos = iadd(iadd(imul(ms!, 1_000_000), imul(us!, 1000)), ns!)
    return new Duration(
      iadd(iadd(imul(years!, 12), imul(quarters!, 3)), months!),
      iadd(imul(weeks!, 7), days!),
      iadd(iadd(imul(hours!, 3600), imul(minutes!, 60)), seconds!),
      subNanos,
    )
  }
  const [years, quarters, months, weeks, days, hours, minutes, seconds, ms, us, ns] = all.map(toDouble) as number[]
  return approximate(
    years! * 12 + quarters! * 3 + months!,
    weeks! * 7 + days!,
    hours! * 3600 + minutes! * 60 + seconds!,
    ms! * 1e6 + us! * 1e3 + ns!,
  )
}

/** Carries fractions down: part of a month into days, part of a day into seconds. */
function approximate(months: number, days: number, seconds: number, nanos: number): Duration {
  const wholeMonths = Math.trunc(months)
  const monthSeconds = (months - wholeMonths) * SECONDS_PER_MONTH
  const monthDays = Math.trunc(monthSeconds / SECONDS_PER_DAY)
  const wholeDays = Math.trunc(days)
  const restSeconds = monthSeconds - monthDays * SECONDS_PER_DAY + (days - wholeDays) * SECONDS_PER_DAY
  // Months and days each leave less than a day; together they can fill one.
  const extraDays = Math.trunc(restSeconds / SECONDS_PER_DAY)
  const wholeSeconds = Math.trunc(seconds)
  const dayRest = restSeconds - extraDays * SECONDS_PER_DAY
  const wholeRest = Math.trunc(dayRest)
  const fraction = Math.round((dayRest - wholeRest) * 1e6) * 1000 + Math.round((seconds - wholeSeconds) * NANOS_PER_SECOND) + Math.trunc(nanos)
  const big = (n: number): Int => {
    if (Number.isSafeInteger(n)) return n === 0 ? 0 : n
    if (!(Math.abs(n) < 2 ** 63)) throw argumentError(`Invalid value for duration, will cause overflow. Value was ${n}`)
    return normInt(BigInt(n))
  }
  return new Duration(big(wholeMonths), big(wholeDays + monthDays + extraDays), big(wholeSeconds + wholeRest), big(fraction))
}

function intField(fields: ReadonlyMap<string, unknown>, name: string): number | undefined {
  const v = fields.get(name)
  if (v === undefined || v === null) return undefined
  if (!isInt(v)) throw argumentError(`${name} must be an integer value`)
  return Number(v)
}

const DATE_FIELDS = ['year', 'month', 'day', 'week', 'dayOfWeek', 'quarter', 'dayOfQuarter', 'ordinalDay'] as const
const TIME_FIELDS = ['hour', 'minute', 'second', 'millisecond', 'microsecond', 'nanosecond'] as const

function daysOf(v: unknown, what: string): number {
  if (v instanceof CypherDate || v instanceof LocalDateTime || v instanceof DateTime) return v.days
  throw isTemporal(v) ? typeError(`Cannot get the date of: ${v}`) : typeError(`Cannot construct ${what} from: ${String(v)}`)
}
function nanosOf(v: unknown): number {
  if (v instanceof LocalTime || v instanceof Time || v instanceof LocalDateTime || v instanceof DateTime) return v.nanos
  throw isTemporal(v) ? typeError(`Cannot get the time of: ${v}`) : typeError(`Cannot construct time from: ${String(v)}`)
}
/** Zone of a temporal value, if its type has one. */
function zoneOf(v: unknown): Zone | undefined {
  if (v instanceof DateTime) return v.zone === undefined ? { offset: v.offset } : { name: v.zone, offset: v.offset }
  if (v instanceof Time) return { offset: v.offset }
  return undefined
}

/** Date part of a constructor map, on top of `base` when given. */
function buildDate(f: ReadonlyMap<string, unknown>, base: number | undefined): number {
  const get = (n: string): number | undefined => intField(f, n)
  const year = get('year')
  const month = get('month'), day = get('day')
  const week = get('week'), dow = get('dayOfWeek')
  const quarter = get('quarter'), doq = get('dayOfQuarter')
  const ordinal = get('ordinalDay')
  if (base === undefined && year === undefined) throw argumentError('year must be specified')
  const groups = [month !== undefined || day !== undefined, week !== undefined || dow !== undefined, quarter !== undefined || doq !== undefined, ordinal !== undefined]
  if (groups.filter(Boolean).length > 1) throw argumentError('Cannot assign conflicting date fields')
  if (base === undefined) {
    if (day !== undefined && month === undefined) throw argumentError('month must be specified')
    if (dow !== undefined && week === undefined) throw argumentError('week must be specified')
    if (doq !== undefined && quarter === undefined) throw argumentError('quarter must be specified')
    if (groups[1]) return makeWeekDate(year!, week!, dow ?? 1)
    if (groups[2]) return makeQuarterDate(year!, quarter!, doq ?? 1)
    if (groups[3]) return makeOrdinalDate(year!, ordinal!)
    return makeDate(year!, month ?? 1, day ?? 1)
  }
  const c = civilFromDays(base)
  if (groups[1]) {
    const w = isoWeek(base)
    return makeWeekDate(year ?? w.weekYear, week ?? w.week, dow ?? dayOfWeek(base))
  }
  if (groups[2]) {
    const q = Math.floor((c.month - 1) / 3) + 1
    return makeQuarterDate(year ?? c.year, quarter ?? q, doq ?? base - quarterStart(c.year, q) + 1)
  }
  if (groups[3]) return makeOrdinalDate(year ?? c.year, ordinal!)
  return makeDate(year ?? c.year, month ?? c.month, day ?? c.day)
}

function buildSubSecond(f: ReadonlyMap<string, unknown>, base: number): number {
  const ms = intField(f, 'millisecond'), us = intField(f, 'microsecond'), ns = intField(f, 'nanosecond')
  if (ms === undefined && us === undefined && ns === undefined) return base
  const check = (v: number | undefined, limit: number, name: string): number => {
    if (v === undefined) return 0
    if (v < 0 || v >= limit) throw fieldError(name, `0 - ${limit - 1}`, v)
    return v
  }
  const m = check(ms, 1000, 'Millisecond')
  const u = check(us, ms === undefined ? 1_000_000 : 1000, 'Microsecond')
  const n = check(ns, us !== undefined ? 1000 : ms !== undefined ? 1_000_000 : NANOS_PER_SECOND, 'Nanosecond')
  return m * 1_000_000 + u * 1000 + n
}

/** Time part of a constructor map, on top of `base` when given. */
function buildTime(f: ReadonlyMap<string, unknown>, base: number | undefined): number {
  const hour = intField(f, 'hour'), minute = intField(f, 'minute'), second = intField(f, 'second')
  const hasSub = intField(f, 'millisecond') !== undefined || intField(f, 'microsecond') !== undefined || intField(f, 'nanosecond') !== undefined
  if (base === undefined) {
    if (hasSub && second === undefined) throw argumentError('second must be specified')
    if (second !== undefined && minute === undefined) throw argumentError('minute must be specified')
    if (minute !== undefined && hour === undefined) throw argumentError('hour must be specified')
    return makeTime(hour ?? 0, minute ?? 0, second ?? 0, buildSubSecond(f, 0))
  }
  const sec = Math.floor(base / NANOS_PER_SECOND)
  return makeTime(hour ?? Math.floor(sec / 3600), minute ?? Math.floor(sec / 60) % 60, second ?? sec % 60, buildSubSecond(f, base % NANOS_PER_SECOND))
}

const ALL_FIELDS = new Set<string>([...DATE_FIELDS, ...TIME_FIELDS, 'date', 'time', 'datetime', 'timezone', 'epochSeconds', 'epochMillis'])
function checkFields(f: ReadonlyMap<string, unknown>, allowed: readonly string[]): void {
  for (const k of f.keys()) if (!allowed.includes(k)) throw ALL_FIELDS.has(k) ? typeError(`Not supported: ${k}`) : argumentError(`No such field: ${k}`)
}
function zoneField(f: ReadonlyMap<string, unknown>): Zone | undefined {
  const z = f.get('timezone')
  if (z === undefined || z === null) return undefined
  if (typeof z !== 'string') throw argumentError('timezone must be a string value')
  return parseZone(z)
}
const hasAny = (f: ReadonlyMap<string, unknown>, names: readonly string[]): boolean => names.some((n) => f.get(n) !== undefined)

const LOWEST_ONE = new Set<string>(['month', 'day', 'week', 'dayOfWeek', 'quarter', 'dayOfQuarter', 'ordinalDay'])
export type TemporalKind = 'date' | 'localtime' | 'time' | 'localdatetime' | 'datetime'

/** `date({...})`, `time({...})` and the other constructors that take a map. */
export function temporalFromMap(kind: TemporalKind, fields: ReadonlyMap<string, unknown>): Temporal {
  if (fields.size === 0) throw argumentError('At least one temporal unit must be specified.')
  let f = fields
  if ([...fields.values()].includes(null)) {
    // As in Neo4j, a field without a value counts as given, with the lowest value it can have.
    f = new Map([...fields].map(([k, v]) => {
      if (v === null && (k === 'date' || k === 'time' || k === 'datetime')) throw argumentError(`Cannot construct ${k} from: NO_VALUE`)
      return [k, v === null && k !== 'timezone' ? (LOWEST_ONE.has(k) ? 1 : 0) : v]
    }))
  }
  const hasDate = kind !== 'localtime' && kind !== 'time'
  const hasTime = kind !== 'date'
  const zoned = kind === 'time' || kind === 'datetime'
  const allowed: string[] = [...(hasDate ? [...DATE_FIELDS, 'date'] : []), ...(hasTime ? [...TIME_FIELDS, 'time'] : []), ...(zoned ? ['timezone'] : []), ...(hasDate && hasTime ? ['datetime'] : [])]
  if (kind === 'datetime') allowed.push('epochSeconds', 'epochMillis')
  checkFields(f, allowed)
  const zone = zoned ? zoneField(f) : undefined

  if (kind === 'datetime' && hasAny(f, ['epochSeconds', 'epochMillis'])) {
    const es = f.get('epochSeconds'), em = f.get('epochMillis')
    if (es !== undefined && em !== undefined) throw argumentError('Cannot assign both epochSeconds and epochMillis')
    const raw = es ?? em
    if (!isInt(raw)) throw argumentError('epochSeconds must be an integer value')
    const n = Number(raw)
    const second = es !== undefined ? n : Math.floor(n / 1000)
    const nano = es !== undefined ? buildSubSecond(f, 0) : floorMod(n, 1000) * 1_000_000 + buildSubSecond(f, 0)
    return dateTimeFromEpoch(second, nano, zone ?? UTC_ZONE)
  }

  const both = f.get('datetime')
  if (both !== undefined && (f.get('date') !== undefined || f.get('time') !== undefined)) throw argumentError('datetime cannot be selected together with date or time')
  const dateSource = both ?? f.get('date')
  let timeSource = both ?? f.get('time')
  if (timeSource instanceof CypherDate && both !== undefined) timeSource = undefined

  let days = 0
  if (hasDate) days = buildDate(f, dateSource === undefined ? undefined : daysOf(dateSource, 'date'))
  if (!hasTime) return new CypherDate(days)

  const sourceZone = zoneOf(timeSource)
  let base = timeSource === undefined ? undefined : nanosOf(timeSource)

  if (kind === 'localtime') return new LocalTime(buildTime(f, base))
  if (kind === 'localdatetime') return new LocalDateTime(days, buildTime(f, base))

  if (kind === 'time') {
    let offset = sourceZone?.offset ?? 0
    if (zone) {
      const target = zone.offset ?? zoneOffsetAt(zone.name!, Math.floor(Date.now() / 1000))
      if (sourceZone && base !== undefined) base = floorMod(base + (target - offset) * NANOS_PER_SECOND, NANOS_PER_DAY)
      offset = target
    }
    return new Time(buildTime(f, base), offset)
  }

  // datetime: selecting a zoned time and naming another zone keeps the instant.
  if (zone && sourceZone && base !== undefined) {
    const source = attachZone(days, base, sourceZone)
    const moved = dateTimeFromEpoch(source.epochSecond, source.nanosecond, zone)
    const d2 = hasAny(f, DATE_FIELDS) ? buildDate(f, moved.days) : moved.days
    return attachZone(d2, buildTime(f, moved.nanos), zone, moved.offset)
  }
  const target = zone ?? sourceZone ?? UTC_ZONE
  return attachZone(days, buildTime(f, base), target, sourceZone?.offset)
}

/** `date(value)` and the other constructors that take a temporal value. */
export function temporalFromTemporal(kind: TemporalKind, v: Temporal): Temporal {
  switch (kind) {
    case 'date': return new CypherDate(daysOf(v, 'date'))
    case 'localtime': return new LocalTime(nanosOf(v))
    case 'time': return new Time(nanosOf(v), zoneOf(v)?.offset ?? 0)
    case 'localdatetime': return new LocalDateTime(daysOf(v, 'date'), v instanceof CypherDate ? 0 : nanosOf(v))
    case 'datetime': return attachZone(daysOf(v, 'date'), v instanceof CypherDate ? 0 : nanosOf(v), zoneOf(v) ?? UTC_ZONE, zoneOf(v)?.offset)
  }
}

export function temporalFromString(kind: TemporalKind, text: string): Temporal {
  switch (kind) {
    case 'date': return parseDate(text)
    case 'localtime': return LocalTime.parse(text)
    case 'time': return Time.parse(text)
    case 'localdatetime': return LocalDateTime.parse(text)
    case 'datetime': return DateTime.parse(text)
  }
}

export function temporalNow(kind: TemporalKind, epochSecond: number, nano: number, zone: Zone = UTC_ZONE): Temporal {
  return temporalFromTemporal(kind, dateTimeFromEpoch(epochSecond, nano, zone))
}

// ---------------------------------------------------------------- truncation

const DATE_UNITS = new Set(['millennium', 'century', 'decade', 'year', 'weekyear', 'quarter', 'month', 'week', 'day'])
const TIME_UNITS: Record<string, number> = {
  day: NANOS_PER_DAY, hour: 3600 * NANOS_PER_SECOND, minute: 60 * NANOS_PER_SECOND, second: NANOS_PER_SECOND, millisecond: 1_000_000, microsecond: 1000,
}

function truncateDays(unit: string, days: number): number {
  const c = civilFromDays(days)
  switch (unit) {
    case 'millennium': return daysFromCivil(floorDiv(c.year, 1000) * 1000, 1, 1)
    case 'century': return daysFromCivil(floorDiv(c.year, 100) * 100, 1, 1)
    case 'decade': return daysFromCivil(floorDiv(c.year, 10) * 10, 1, 1)
    case 'year': return daysFromCivil(c.year, 1, 1)
    case 'weekyear': return week1Monday(isoWeek(days).weekYear)
    case 'quarter': return quarterStart(c.year, Math.floor((c.month - 1) / 3) + 1)
    case 'month': return daysFromCivil(c.year, c.month, 1)
    case 'week': return days - (dayOfWeek(days) - 1)
    default: return days
  }
}

/** `date.truncate(unit, value, fields)` and the other truncate functions. */
export function truncateTemporal(kind: TemporalKind, unitName: string, v: Temporal, fields: ReadonlyMap<string, unknown>): Temporal {
  const unit = unitName.toLowerCase()
  const dateUnit = DATE_UNITS.has(unit)
  if (!dateUnit && TIME_UNITS[unit] === undefined) throw argumentError(`Unsupported unit: ${unitName}`)
  const timeOnly = kind === 'localtime' || kind === 'time'
  if (timeOnly && dateUnit && unit !== 'day') {
    nanosOf(v)
    throw typeError('Unit is too large to be used for truncation')
  }
  if (kind === 'date' && !dateUnit) {
    daysOf(v, 'date')
    throw typeError(`Unit too small for truncation: ${{ millisecond: 'Millis', microsecond: 'Micros' }[unit] ?? `${unit[0]!.toUpperCase()}${unit.slice(1)}s`}`)
  }
  if (!dateUnit && !timeOnly && (v instanceof CypherDate || v instanceof LocalTime || v instanceof Time)) throw typeError(`Cannot truncate ${v} to ${kind === 'datetime' ? 'date time' : 'local date time'} with a time based unit.`)

  let zone = zoneOf(v)
  const named = kind === 'datetime' || kind === 'time' ? zoneField(fields) : undefined
  if (named) zone = named
  let nanos = 0
  if (!dateUnit) {
    const n = nanosOf(v)
    nanos = n - (n % TIME_UNITS[unit]!)
  }
  const allowed: string[] = [...(timeOnly ? [] : DATE_FIELDS), ...(kind === 'date' ? [] : TIME_FIELDS), ...(kind === 'datetime' || kind === 'time' ? ['timezone'] : [])]
  checkFields(fields, allowed)

  let days = 0
  if (!timeOnly) {
    days = truncateDays(unit, daysOf(v, 'date'))
    if (hasAny(fields, DATE_FIELDS)) days = buildDate(fields, days)
  }
  if (kind !== 'date' && hasAny(fields, TIME_FIELDS)) {
    // Fields below the unit are added to what is kept, so a microsecond after a millisecond stays below it.
    if (unit === 'millisecond' || unit === 'microsecond' || unit === 'second') {
      const sub = buildSubSecond(fields, -1)
      nanos = sub < 0 ? nanos : nanos + (unit === 'second' ? sub : sub % TIME_UNITS[unit]!)
      const rest = new Map([...fields].filter(([k]) => k === 'hour' || k === 'minute' || k === 'second'))
      if (rest.size > 0) nanos = buildTime(rest, nanos)
    } else nanos = buildTime(fields, nanos)
  }
  switch (kind) {
    case 'date': return new CypherDate(days)
    case 'localtime': return new LocalTime(nanos)
    case 'time': return new Time(nanos, zone?.offset ?? (zone?.name ? zoneOffsetAt(zone.name, Math.floor(Date.now() / 1000)) : 0))
    case 'localdatetime': return new LocalDateTime(days, nanos)
    case 'datetime': return attachZone(days, nanos, zone ?? UTC_ZONE)
  }
}

// ---------------------------------------------------------------- accessors

/** Component of a temporal value, such as `d.year`. `undefined` when there is none with that name. */
export function temporalField(v: Temporal, name: string): unknown {
  const hasDate = !(v instanceof LocalTime || v instanceof Time)
  const hasTime = !(v instanceof CypherDate)
  if (hasDate) {
    const days = v.days
    switch (name) {
      case 'year': return civilFromDays(days).year
      case 'month': return civilFromDays(days).month
      case 'day': return civilFromDays(days).day
      case 'quarter': return Math.floor((civilFromDays(days).month - 1) / 3) + 1
      case 'week': return isoWeek(days).week
      case 'weekYear': return isoWeek(days).weekYear
      case 'dayOfWeek': case 'weekDay': return dayOfWeek(days)
      case 'ordinalDay': return days - daysFromCivil(civilFromDays(days).year, 1, 1) + 1
      case 'dayOfQuarter': case 'quarterDay': {
        const c = civilFromDays(days)
        return days - quarterStart(c.year, Math.floor((c.month - 1) / 3) + 1) + 1
      }
    }
  }
  if (hasTime) {
    const nanos = (v as LocalTime).nanos
    const sec = Math.floor(nanos / NANOS_PER_SECOND)
    const sub = nanos % NANOS_PER_SECOND
    switch (name) {
      case 'hour': return Math.floor(sec / 3600)
      case 'minute': return Math.floor(sec / 60) % 60
      case 'second': return sec % 60
      case 'millisecond': return Math.floor(sub / 1_000_000)
      case 'microsecond': return Math.floor(sub / 1000)
      case 'nanosecond': return sub
    }
  }
  if (v instanceof Time || v instanceof DateTime) {
    switch (name) {
      case 'timezone': return v instanceof DateTime && v.zone !== undefined ? v.zone : formatOffset(v.offset)
      case 'offset': return formatOffset(v.offset)
      case 'offsetMinutes': return Math.trunc(v.offset / 60)
      case 'offsetSeconds': return v.offset
    }
    if (v instanceof DateTime) {
      // Neo4j rounds the milliseconds towards zero.
      if (name === 'epochSeconds') return Math.trunc(v.epochSecond + Math.floor(v.nanosecond / 1_000_000) / 1000) + 0
      if (name === 'epochMillis') return v.epochSecond * 1000 + Math.floor(v.nanosecond / 1_000_000)
    }
  }
  return undefined
}

export function durationField(d: Duration, name: string): unknown {
  const nanos = d.nanoseconds
  switch (name) {
    case 'years': return idiv(d.months, 12)
    case 'quarters': return idiv(d.months, 3)
    case 'months': return d.months
    case 'weeks': return idiv(d.days, 7)
    case 'days': return d.days
    case 'hours': return idiv(d.seconds, 3600)
    case 'minutes': return idiv(d.seconds, 60)
    case 'seconds': return d.seconds
    case 'milliseconds': return iadd(imul(d.seconds, 1000), Math.floor(nanos / 1_000_000))
    case 'microseconds': return iadd(imul(d.seconds, 1_000_000), Math.floor(nanos / 1000))
    case 'nanoseconds': return iadd(imul(d.seconds, NANOS_PER_SECOND), nanos)
    case 'quartersOfYear': return idiv(imod(d.months, 12), 3)
    case 'monthsOfQuarter': return imod(d.months, 3)
    case 'monthsOfYear': return imod(d.months, 12)
    case 'daysOfWeek': return imod(d.days, 7)
    case 'minutesOfHour': return imod(idiv(d.seconds, 60), 60)
    case 'secondsOfMinute': return imod(d.seconds, 60)
    case 'millisecondsOfSecond': return Math.floor(nanos / 1_000_000)
    case 'microsecondsOfSecond': return Math.floor(nanos / 1000)
    case 'nanosecondsOfSecond': return nanos
  }
  return undefined
}

// ---------------------------------------------------------------- arithmetic

export function addDuration(v: Temporal, d: Duration): Temporal {
  const seconds = d.seconds
  if (v instanceof CypherDate) {
    // A date takes whole days only.
    const extra = idiv(seconds, SECONDS_PER_DAY)
    return new CypherDate(checkDays(plusMonths(v.days, Number(d.months)) + Number(d.days) + Number(extra)))
  }
  const timeNanos = Number(imod(seconds, SECONDS_PER_DAY)) * NANOS_PER_SECOND + d.nanoseconds
  if (v instanceof LocalTime) return new LocalTime(floorMod(v.nanos + timeNanos, NANOS_PER_DAY))
  if (v instanceof Time) return new Time(floorMod(v.nanos + timeNanos, NANOS_PER_DAY), v.offset)
  const days = plusMonths(v.days, Number(d.months)) + Number(d.days)
  const wholeDays = Number(idiv(seconds, SECONDS_PER_DAY))
  if (v instanceof LocalDateTime) {
    const n = v.nanos + timeNanos
    return new LocalDateTime(checkDays(days + wholeDays + Math.floor(n / NANOS_PER_DAY)), floorMod(n, NANOS_PER_DAY))
  }
  checkDays(days)
  const moved = v.zone === undefined ? new DateTime(days, v.nanos, v.offset) : resolveZoned(days, v.nanos, v.zone, v.offset)
  if (seconds === 0 && d.nanoseconds === 0) return moved
  // The time part is added on the time line, so it is correct over daylight saving changes.
  const n = moved.nanosecond + d.nanoseconds
  const epoch = moved.epochSecond + Number(seconds) + Math.floor(n / NANOS_PER_SECOND)
  checkDays(Math.floor(epoch / SECONDS_PER_DAY))
  return dateTimeFromEpoch(epoch, floorMod(n, NANOS_PER_SECOND), v.zone === undefined ? { offset: v.offset } : { name: v.zone })
}
const MAX_DAY = daysFromCivil(MAX_YEAR, 12, 31)
const MIN_DAY = daysFromCivil(-MAX_YEAR, 1, 1)
function checkDays(days: number): number {
  if (!(days >= MIN_DAY && days <= MAX_DAY)) throw argumentError('Invalid value for EpochDay: date is out of range')
  return days
}

export function negateDuration(d: Duration): Duration {
  return new Duration(ineg(d.months), ineg(d.days), ineg(d.seconds), -d.nanoseconds)
}
export function plusDuration(a: Duration, b: Duration): Duration {
  return new Duration(iadd(a.months, b.months), iadd(a.days, b.days), iadd(a.seconds, b.seconds), a.nanoseconds + b.nanoseconds)
}
export function minusDuration(a: Duration, b: Duration): Duration {
  return new Duration(isub(a.months, b.months), isub(a.days, b.days), isub(a.seconds, b.seconds), a.nanoseconds - b.nanoseconds)
}
export function scaleDuration(d: Duration, by: Int | number | Float, divide: boolean): Duration {
  if (!divide && isInt(by)) {
    return new Duration(imul(d.months, by), imul(d.days, by), imul(d.seconds, by), imul(d.nanoseconds, by))
  }
  const f = toDouble(by)
  if (divide && f === 0 && isInt(by)) throw arithmeticError('/ by zero', '22012', 'DivisionByZero')
  if (!Number.isFinite(divide ? 1 / f : f)) throw argumentError(`Invalid value for duration, will cause overflow. Value was ${divide ? 1 / f : f}`)
  const x = (n: Int): number => (divide ? Number(n) / f : Number(n) * f)
  return approximate(x(d.months), x(d.days), x(d.seconds), x(d.nanoseconds))
}

/** Average length in seconds, used to order durations. */
export function durationAverageSeconds(d: Duration): bigint {
  return BigInt(d.months) * BigInt(SECONDS_PER_MONTH) + BigInt(d.days) * 86400n + BigInt(d.seconds)
}

// ---------------------------------------------------------------- duration between

interface Moment {
  days: number
  nanos: number
  offset: number
  zone: string | undefined
}

function toMoments(a: Temporal, b: Temporal): [Moment, Moment, boolean] {
  const aDate = !(a instanceof LocalTime || a instanceof Time)
  const bDate = !(b instanceof LocalTime || b instanceof Time)
  const withDate = aDate && bDate
  // A time without a date is taken on the day of the other value, which matters where clocks change.
  const day = aDate ? a.days : bDate ? b.days : 0
  const hasDate = aDate || bDate
  const az = zoneOf(a), bz = zoneOf(b)
  const shared = az ?? bz
  const make = (v: Temporal, own: Zone | undefined): Moment => {
    const days = v instanceof LocalTime || v instanceof Time ? day : v.days
    const nanos = v instanceof CypherDate ? 0 : v.nanos
    const zone = own ?? shared
    if (zone?.name !== undefined && hasDate) {
      const z = resolveZoned(days, nanos, zone.name, own?.offset)
      return { days: z.days, nanos: z.nanos, offset: z.offset, zone: zone.name }
    }
    return { days, nanos, offset: zone?.offset ?? 0, zone: undefined }
  }
  const x = make(a, az)
  let y = make(b, bz)
  // Compare in the zone of the first value.
  if (y.offset !== x.offset || y.zone !== x.zone) {
    const epoch = y.days * SECONDS_PER_DAY + Math.floor(y.nanos / NANOS_PER_SECOND) - y.offset
    if (hasDate) {
      const z = dateTimeFromEpoch(epoch, y.nanos % NANOS_PER_SECOND, x.zone === undefined ? { offset: x.offset } : { name: x.zone })
      y = { days: z.days, nanos: z.nanos, offset: z.offset, zone: z.zone }
    } else {
      const s = shiftLocal(y.days, y.nanos, x.offset - y.offset)
      y = { days: s.days, nanos: s.nanos, offset: x.offset, zone: undefined }
    }
  }
  return [x, y, withDate]
}

function secondsBetween(x: Moment, y: Moment): Duration {
  const dayDiff = y.days - x.days
  const ns = y.nanos - x.nanos
  const seconds = iadd(imul(dayDiff, SECONDS_PER_DAY), x.offset - y.offset)
  return new Duration(0, 0, seconds, ns)
}

function monthsUntil(x: Moment, y: Moment): number {
  let end = y.days
  if (y.days > x.days && y.nanos < x.nanos) end--
  else if (y.days < x.days && y.nanos > x.nanos) end++
  const a = civilFromDays(x.days), b = civilFromDays(end)
  const packed = (c: Civil): number => (c.year * 12 + c.month - 1) * 32 + c.day
  return Math.trunc((packed(b) - packed(a)) / 32) || 0
}
function daysUntil(x: Moment, y: Moment): number {
  const d = y.days - x.days
  if (d > 0 && y.nanos < x.nanos) return d - 1
  if (d < 0 && y.nanos > x.nanos) return d + 1
  return d
}

export type BetweenUnit = 'all' | 'months' | 'days' | 'seconds'

/** `duration.between`, `duration.inMonths`, `duration.inDays` and `duration.inSeconds`. */
export function durationBetween(a: Temporal, b: Temporal, unit: BetweenUnit = 'all'): Duration {
  const [x, y, withDate] = toMoments(a, b)
  if (unit === 'seconds') return secondsBetween(x, y)
  if (!withDate) return unit === 'all' ? secondsBetween(x, y) : new Duration(0, 0, 0, 0)
  if (unit === 'months') return new Duration(monthsUntil(x, y), 0, 0, 0)
  if (unit === 'days') return new Duration(0, daysUntil(x, y), 0, 0)
  const months = monthsUntil(x, y)
  const at: Moment = { ...x, days: plusMonths(x.days, months) }
  const days = daysUntil(at, y)
  at.days += days
  if (at.zone !== undefined) {
    const z = resolveZoned(at.days, at.nanos, at.zone, x.offset)
    at.days = z.days
    at.nanos = z.nanos
    at.offset = z.offset
  }
  const rest = secondsBetween(at, y)
  return new Duration(months, days, rest.seconds, rest.nanoseconds)
}

/** Order of two values of the same temporal type, on the time line first. */
export function compareTemporal(a: Temporal, b: Temporal): number {
  if (a instanceof CypherDate) return Math.sign(a.days - (b as CypherDate).days)
  if (a instanceof LocalTime) return Math.sign(a.nanos - (b as LocalTime).nanos)
  if (a instanceof Time) {
    const t = b as Time
    return Math.sign(a.nanos - a.offset * NANOS_PER_SECOND - (t.nanos - t.offset * NANOS_PER_SECOND)) || Math.sign(a.offset - t.offset)
  }
  if (a instanceof LocalDateTime) {
    const t = b as LocalDateTime
    return Math.sign(a.days - t.days) || Math.sign(a.nanos - t.nanos)
  }
  const t = b as DateTime
  return (
    icmp(epochNanos(a), epochNanos(t)) ||
    Math.sign(a.offset - t.offset) ||
    (a.zone === t.zone ? 0 : (a.zone ?? '') < (t.zone ?? '') ? -1 : 1)
  )
}
function epochNanos(v: DateTime): bigint {
  return BigInt(v.days) * BigInt(NANOS_PER_DAY) + BigInt(v.nanos) - BigInt(v.offset) * BigInt(NANOS_PER_SECOND)
}
