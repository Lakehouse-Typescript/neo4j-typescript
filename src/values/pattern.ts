/**
 * Patterns such as `yyyy-MM-dd` for `format()`, `date(text, pattern)` and `duration(text, pattern)`.
 * They mean what they mean in Neo4j, which uses the letters of Java's `DateTimeFormatter` with English texts and weeks that begin on Sunday.
 */
import { Neo4jError } from '../errors.ts'
import { iadd, idiv, imod, imul, INT64_MAX, INT64_MIN, normInt, type Int } from './int.ts'
import {
  attachZone, civilFromDays, CypherDate, DateTime, dateTimeFromEpoch, daysFromCivil, dayOfWeek, Duration, LocalDateTime, LocalTime, monthLength, NANOS_PER_DAY, NANOS_PER_SECOND, parseZone, Time, UTC_ZONE,
  type Temporal, type TemporalKind, type Zone, zoneOffsetAt,
} from './temporal.ts'

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
/** ISO order, Monday first. */
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
const QUARTERS = ['1st quarter', '2nd quarter', '3rd quarter', '4th quarter']
/** Name, narrow name, first hour, hour after the last, and the nanoseconds the name stands for alone. */
const PERIODS: [string, string, number, number, number][] = [
  ['midnight', 'mi', 0, 1, 0], ['noon', 'n', 12, 13, 12], ['in the morning', 'in the morning', 0, 12, 6], ['in the afternoon', 'in the afternoon', 12, 18, 15],
  ['in the evening', 'in the evening', 18, 21, 19.5], ['at night', 'at night', 21, 24, 22.5],
]
/** Long name without "Standard", "Daylight" or "Summer": short names for winter, summer and the whole year, and the zone meant when a text has only the name. */
const ZONES: Record<string, [string, string, string, string]> = {
  'Greenwich Mean Time': ['GMT', 'GMT', 'GMT', 'GMT'], 'Coordinated Universal Time': ['UTC', 'UTC', 'UTC', 'UTC'],
  'Central European Time': ['CET', 'CEST', 'CET', 'Europe/Paris'], 'Eastern European Time': ['EET', 'EEST', 'EET', 'Europe/Athens'], 'Western European Time': ['WET', 'WEST', 'WET', 'Europe/Lisbon'],
  'British Time': ['GMT', 'BST', 'GMT', 'Europe/London'], 'Moscow Time': ['MSK', 'MSK', 'MSK', 'Europe/Moscow'],
  'East Africa Time': ['EAT', 'EAT', 'EAT', 'Africa/Nairobi'], 'West Africa Time': ['WAT', 'WAST', 'WAT', 'Africa/Lagos'], 'Central Africa Time': ['CAT', 'CAT', 'CAT', 'Africa/Maputo'], 'South Africa Time': ['SAST', 'SAST', 'SAST', 'Africa/Johannesburg'],
  'Eastern Time': ['EST', 'EDT', 'ET', 'America/New_York'], 'Central Time': ['CST', 'CDT', 'CT', 'America/Chicago'], 'Mountain Time': ['MST', 'MDT', 'MT', 'America/Denver'], 'Pacific Time': ['PST', 'PDT', 'PT', 'America/Los_Angeles'],
  'Atlantic Time': ['AST', 'ADT', 'AT', 'America/Halifax'], 'Newfoundland Time': ['NST', 'NDT', 'NT', 'America/St_Johns'], 'Alaska Time': ['AKST', 'AKDT', 'AKT', 'America/Juneau'], 'Hawaii-Aleutian Time': ['HST', 'HDT', 'HST', 'Pacific/Honolulu'],
  'Yukon Time': ['MST', 'MST', 'MST', 'America/Whitehorse'], 'Mexican Pacific Time': ['MST', 'MDT', 'MST', 'America/Mazatlan'],
  'Australian Eastern Time': ['AEST', 'AEDT', 'AET', 'Australia/Sydney'], 'Australian Central Time': ['ACST', 'ACDT', 'ACT', 'Australia/Adelaide'], 'Australian Western Time': ['AWST', 'AWDT', 'AWT', 'Australia/Perth'],
  'New Zealand Time': ['NZST', 'NZDT', 'NZT', 'Pacific/Auckland'], 'Chamorro Time': ['ChST', 'ChST', 'ChST', 'Pacific/Guam'], 'American Samoa Time': ['SST', 'SST', 'SST', 'Pacific/Pago_Pago'],
  'India Time': ['IST', 'IST', 'IST', 'Asia/Kolkata'], 'Israel Time': ['IST', 'IDT', 'IT', 'Asia/Jerusalem'], 'Irish Time': ['GMT', 'IST', 'GMT', 'Europe/Dublin'], 'Pakistan Time': ['PKT', 'PKT', 'PKT', 'Asia/Karachi'],
  'Japan Time': ['JST', 'JDT', 'JT', 'Asia/Tokyo'], 'Korean Time': ['KST', 'KDT', 'KT', 'Asia/Seoul'], 'China Time': ['CST', 'CDT', 'CT', 'Asia/Shanghai'], 'Taiwan Time': ['CST', 'CDT', 'CT', 'Asia/Taipei'], 'Hong Kong Time': ['HKT', 'HKST', 'HKT', 'Asia/Hong_Kong'], 'Philippine Time': ['PST', 'PDT', 'PT', 'Asia/Manila'],
  'Western Indonesia Time': ['WIB', 'WIB', 'WIB', 'Asia/Jakarta'], 'Central Indonesia Time': ['WITA', 'WITA', 'WITA', 'Asia/Makassar'], 'Eastern Indonesia Time': ['WIT', 'WIT', 'WIT', 'Asia/Jayapura'],
}
const SEASON = / (Standard|Daylight|Summer)(?= Time$)/

// ---------------------------------------------------------------- errors

const KIND_NAMES: Record<TemporalKind | 'duration', string> = {
  date: 'DATE', localtime: 'LOCAL TIME', time: 'ZONED TIME', localdatetime: 'LOCAL DATETIME', datetime: 'ZONED DATETIME', duration: 'DURATION',
}
function kindOf(v: Temporal): TemporalKind {
  return v instanceof CypherDate ? 'date' : v instanceof LocalTime ? 'localtime' : v instanceof Time ? 'time' : v instanceof LocalDateTime ? 'localdatetime' : 'datetime'
}
const RULE = 'error: syntax error or access rule violation - '
function unsupported(kind: TemporalKind): Neo4jError {
  const message = `An invalid character is used in the pattern. Verify that all characters are supported by \`${KIND_NAMES[kind]}\`.`
  return new Neo4jError('Neo.ClientError.Statement.ArgumentError', message, { gqlStatus: '42001', gqlCause: { gqlStatus: '42I65', description: `${RULE}invalid pattern character. ${message}` } })
}
function unbalanced(): Neo4jError {
  const message = 'Pattern parsing failed. Make sure that an even number of escapes are used in the pattern.'
  return new Neo4jError('Neo.ClientError.Statement.ArgumentError', message, { gqlStatus: '42001', gqlCause: { gqlStatus: '42I66', description: `${RULE}pattern parsing failed. ${message}` } })
}
function mismatch(kind: TemporalKind | 'duration', text: string, pattern: string): Neo4jError {
  const say = (q: string): string => `Pattern, \`${q}${pattern}${q}\`, does not match input, \`${q}${text}${q}\`. Verify that the pattern is valid for constructing \`${KIND_NAMES[kind]}\`.`
  return new Neo4jError('Neo.ClientError.Statement.SyntaxError', say(''), { gqlStatus: '22007', detail: 'InvalidArgumentValue', gqlCause: { gqlStatus: '42I68', description: `${RULE}mismatched pattern. ${say("'")}` } })
}

// ---------------------------------------------------------------- the pattern

type Sign = 'plain' | 'none' | 'plus'
interface NumberField {
  type: 'number'
  field: string
  min: number
  max: number
  /** `plain`: only a minus. `none`: no sign. `plus`: a plus when there are more digits than `min`. */
  sign: Sign
  /** Digits of the fields that follow without anything between, which this one has to leave. */
  after: number
  pad: number
}
type Item =
  | NumberField
  | { type: 'text'; field: string; names: readonly string[]; pad: number }
  | { type: 'fraction'; digits: number; after: number; pad: number }
  | { type: 'offset' | 'gmt' | 'zone' | 'zoneName'; letter: string; count: number; pad: number }
  | { type: 'literal'; text: string }
  | { type: 'optional'; items: Item[] }

/** Thrown while reading, never seen outside. */
const NO_MATCH = Symbol('no match')
const BAD_PATTERN = Symbol('bad pattern')

const short = (names: readonly string[]): string[] => names.map((n) => n.slice(0, 3))
const narrow = (names: readonly string[]): string[] => names.map((n) => n.slice(0, 1))
/** Sunday first, as the localized day of the week counts. */
const fromSunday = (names: readonly string[]): string[] => [names[6]!, ...names.slice(0, 6)]

const cache = new Map<string, Item[] | typeof BAD_PATTERN>()
function compile(pattern: string): Item[] {
  let items = cache.get(pattern)
  if (items === undefined) {
    try {
      items = parsePattern(pattern)
    } catch (e) {
      if (e !== BAD_PATTERN) throw e
      items = BAD_PATTERN
    }
    if (cache.size >= 200) cache.clear()
    cache.set(pattern, items)
  }
  if (items === BAD_PATTERN) throw BAD_PATTERN
  return items
}

function parsePattern(pattern: string): Item[] {
  const stack: Item[][] = [[]]
  /** The number field that gives way to fixed fields which follow it directly. */
  let open: NumberField | undefined
  let pad = 0
  const add = (item: Item): void => {
    stack.at(-1)!.push(item)
    open = undefined
    pad = 0
  }
  const number = (field: string, min: number, max: number, sign: Sign): void => {
    const item: NumberField = { type: 'number', field, min, max, sign, after: 0, pad }
    const before = pad === 0 ? open : undefined
    add(item)
    if (before && min === max && sign === 'none') {
      before.after += max
      open = before
    } else if (item.pad === 0) open = item
  }
  const text = (field: string, names: readonly string[]): void => add({ type: 'text', field, names, pad })
  let i = 0
  while (i < pattern.length) {
    const c = pattern[i]!
    if (!/[A-Za-z]/.test(c)) {
      i++
      if (c === "'") {
        let quoted = ''
        for (;;) {
          const end = pattern.indexOf("'", i)
          if (end < 0) throw BAD_PATTERN
          quoted += pattern.slice(i, end)
          i = end + 1
          if (pattern[i] !== "'") break
          quoted += "'"
          i++
        }
        // Two quotes with nothing between stand for one.
        add({ type: 'literal', text: quoted === '' ? "'" : quoted })
      } else if (c === '[') {
        const items: Item[] = []
        add({ type: 'optional', items })
        stack.push(items)
      } else if (c === ']') {
        if (stack.length === 1) throw BAD_PATTERN
        stack.pop()
        open = undefined
      } else if (c === '{' || c === '}' || c === '#') throw BAD_PATTERN
      else add({ type: 'literal', text: c })
      continue
    }
    let n = 1
    while (pattern[i + n] === c) n++
    i += n
    if (c === 'p') {
      if (pad !== 0 || !/[A-Za-z]/.test(pattern[i] ?? '')) throw BAD_PATTERN
      pad = n
      continue
    }
    const only = (...counts: number[]): void => {
      if (!counts.includes(n)) throw BAD_PATTERN
    }
    const oneOrTwo = (field: string, sign: Sign = 'plain'): void => {
      only(1, 2)
      if (n === 1) number(field, 1, 19, sign)
      else number(field, 2, 2, 'none')
    }
    switch (c) {
      case 'u': case 'y': case 'Y': {
        const field = c === 'u' ? 'year' : c === 'y' ? 'yearOfEra' : 'weekYear'
        if (n > 19) throw BAD_PATTERN
        if (n === 2) number(`${field}2`, 2, 2, 'none')
        else number(field, n, 19, n < 4 ? 'plain' : 'plus')
        break
      }
      case 'G': only(1, 2, 3, 4, 5); text('era', n === 4 ? ['Before Christ', 'Anno Domini'] : n === 5 ? ['B', 'A'] : ['BC', 'AD']); break
      case 'M': case 'L': case 'Q': case 'q': {
        only(1, 2, 3, 4, 5)
        const month = c === 'M' || c === 'L'
        const field = month ? 'month' : 'quarter'
        if (n < 3) oneOrTwo(field)
        else if (month) text(field, n === 3 ? short(MONTHS) : n === 4 ? MONTHS : narrow(MONTHS))
        else text(field, n === 3 ? ['Q1', 'Q2', 'Q3', 'Q4'] : n === 4 ? QUARTERS : ['1', '2', '3', '4'])
        break
      }
      case 'E': only(1, 2, 3, 4, 5); text('dayOfWeek', n < 4 ? short(DAYS) : n === 4 ? DAYS : narrow(DAYS)); break
      case 'e': case 'c':
        only(1, c === 'e' ? 2 : 1, 3, 4, 5)
        if (n < 3) number('localDay', n, n, 'none')
        else text('localDay', fromSunday(n === 3 ? short(DAYS) : n === 4 ? DAYS : narrow(DAYS)))
        break
      case 'w': only(1, 2); number('week', n, 2, 'none'); break
      case 'W': only(1); number('weekOfMonth', 1, 1, 'none'); break
      case 'F': only(1); number('alignedWeek', 1, 19, 'plain'); break
      case 'D':
        only(1, 2, 3)
        if (n === 1) number('dayOfYear', 1, 19, 'plain')
        else number('dayOfYear', n, 3, 'none')
        break
      case 'd': oneOrTwo('day'); break
      case 'g': number('modifiedJulianDay', n, 19, 'plain'); break
      case 'a': only(1); text('half', ['AM', 'PM']); break
      case 'B': only(1, 4, 5); text('period', PERIODS.map((p) => p[n === 5 ? 1 : 0])); break
      case 'H': oneOrTwo('hour'); break
      case 'k': oneOrTwo('clockHour'); break
      case 'K': oneOrTwo('halfHour'); break
      case 'h': oneOrTwo('clockHalfHour'); break
      case 'm': oneOrTwo('minute'); break
      case 's': oneOrTwo('second'); break
      case 'A': case 'n': case 'N':
        if (n > 19) throw BAD_PATTERN
        number(c === 'A' ? 'milliOfDay' : c === 'n' ? 'nano' : 'nanoOfDay', n, 19, 'none')
        break
      case 'S': {
        if (n > 9) throw BAD_PATTERN
        const before: NumberField | undefined = pad === 0 ? open : undefined
        add({ type: 'fraction', digits: n, after: 0, pad })
        if (before) {
          before.after += n
          open = before
        }
        break
      }
      case 'X': case 'x': only(1, 2, 3, 4, 5); add({ type: 'offset', letter: c, count: n, pad }); break
      case 'Z':
        only(1, 2, 3, 4, 5)
        add(n === 4 ? { type: 'gmt', letter: 'O', count: 4, pad } : { type: 'offset', letter: n === 5 ? 'X' : 'x', count: n === 5 ? 5 : 2, pad })
        break
      case 'O': only(1, 4); add({ type: 'gmt', letter: c, count: n, pad }); break
      case 'V': only(2); add({ type: 'zone', letter: c, count: n, pad }); break
      case 'v': only(1, 4); add({ type: 'zoneName', letter: c, count: n, pad }); break
      case 'z': only(1, 2, 3, 4); add({ type: 'zoneName', letter: c, count: n, pad }); break
      default: throw BAD_PATTERN
    }
  }
  if (pad !== 0) throw BAD_PATTERN
  return stack[0]!
}

// ---------------------------------------------------------------- weeks that begin on Sunday

const localDay = (days: number): number => (dayOfWeek(days) % 7) + 1
/** The Sunday that begins the week of the first of January. */
const firstWeek = (year: number): number => {
  const jan1 = daysFromCivil(year, 1, 1)
  return jan1 - (localDay(jan1) - 1)
}
function localWeek(days: number): { year: number; week: number } {
  let { year } = civilFromDays(days)
  if (days >= firstWeek(year + 1)) year++
  return { year, week: Math.floor((days - firstWeek(year)) / 7) + 1 }
}

// ---------------------------------------------------------------- formatting

const MODIFIED_JULIAN_EPOCH = 40587

function fieldOf(v: Temporal, field: string): number | undefined {
  if (!(v instanceof LocalTime || v instanceof Time)) {
    const c = civilFromDays(v.days)
    switch (field) {
      case 'year': case 'year2': return c.year
      case 'yearOfEra': case 'yearOfEra2': return c.year > 0 ? c.year : 1 - c.year
      case 'era': return c.year > 0 ? 1 : 0
      case 'month': return c.month
      case 'quarter': return Math.floor((c.month - 1) / 3) + 1
      case 'day': return c.day
      case 'dayOfYear': return v.days - daysFromCivil(c.year, 1, 1) + 1
      case 'dayOfWeek': return dayOfWeek(v.days)
      case 'localDay': return localDay(v.days)
      case 'week': return localWeek(v.days).week
      case 'weekYear': case 'weekYear2': return localWeek(v.days).year
      case 'weekOfMonth': return Math.floor((c.day + localDay(v.days - c.day + 1) - 2) / 7) + 1
      case 'alignedWeek': return Math.floor((c.day - 1) / 7) + 1
      case 'modifiedJulianDay': return v.days + MODIFIED_JULIAN_EPOCH
    }
  }
  if (!(v instanceof CypherDate)) {
    const second = Math.floor(v.nanos / NANOS_PER_SECOND)
    const hour = Math.floor(second / 3600)
    switch (field) {
      case 'hour': return hour
      case 'clockHour': return hour || 24
      case 'halfHour': return hour % 12
      case 'clockHalfHour': return hour % 12 || 12
      case 'half': return hour < 12 ? 0 : 1
      case 'period': return v.nanos === 0 ? 0 : v.nanos === NANOS_PER_DAY / 2 ? 1 : PERIODS.findIndex((p, i) => i > 1 && hour >= p[2] && hour < p[3])
      case 'minute': return Math.floor(second / 60) % 60
      case 'second': return second % 60
      case 'nano': return v.nanos % NANOS_PER_SECOND
      case 'milliOfDay': return Math.floor(v.nanos / 1_000_000)
      case 'nanoOfDay': return v.nanos
    }
  }
  return undefined
}

/** The value as text, or `undefined` when it does not have a field of the pattern. */
function write(items: readonly Item[], v: Temporal): string | undefined {
  let out = ''
  for (const item of items) {
    if (item.type === 'optional') {
      out += write(item.items, v) ?? ''
      continue
    }
    if (item.type === 'literal') {
      out += item.text
      continue
    }
    const text = writeField(item, v)
    if (text === undefined) return undefined
    if (item.pad > 0 && text.length > item.pad) throw BAD_PATTERN
    out += text.padStart(item.pad)
  }
  return out
}

function writeField(item: Exclude<Item, { type: 'optional' | 'literal' }>, v: Temporal): string | undefined {
  switch (item.type) {
    case 'number': {
      const n = fieldOf(v, item.field)
      if (n === undefined) return undefined
      if (item.field.endsWith('2')) return String(Math.abs(n) % 100).padStart(2, '0')
      const digits = String(Math.abs(n))
      if (digits.length > item.max || (n < 0 && item.sign === 'none')) throw BAD_PATTERN
      return (n < 0 ? '-' : item.sign === 'plus' && digits.length > item.min ? '+' : '') + digits.padStart(item.min, '0')
    }
    case 'text': {
      const n = fieldOf(v, item.field)
      return n === undefined ? undefined : item.names[item.field === 'half' || item.field === 'era' || item.field === 'period' ? n : n - 1]
    }
    case 'fraction': {
      const n = fieldOf(v, 'nano')
      return n === undefined ? undefined : String(n).padStart(9, '0').slice(0, item.digits)
    }
    case 'offset': return v instanceof Time || v instanceof DateTime ? offsetText(v.offset, item.count, item.letter === 'X' ? 'Z' : '') : undefined
    case 'gmt': return v instanceof Time || v instanceof DateTime ? `GMT${gmtText(v.offset, item.count === 4)}` : undefined
    case 'zone': return v instanceof DateTime ? (v.zone ?? (v.offset === 0 ? 'Z' : gmtText(v.offset, true))) : undefined
    case 'zoneName': return v instanceof DateTime ? zoneText(v, item.letter === 'v', item.count === 4) : undefined
  }
}

const two = (n: number): string => String(n).padStart(2, '0')
function gmtText(offset: number, full: boolean): string {
  if (offset === 0) return ''
  const abs = Math.abs(offset), h = Math.floor(abs / 3600), m = Math.floor(abs / 60) % 60, s = abs % 60
  return (offset < 0 ? '-' : '+') + (full ? two(h) : h) + (full || m || s ? `:${two(m)}` : '') + (s ? `:${two(s)}` : '')
}
/** 1: `+hh[mm]`, 2: `+hhmm`, 3: `+hh:mm`, 4: `+hhmm[ss]`, 5: `+hh:mm[:ss]`. */
function offsetText(offset: number, count: number, zero: string): string {
  if (offset === 0 && zero) return zero
  const abs = Math.abs(offset), m = Math.floor(abs / 60) % 60, s = abs % 60
  const colon = count === 3 || count === 5 ? ':' : ''
  return (offset < 0 ? '-' : '+') + two(Math.floor(abs / 3600)) + (count > 1 || m ? colon + two(m) : '') + (count > 3 && s ? colon + two(s) : '')
}

const nameFormats = new Map<string, Intl.DateTimeFormat>()
function zoneText(v: DateTime, generic: boolean, long: boolean): string {
  if (v.zone === undefined) return v.offset === 0 ? 'Z' : gmtText(v.offset, true)
  const style = generic ? 'longGeneric' : 'long'
  const key = `${style} ${v.zone}`
  let format = nameFormats.get(key)
  if (!format) nameFormats.set(key, (format = new Intl.DateTimeFormat('en-US', { timeZone: v.zone, timeZoneName: style })))
  const instant = Math.max(-8.64e15, Math.min(8.64e15, v.epochSecond * 1000))
  const name = format.formatToParts(instant).find((p) => p.type === 'timeZoneName')!.value
  if (long) return name
  const names = ZONES[name.replace(SEASON, '')]
  return names?.[generic ? 2 : / (Daylight|Summer) /.test(name) ? 1 : 0] ?? (v.offset === 0 ? 'GMT' : `GMT${gmtText(v.offset, true)}`)
}

/** `format(value, pattern)` for a date or time. */
export function formatTemporal(v: Temporal, pattern: string): string {
  let text: string | undefined
  try {
    text = write(compile(pattern), v)
  } catch (e) {
    if (e !== BAD_PATTERN) throw e
  }
  if (text === undefined) throw unsupported(kindOf(v))
  return text
}

// ---------------------------------------------------------------- reading

interface Reader {
  text: string
  at: number
  fields: Map<string, number>
  zone?: Zone
}

function set(r: Reader, field: string, value: number): void {
  const had = r.fields.get(field)
  if (had !== undefined && had !== value) throw NO_MATCH
  r.fields.set(field, value)
}

function read(items: readonly Item[], r: Reader): void {
  for (const item of items) {
    if (item.type === 'optional') {
      const { at, zone } = r
      const fields = new Map(r.fields)
      try {
        read(item.items, r)
      } catch (e) {
        if (e !== NO_MATCH) throw e
        r.at = at
        r.fields = fields
        if (zone === undefined) delete r.zone
        else r.zone = zone
      }
    } else if (item.type === 'literal') {
      if (!r.text.startsWith(item.text, r.at)) throw NO_MATCH
      r.at += item.text.length
    } else if (item.pad > 0) {
      const end = r.at + item.pad
      if (end > r.text.length) throw NO_MATCH
      while (r.at < end && r.text[r.at] === ' ') r.at++
      const inner: Reader = { ...r, text: r.text.slice(0, end) }
      readField(item, inner)
      if (inner.at !== end) throw NO_MATCH
      r.at = end
      if (inner.zone) r.zone = inner.zone
    } else readField(item, r)
  }
}

function readField(item: Exclude<Item, { type: 'optional' | 'literal' }>, r: Reader): void {
  switch (item.type) {
    case 'number': return readNumber(item, r)
    case 'text': {
      // The longest name wins, and the first of those that are written alike.
      const names = item.names.map((name, i) => ({ name, i })).sort((a, b) => b.name.length - a.name.length)
      const hit = names.find(({ name }) => r.text.startsWith(name, r.at))
      if (!hit) throw NO_MATCH
      r.at += hit.name.length
      return set(r, item.field, item.field === 'half' || item.field === 'era' || item.field === 'period' ? hit.i : hit.i + 1)
    }
    case 'fraction': {
      const digits = /^\d+/.exec(r.text.slice(r.at, r.at + item.digits))?.[0] ?? ''
      if (digits.length < item.digits) throw NO_MATCH
      r.at += item.digits
      return set(r, 'nano', Number(digits.padEnd(9, '0')))
    }
    case 'offset': return readOffset(OFFSETS[item.count - 1]!, item.letter === 'X', r)
    case 'gmt': {
      if (!r.text.startsWith('GMT', r.at)) throw NO_MATCH
      r.at += 3
      const m = (item.count === 4 ? /^([+-])(\d\d):(\d\d)(?::(\d\d))?/ : /^([+-])(\d\d?)(?::(\d\d)(?::(\d\d))?)?/).exec(r.text.slice(r.at))
      return m ? setOffset(m, r) : set(r, 'offset', 0)
    }
    case 'zone': case 'zoneName': return readZone(item.type === 'zoneName', r)
  }
}

function readNumber(item: NumberField, r: Reader): void {
  const { text } = r
  let at = r.at
  const sign = text[at]
  if (sign === '+' || sign === '-') {
    if (sign === '+' ? item.sign !== 'plus' : item.sign === 'none') throw NO_MATCH
    at++
  }
  const start = at
  while (at < text.length && at - start < item.max + item.after && text[at]! >= '0' && text[at]! <= '9') at++
  // Fields that follow without anything between take their digits from the end.
  if (item.after > 0) at = Math.min(at, start + Math.max(item.min, at - start - item.after))
  const length = at - start
  if (length < item.min) throw NO_MATCH
  let value = Number(text.slice(start, at))
  if (sign === '-') {
    if (value === 0) throw NO_MATCH
    value = -value
  } else if (item.sign === 'plus' && (sign === '+' ? length <= item.min : length > item.min)) throw NO_MATCH
  if (!Number.isSafeInteger(value)) throw NO_MATCH
  r.at = at
  if (item.field.endsWith('2')) return set(r, item.field.slice(0, -1), 2000 + value)
  set(r, item.field, value)
}

const OFFSETS = [/^([+-])(\d\d)(?:(\d\d))?/, /^([+-])(\d\d)(\d\d)/, /^([+-])(\d\d):(\d\d)/, /^([+-])(\d\d)(\d\d)(?:(\d\d))?/, /^([+-])(\d\d):(\d\d)(?::(\d\d))?/]
function readOffset(form: RegExp, zero: boolean, r: Reader): void {
  if (zero && r.text[r.at] === 'Z') {
    r.at++
    return set(r, 'offset', 0)
  }
  const m = form.exec(r.text.slice(r.at))
  if (!m) throw NO_MATCH
  setOffset(m, r)
}
function setOffset(m: RegExpExecArray, r: Reader): void {
  const minutes = Number(m[3] ?? 0), seconds = Number(m[4] ?? 0)
  const offset = Number(m[2]) * 3600 + minutes * 60 + seconds
  if (offset > 64800 || minutes > 59 || seconds > 59) throw NO_MATCH
  r.at += m[0].length
  set(r, 'offset', m[1] === '-' && offset !== 0 ? -offset : offset)
}

let byName: [string, string][] | undefined
function readZone(names: boolean, r: Reader): void {
  const rest = r.text.slice(r.at)
  const take = (length: number, zone: Zone): void => {
    r.at += length
    r.zone = zone
  }
  if (names) {
    byName ??= Object.entries(ZONES).flatMap(([long, [std, dst, , zone]]): [string, string][] =>
      [long, long.replace(' Time', ' Standard Time'), long.replace(' Time', ' Daylight Time'), long.replace(' Time', ' Summer Time'), std, dst].map((n) => [n, zone]))
    let best: [string, string] | undefined
    for (const e of byName) if (rest.startsWith(e[0]) && !(best && best[0].length >= e[0].length)) best = e
    // `UTC` may also begin the name of a zone.
    if (best && !/^[A-Za-z]*\//.test(rest)) return take(best[0].length, { name: best[1] })
  }
  const id = /^(?:[+-]\d\d(?::?\d\d(?::?\d\d)?)?|[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*)/.exec(rest)?.[0] ?? ''
  // The longest name of a zone, which may be followed by more letters or digits.
  for (let length = Math.min(id.length, 40); length > 0; length--) {
    let zone: Zone
    try {
      zone = parseZone(id.slice(0, length))
    } catch {
      if (id[0] === '+' || id[0] === '-') break
      continue
    }
    return take(length, zone)
  }
  throw NO_MATCH
}

// ---------------------------------------------------------------- from fields to a value

function within(n: number, low: number, high: number): number {
  if (n < low || n > high) throw NO_MATCH
  return n
}

/** Days since 1970, when the fields name a date. */
function resolveDate(f: Map<string, number>): number | undefined {
  const era = f.get('era'), yearOfEra = f.get('yearOfEra')
  if (era !== undefined && yearOfEra === undefined) within(era, 0, 1)
  let year = f.get('year')
  if (yearOfEra !== undefined) {
    within(yearOfEra, 1, 1_000_000_000)
    const y = (era ?? (year === undefined || year > 0 ? 1 : 0)) === 1 ? yearOfEra : 1 - yearOfEra
    if (year !== undefined && year !== y) throw NO_MATCH
    year = y
  }
  if (year !== undefined) within(year, -999_999_999, 999_999_999)
  const month = f.get('month'), day = f.get('day'), dayOfYear = f.get('dayOfYear')
  const local = f.get('localDay') ?? (f.has('dayOfWeek') ? (f.get('dayOfWeek')! % 7) + 1 : undefined)
  if (month !== undefined) within(month, 1, 12)
  if (local !== undefined) within(local, 1, 7)
  let days: number | undefined
  const mjd = f.get('modifiedJulianDay')
  if (mjd !== undefined) days = within(mjd, -4e11, 4e11) - MODIFIED_JULIAN_EPOCH
  // The 31st of a shorter month is its last day.
  else if (year !== undefined && month !== undefined && day !== undefined) days = daysFromCivil(year, month, Math.min(within(day, 1, 31), monthLength(year, month)))
  else if (year !== undefined && month !== undefined && local !== undefined && f.has('alignedWeek')) {
    const first = daysFromCivil(year, month, 1) + (within(f.get('alignedWeek')!, 1, 5) - 1) * 7
    days = first + ((local - localDay(first) + 7) % 7)
  } else if (year !== undefined && dayOfYear !== undefined) days = daysFromCivil(year, 1, 1) + within(dayOfYear, 1, daysFromCivil(year + 1, 1, 1) - daysFromCivil(year, 1, 1)) - 1
  else if (year !== undefined && month !== undefined && local !== undefined && f.has('weekOfMonth')) {
    const first = daysFromCivil(year, month, 1)
    days = first - (localDay(first) - 1) + (within(f.get('weekOfMonth')!, 0, 6) - 1) * 7 + local - 1
  } else if (local !== undefined && f.has('weekYear') && f.has('week')) days = firstWeek(within(f.get('weekYear')!, -999_999_999, 999_999_999)) + (within(f.get('week')!, 1, 53) - 1) * 7 + local - 1
  if (days === undefined) return undefined
  const date = new CypherDate(days)
  for (const [name, value] of f) {
    if (name === 'day' && value > monthLength(date.year, date.month)) continue
    const is = fieldOf(date, name)
    if (is !== undefined && is !== value) throw NO_MATCH
  }
  return days
}

/** Nanoseconds since midnight, which are a whole day for 24:00. */
function resolveTime(f: Map<string, number>): number | undefined {
  const whole = f.get('nanoOfDay'), millis = f.get('milliOfDay')
  if (whole !== undefined || millis !== undefined) {
    const time = new LocalTime(whole === undefined ? within(millis!, 0, NANOS_PER_DAY / 1_000_000 - 1) * 1_000_000 + (f.get('nano') ?? 0) % 1_000_000 : within(whole, 0, NANOS_PER_DAY - 1))
    for (const [name, value] of f) if ((fieldOf(time, name) ?? value) !== value) throw NO_MATCH
    return time.nanos
  }
  const hours: number[] = []
  if (f.has('hour')) hours.push(within(f.get('hour')!, 0, 24))
  if (f.has('clockHour')) hours.push(within(f.get('clockHour')!, 0, 24) % 24)
  const minute = f.get('minute'), second = f.get('second'), nano = f.get('nano')
  if (minute !== undefined) within(minute, 0, 59)
  if (second !== undefined) within(second, 0, 59)
  if (nano !== undefined) within(nano, 0, NANOS_PER_SECOND - 1)
  const half = f.get('half'), period = f.has('period') ? PERIODS[f.get('period')!] : undefined
  const ofHalf = f.has('clockHalfHour') ? within(f.get('clockHalfHour')!, 0, 12) % 12 : f.has('halfHour') ? within(f.get('halfHour')!, 0, 11) : undefined
  if (ofHalf !== undefined) {
    if (half !== undefined) hours.push(half * 12 + ofHalf)
    else if (period) hours.push(ofHalf + 12 >= period[2] && ofHalf + 12 < period[3] ? ofHalf + 12 : ofHalf)
    else if (hours.length === 0) return undefined
    else if (hours[0]! % 12 !== ofHalf) throw NO_MATCH
  } else if (hours.length === 0 && minute === undefined && second === undefined && nano === undefined) {
    // A part of the day alone stands for its middle.
    return period ? period[4] * 3600 * NANOS_PER_SECOND : half !== undefined ? (half * 12 + 6) * 3600 * NANOS_PER_SECOND : undefined
  }
  const hour = hours[0]
  if (hour === undefined) return undefined
  if (hours.some((h) => h !== hour)) throw NO_MATCH
  if (half !== undefined && Math.floor((hour % 24) / 12) !== half) throw NO_MATCH
  if (period && ofHalf === undefined && (hour < period[2] || hour >= period[3])) throw NO_MATCH
  if ((minute === undefined && (second !== undefined || nano !== undefined)) || (second === undefined && nano !== undefined)) return undefined
  if (hour === 24 && (minute || second || nano)) throw NO_MATCH
  return (hour * 3600 + (minute ?? 0) * 60 + (second ?? 0)) * NANOS_PER_SECOND + (nano ?? 0)
}

/** `date(text, pattern)` and the other constructors that take a pattern. */
export function parseTemporal(kind: TemporalKind, text: string, pattern: string): Temporal {
  try {
    const r: Reader = { text, at: 0, fields: new Map() }
    read(compile(pattern), r)
    if (r.at !== text.length) throw NO_MATCH
    let days = resolveDate(r.fields)
    let nanos = resolveTime(r.fields)
    if (nanos === NANOS_PER_DAY) {
      nanos = 0
      if (days !== undefined) days++
    }
    const offset = r.fields.get('offset')
    const need = (x: number | undefined): number => {
      if (x === undefined) throw NO_MATCH
      return x
    }
    switch (kind) {
      case 'date': return new CypherDate(need(days))
      case 'localtime': return new LocalTime(need(nanos))
      case 'time': return new Time(need(nanos), offset ?? r.zone?.offset ?? 0)
      case 'localdatetime': return new LocalDateTime(need(days), nanos ?? 0)
      case 'datetime': {
        if (offset !== undefined && nanos !== undefined && r.zone?.name !== undefined) {
          const exact = new DateTime(need(days), nanos ?? 0, offset)
          return dateTimeFromEpoch(exact.epochSecond, exact.nanosecond, r.zone)
        }
        // Without a time it is midnight in UTC, whatever zone the text has.
        return attachZone(need(days), nanos ?? 0, nanos === undefined ? UTC_ZONE : (r.zone ?? { offset: offset ?? 0 }))
      }
    }
  } catch (e) {
    if (e !== NO_MATCH && e !== BAD_PATTERN) throw e
    throw mismatch(kind, text, pattern)
  }
}

// ---------------------------------------------------------------- durations

/** Letters that mean the same, by the name of the unit. */
const UNITS: Record<string, string> = { y: 'y', Y: 'y', u: 'y', q: 'q', Q: 'q', M: 'M', L: 'M', w: 'w', W: 'w', d: 'd', D: 'd', H: 'H', h: 'H', K: 'H', k: 'H', m: 'm', s: 's', S: 'S', n: 'S', A: 'A', N: 'N' }

type DurationPart = { unit: string; count: number } | string
function durationParts(pattern: string): DurationPart[] {
  const parts: DurationPart[] = []
  const tokens = /'((?:[^']|'')*)'|([yYuqQMLwWdDHhKkmsSnAN])\2*|[^]/gy
  for (const m of pattern.matchAll(tokens)) {
    if (m[2] !== undefined) parts.push({ unit: UNITS[m[2]]!, count: m[0].length })
    else if (m[1] !== undefined) parts.push(m[1].replaceAll("''", "'"))
    else if (m[0] === "'") throw unbalanced()
    else parts.push(m[0])
  }
  return parts
}

/** `format(duration, pattern)`: each unit counts what the larger units of its group in the pattern leave. */
export function formatDuration(d: Duration, pattern: string): string {
  const parts = durationParts(pattern)
  const has = new Set(parts.map((p) => (typeof p === 'string' ? '' : p.unit)))
  let seconds = d.seconds
  if (has.has('H')) seconds = imod(seconds, 3600)
  const minutes = idiv(seconds, 60)
  if (has.has('m')) seconds = imod(seconds, 60)
  const rest = has.has('s') ? 0 : seconds
  const months = has.has('y') ? imod(d.months, 12) : d.months
  const value = (unit: string): Int => {
    switch (unit) {
      case 'y': return idiv(d.months, 12)
      case 'q': return idiv(months, 3)
      case 'M': return has.has('q') ? imod(months, 3) : months
      case 'w': return idiv(d.days, 7)
      case 'd': return has.has('w') ? imod(d.days, 7) : d.days
      case 'H': return idiv(d.seconds, 3600)
      case 'm': return minutes
      case 's': return seconds
      case 'A': return iadd(imul(rest, 1000), Math.floor(d.nanoseconds / 1_000_000))
      default: return has.has('A') ? d.nanoseconds % 1_000_000 : iadd(imul(rest, NANOS_PER_SECOND), d.nanoseconds)
    }
  }
  return parts.map((p) => {
    if (typeof p === 'string') return p
    if (p.unit !== 'S') return String(value(p.unit)).padStart(p.count, '0')
    if (p.count > 9) throw new Neo4jError('Neo.ClientError.Statement.ArgumentError', 'A pattern can have at most 9 digits for the fraction of a second.', { gqlStatus: '42001' })
    return String(d.nanoseconds).padStart(9, '0').slice(0, p.count)
  }).join('')
}

/** `duration(text, pattern)`. */
export function parseDurationPattern(text: string, pattern: string): Duration {
  const parts = durationParts(pattern)
  const units: string[] = []
  let form = ''
  let last: DurationPart = ''
  for (const p of parts) {
    if (typeof p === 'string') form += p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    else {
      if (units.includes(p.unit)) throw mismatch('duration', text, pattern)
      units.push(p.unit)
      // Without anything between two numbers only the sign of the second shows where the first one ends.
      form += typeof last === 'string' ? '([+-]?\\d+)' : '([+-]\\d+)'
    }
    last = p
  }
  const m = new RegExp(`^${form}$`).exec(text)
  if (!m) throw mismatch('duration', text, pattern)
  let months: Int = 0, days: Int = 0, seconds: Int = 0, nanos: Int = 0
  units.forEach((unit, i) => {
    const digits = m[i + 1]!
    const big = BigInt(digits.replace('+', ''))
    if (big > INT64_MAX || big < INT64_MIN) throw overflow(digits)
    const n = normInt(big)
    switch (unit) {
      case 'y': months = iadd(months, imul(n, 12)); break
      case 'q': months = iadd(months, imul(n, 3)); break
      case 'M': months = iadd(months, n); break
      case 'w': days = iadd(days, imul(n, 7)); break
      case 'd': days = iadd(days, n); break
      case 'H': seconds = iadd(seconds, imul(n, 3600)); break
      case 'm': seconds = iadd(seconds, imul(n, 60)); break
      case 's': seconds = iadd(seconds, n); break
      case 'A':
        seconds = iadd(seconds, idiv(n, 1000))
        nanos = iadd(nanos, imul(imod(n, 1000), 1_000_000))
        break
      case 'N': nanos = iadd(nanos, n); break
      default: nanos = iadd(nanos, digits.replace(/^[+-]/, '').length >= 9 ? n : imul(n, 10 ** (9 - digits.replace(/^[+-]/, '').length)))
    }
  })
  return new Duration(months, days, seconds, nanos)
}
function overflow(value: string): Neo4jError {
  return new Neo4jError('Neo.ClientError.Statement.ArgumentError', `Invalid value for duration, will cause overflow. Value was ${value}`, {
    gqlStatus: '22015', gqlCause: { gqlStatus: '22N28', description: "error: data exception - overflow error. The result of the operation 'duration()' has caused an overflow." },
  })
}
