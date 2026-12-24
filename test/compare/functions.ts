/**
 * Calls every function with ordinary and awkward arguments here and on a real Neo4j, and shows where the answers differ:
 *
 *   node test/compare/functions.ts bolt://localhost:7687 neo4j password [part of the call] [examples of each kind] [fails/answers]
 *
 * It changes nothing in that database.
 */
import neo4j from 'neo4j-driver'
import { startServer } from '../../src/server.ts'

const [url = 'bolt://localhost:7687', user = 'neo4j', password = 'neo4j', only = '', most = '3', want = ''] = process.argv.slice(2)
const server = await startServer({ boltPort: 0, httpPort: false, auth: false })
const connect = (to: string, token?: ReturnType<typeof neo4j.auth.basic>) => neo4j.driver(to, token, { maxConnectionPoolSize: 12, disableLosslessIntegers: false })
const here = connect(server.boltUrl), there = connect(url, neo4j.auth.basic(user, password))

const numbers = ['0', '1', '-1', '2', '7', '-3', '9223372036854775807', '-9223372036854775808', '0.5', '-1.5', '2.5', '1e300', '-0.0', 'NaN', 'Infinity', '1e-7', '123456789.125']
const strings = ["''", "'a'", "'Abc'", "' x y '", "'12'", "'-1.5e3'", "'0x1F'", "'true'", "'äß€𝄞'", "'2024-02-29'", "'P1Y2M3DT4H'", "'a,b,,c'"]
const lists = ['[]', '[1]', '[1, 2, 3]', '[1, null, 2.5]', "['b', 'a']", '[[1], [2]]', "[1, 'a', true]", '[true, false]']
const times = ["date('2024-02-29')", "datetime('2024-03-31T01:30:00[Europe/Berlin]')", "datetime('1969-12-31T23:59:59.999999999Z')", "localdatetime('2024-12-31T12:00:00.123')", "time('12:30:15.5+02:00')", "localtime('23:59:59')"]
const durations = ["duration('P1Y2M3DT4H5M6.789S')", "duration('-P1M')", "duration({days: 1.5, seconds: -0.5})", "duration('PT0S')"]
const other = ['null', 'true', 'false', '{}', '{a: 1, b: null}', 'point({x: 1, y: 2})', 'point({longitude: 12.5, latitude: 56.1, height: 10})']
const every = [...numbers, ...strings, ...lists, ...times, ...durations, ...other]
const few = ['0', '1', '-2', '3', '0.5', '9223372036854775807', 'NaN', "''", "'a'", "'b,'", '[1, 2]', 'null', 'true', times[0]!, times[1]!, durations[0]!, '{a: 1}']

const calls: string[] = []
const one = 'abs ceil floor round sign sqrt exp log log10 sin cos tan cot asin acos atan degrees radians haversin sinh cosh tanh coth isNaN toInteger toFloat toString toBoolean toIntegerOrNull toFloatOrNull toStringOrNull toBooleanOrNull toIntegerList toFloatList toStringList toBooleanList size char_length character_length length head last tail reverse keys properties isEmpty toLower toUpper lower upper trim ltrim rtrim btrim valueType date datetime localdatetime time localtime duration coll.sort coll.max coll.min coll.distinct coll.flatten normalize exists cardinality count sum avg min max stDev stDevP collect'.split(' ')
for (const f of one) for (const x of every) calls.push(`${f}(${x})`)
const two = 'atan2 left right split round trim ltrim rtrim btrim range nullIf coalesce point.distance duration.between duration.inMonths duration.inDays duration.inSeconds coll.indexOf coll.remove datetime.truncate percentileCont percentileDisc'.split(' ')
for (const f of two) for (const x of [...few, ...lists.slice(0, 4), ...times]) for (const y of few) calls.push(`${f}(${x}, ${y})`)
for (const op of ['+', '-', '*', '/', '%', '^', '=', '<', '>=', 'IN', '||', 'STARTS WITH', '=~', 'AND', 'XOR']) for (const x of [...few, ...lists.slice(1, 5), ...durations, ...times.slice(2)]) for (const y of [...few, ...durations.slice(1, 3), times[3]!]) calls.push(`${x} ${op} ${y}`)
for (const type of ['INTEGER', 'FLOAT', 'STRING', 'BOOLEAN', 'DATE', 'LIST<INTEGER>', 'LIST<ANY>', 'MAP', 'ANY NOT NULL', 'ZONED DATETIME', 'DURATION', 'POINT', 'INTEGER | FLOAT']) for (const x of every) calls.push(`${x} IS :: ${type}`)
const units = 'millennium century decade year weekYear quarter month week day hour minute second millisecond microsecond'.split(' ')
for (const kind of ['date', 'datetime', 'localdatetime', 'time', 'localtime']) for (const u of units) for (const x of times) calls.push(`${kind}.truncate('${u}', ${x})`, `${kind}.truncate('${u}', ${x}, {day: 2})`)
const parts = 'year quarter month week weekYear dayOfQuarter quarterDay day ordinalDay dayOfWeek weekDay hour minute second millisecond microsecond nanosecond timezone offset offsetMinutes offsetSeconds epochMillis epochSeconds years months days hours minutes seconds milliseconds nanoseconds monthsOfYear minutesOfHour nanosecondsOfSecond x y z crs srid longitude latitude height nope'.split(' ')
for (const x of [...times, ...durations, ...other.slice(-2)]) for (const p of parts) calls.push(`${x}.${p}`)
for (const s of ['2024', '202402', '2024-W05', '2024-W05-3', '2024-060', '20240229T1030', '2024-02-30', '10:30', '103015.123456789', '24:00', '10:30Z', '10:30+0130', '10:30-18:00', '2024-02-29T10:30[Asia/Kolkata]', '2024-02-29T10:30+01:00[Europe/Paris]', 'P1.5Y', 'P2W', 'PT1.5H', '-P1D', 'P-1DT-1H', 'P', 'PT', 'P2024-02-29T10:30:00', '+999999999-01-01', '-0001-01-01', '2024-Q1-05', 'x']) for (const f of ['date', 'datetime', 'localdatetime', 'time', 'localtime', 'duration']) calls.push(`${f}('${s}')`)
for (const m of ['{year: 2024}', '{year: 2024, month: 13}', '{year: 2024, week: 5, dayOfWeek: 2}', '{year: 2024, quarter: 3, dayOfQuarter: 45}', '{year: 2024, ordinalDay: 366}', '{year: 2023, ordinalDay: 366}', '{hour: 25}', '{hour: 10, minute: 5, millisecond: 3, nanosecond: 7}', '{hour: 10, second: 5}', "{hour: 10, timezone: '+05:30'}", "{year: 2024, month: 10, day: 27, hour: 2, minute: 30, timezone: 'Europe/Berlin'}", '{epochSeconds: 1e3}', '{epochSeconds: 100, nanosecond: 5}', '{epochMillis: -5}', '{days: 1, hours: -25}', '{months: 1.5}', '{weeks: 2.5}', '{nope: 1}', "{date: date('2024-05-06'), day: 1}", "{datetime: datetime('2024-05-06T10:00Z'), timezone: '+02:00'}", '{year: null}', "{year: '2024'}", '{x: 1, y: 2, z: 3}', "{x: 1, y: 2, crs: 'wgs-84'}", '{longitude: 200, latitude: 91}', '{x: 1}', '{x: 1, y: 2, srid: 4326}', '{x: null, y: 1}']) for (const f of ['date', 'datetime', 'localdatetime', 'time', 'localtime', 'duration', 'point']) calls.push(`${f}(${m})`)

const chosen = [...new Set(calls)].filter((c) => c.includes(only) && !/^(date|datetime|localdatetime|time|localtime)\((null|\{\}|'')?\)$/.test(c))
const text = (v: unknown): string => {
  if (typeof v === 'number') return Object.is(v, -0) ? 'float -0' : `float ${Number.isFinite(v) ? Number(v.toPrecision(14)) : v}`
  if (v === null || typeof v !== 'object') return typeof v === 'string' ? JSON.stringify(v) : String(v)
  if (Array.isArray(v)) return `[${v.map(text).join(', ')}]`
  if (v.constructor === Object) return `{${Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => `${k}: ${text(x)}`).join(', ')}}`
  return `${v.constructor.name} ${v}`
}
const ask = async (driver: typeof here, call: string): Promise<[string, string]> => {
  const s = driver.session({ defaultAccessMode: 'READ' })
  try {
    return [text((await s.run(`RETURN ${call} AS v`)).records[0]!.get('v')), '']
  } catch (e) {
    return [(e as { code: string }).code, (e as Error).message]
  } finally {
    await s.close()
  }
}
let same = 0, words = 0
const wrong: string[] = []
const kinds = new Map<string, number>()
await Promise.all(Array.from({ length: 12 }, async () => {
  for (let c = chosen.pop(); c !== undefined; c = chosen.pop()) {
    const [[a, am], [b, bm]] = await Promise.all([ask(here, c), ask(there, c)])
    if (a === b) {
      same++
      if (am !== bm) words++
      continue
    }
    const kind = `${c.replace(/[(\s].*/, '')} ${a.startsWith('Neo.') ? 'fails' : 'answers'}/${b.startsWith('Neo.') ? 'fails' : 'answers'}`
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1)
    if (kinds.get(kind)! <= Number(most) && kind.includes(want)) wrong.push(`${c}\n  here:  ${a} ${am.split('\n')[0]!.slice(0, 160)}\n  neo4j: ${b} ${bm.split('\n')[0]!.slice(0, 160)}`)
  }
}))
console.log(wrong.sort().join('\n'))
console.log(`${same} the same (${words} fail with other words), different: ${[...kinds].map(([k, n]) => `${n} x ${k}`).join('; ') || 'none'}`)
await Promise.all([here.close(), there.close()])
await server.close()
