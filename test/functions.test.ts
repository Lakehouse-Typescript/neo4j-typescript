import assert from 'node:assert/strict'
import { test } from 'node:test'
import { float } from '../src/index.ts'
import { fails, open } from './helpers.ts'

// Answers of Neo4j 2026.11, found with test/compare/functions.ts. `toString` shows values of types JavaScript has not.
const ANSWERS: Record<string, unknown> = {
  "toInteger('0x1F')": 31, "toInteger('-0x1F')": -31, "toInteger('0o17')": 15, "toInteger('017')": 17, "toInteger('0X1f')": null, "toInteger('0x7FFFFFFFFFFFFFFFFF')": null, "toInteger('1_000')": 1000, "toInteger('1e3')": 1000, "toFloat('0x1F')": 31,
  "toStringOrNull([1, 'a', {b: 2.0}, [null, date('2024-01-01')]])": '[1, a, {b: 2.0}, [null, 2024-01-01]]', 'toStringList([1, null, [1]])': ['1', 'null', '[1]'],
  "toString(time('12:30+02:00'))": '12:30:00+02:00', "toString(time('12:30:00.120Z'))": '12:30:00.12Z', "toString(localdatetime('2024-01-01T12:30:15.5'))": '2024-01-01T12:30:15.5', "toString(duration('PT1.5S'))": 'PT1.5S',
  'toString(point({longitude: 1, latitude: 2}))': "point({x: 1.0, y: 2.0, crs: 'wgs-84'})",
  'round(1.25, 1.9)': 1.3, 'round(-0.4)': 0, 'round(2.5)': 3, 'round(-2.5)': -2, 'round(7, 0.0/0.0)': 7,
  'coll.max([1, null])': null, 'coll.min([1, null])': 1, 'coll.max([])': null, "coll.max([1, 'a', 2.5, true])": 2.5,
  "'a' + true": 'atrue', "true + 'a'": 'truea', '{a: 1, b: 2} + {b: 3}': { a: 1, b: 3 }, '{a: 1} + [1]': [{ a: 1 }, 1], '{a: 1} + null': null,
  "duration('P1D') <= duration('P1D')": true, "duration('P1D') < duration('P1D')": null, "duration('P1D') >= duration('PT24H')": null, 'point({x: 1, y: 2}) >= point({x: 1, y: 2})': true, 'point({x: 1, y: 2}) <= point({x: 3, y: 3})': null,
  'radians(1.5)': 0.026179938779914945, 'degrees(0.1)': 5.729577951308233, 'coll.insert(null, 1, 1)': null, 'coll.insert([1], null, 1)': null, 'coll.insert([1], 0, null)': [null, 1],
  'toString(vector([1, 2.5, 0.1], 3, FLOAT32))': 'vector([1.0, 2.5, 0.1], 3, FLOAT32)', 'toString(vector([1, 2], 2, INT8))': 'vector([1, 2], 2, INTEGER8)', 'toIntegerList(vector([1.5, 2], 2, FLOAT32))': [1, 2], 'toFloatList(vector([1, 2], 2, INT8))': [1, 2],
  "date('2024-02-29').quarterDay": 60, 'datetime({epochMillis: -1}).epochSeconds': 0, 'datetime({epochMillis: -1001}).epochSeconds': -1, 'datetime({epochMillis: -1500}).epochMillis': -1500,
  'toString(date({year: 2024, month: null}))': '2024-01-01', 'toString(duration({days: 1, hours: null}))': 'P1D', 'point({x: 1, y: null})': null, "duration.between([1], null)": null,
}
test('functions answer as Neo4j does', async (t) => {
  const db = await open(t)
  for (const [call, expected] of Object.entries(ANSWERS)) assert.deepEqual((await db.query(`RETURN ${call} AS v`)).rows, [{ v: expected }], call)
  assert.deepEqual((await db.query('UNWIND [] AS x RETURN stDev(x) AS a, stDevP(x) AS b, avg(x) AS c, sum(x) AS d')).rows, [{ a: null, b: null, c: null, d: 0 }])
  assert.deepEqual((await db.query('UNWIND [1, null] AS x RETURN stDev(x) AS a, percentileCont(x, 0.5) AS b')).rows, [{ a: 0, b: 1 }])
})

test('positions may be FLOAT, as many drivers send them', async (t) => {
  const db = await open(t)
  const { rows } = await db.query("RETURN range(0, $n) AS a, [1, 2, 3][..$n] AS b, [1, 2, 3][$n..] AS c, substring('abcdef', $n, $n) AS d, left('abc', $n) AS e, right('abc', $n) AS f", { n: float(2) })
  assert.deepEqual(rows, [{ a: [0, 1, 2], b: [1, 2], c: [3], d: 'cd', e: 'ab', f: 'bc' }])
  assert.deepEqual((await db.query('UNWIND range(1.9, $n) AS i RETURN collect(i) AS a'.replace('1.9', '$m'), { m: 1.9, n: 3.9 })).rows, [{ a: [1, 2, 3] }])
  await fails(db.query('RETURN [1, 2, 3][$n] AS a', { n: float(1) }), 'Neo.ClientError.Statement.TypeError', /non-integer number index/)
  await fails(db.query('UNWIND [1, 2] AS i RETURN i LIMIT $n', { n: float(1) }), 'Neo.ClientError.Statement.ArgumentError', /non-negative integer/)
})

test('functions fail as Neo4j does', async (t) => {
  const db = await open(t)
  const S = 'Neo.ClientError.Statement.'
  for (const [call, code, message] of [
    ["date('2024-02-30')", 'SyntaxError', /FEBRUARY 30/], ["datetime('x')", 'SyntaxError', /Text cannot be parsed to a DateTime/], ["duration('P')", 'SyntaxError', /Text cannot be parsed to a Duration/],
    ['date({year: 2024, nope: 1})', 'ArgumentError', /No such field: nope/], ['localtime({hour: 1, day: 2})', 'TypeError', /Not supported: day/], ['date({})', 'ArgumentError', /At least one temporal unit/], ['date({date: null})', 'ArgumentError', /Cannot construct date from: NO_VALUE/],
    ["date('2024-01-01').hour", 'TypeError', /No such field: hour/], ["date.truncate('hour', date('2024-01-01'))", 'TypeError', /Unit too small for truncation: Hours/], ["time.truncate('month', time('10:00Z'))", 'TypeError', /too large/],
    ["duration('P1D') / 0", 'ArithmeticError', /by zero/], ["duration('P1D') / 0.0", 'ArgumentError', /overflow/], ["duration('P1D') * (0.0 / 0.0)", 'ArgumentError', /Value was NaN/], ["duration('P1D') * 1e300", 'ArgumentError', /overflow/],
    ['range(1, null)', 'TypeError', /end value/], ['true + true', 'SyntaxError', /Type mismatch/], ['round(1.5, -1)', 'ArgumentError', /cannot be negative/],
  ] as const) await fails(db.query(`RETURN ${call} AS v`), S + code, message)
})

test('one MATCH cannot repeat relationships in both ways', async (t) => {
  const db = await open(t)
  await fails(db.query('MATCH (a)-[*1..2]->(b), (c)-[:R]->{1,2}(d) RETURN 1'), 'Neo.ClientError.Statement.SyntaxError', /Mixing variable-length relationships/)
  await fails(db.query('MATCH (a) ((x)-[*1..2]->(y)){1,2} (d) RETURN 1'), 'Neo.ClientError.Statement.SyntaxError', /cannot be part of a quantified path pattern/)
  await db.query('MATCH (a)-[*1..2]->(b) MATCH (c)-[:R]->{1,2}(d) RETURN 1')
})

test('functions check their arguments as Neo4j does', async (t) => {
  const db = await open(t)
  // A type that is only known to be wrong once there is a value.
  for (const call of ['reverse(1)', 'date(1)', 'duration([1])', 'toInteger([1])']) {
    assert.deepEqual((await db.query(`UNWIND [] AS x RETURN ${call} AS v`)).rows, [], call)
    await assert.rejects(db.query(`RETURN ${call}`), call)
  }
  await fails(db.query('RETURN date(1)'), 'Neo.ClientError.Procedure.ProcedureCallFailed', /^Invalid call signature for DateFunction: Provided input was \[Long\(1\)/)
  for (const call of ['range(-1.1, 1)', 'range(0, -(2.0))', 'range(1.0, 3)']) await fails(db.query(`RETURN ${call}`), 'Neo.ClientError.Statement.SyntaxError', /expected Integer but was Float/)
  await fails(db.query("RETURN round(1.5, 1, 'x')"), 'Neo.ClientError.Statement.ArgumentError', /Unknown rounding mode/)
  await fails(db.query("RETURN normalize('a', 'x')"), 'Neo.ClientError.Statement.ArgumentError', /Invalid normal form/)
  await fails(db.query("RETURN split('a1b', [1])"), 'Neo.ClientError.Statement.TypeError')
  await db.query('CREATE (:P {x: 1, y: 2})-[:R {longitude: 3, latitude: 4}]->(:Q {name: 1})')
  assert.deepEqual((await db.query('MATCH (p:P)-[r]->() RETURN point(p).y AS a, point(r).longitude AS b')).rows, [{ a: 2, b: 3 }])
})

test('range counts inclusive endpoints before allocating near int64 limits', async (t) => {
  const db = await open(t)
  for (const args of ['9223372036854775807,9223372036654775805,-2', '-9223372036854775807,-9223372036654775805,2']) {
    await fails(db.query(`RETURN range(${args}) AS xs`), 'Neo.TransientError.General.OutOfMemoryError', /100000002 entries/)
  }
  assert.deepEqual((await db.query('RETURN range(5, 0, -2) AS xs, range(1, 0, 3) AS ys')).rows, [{ xs: [5, 3, 1], ys: [] }])
})

test('collection membership preserves grouped values and empty probes', async (t) => {
  const db = await open(t)
  const xs = '[null, {a: [1]}, 3, 0.0/0.0] + range(10, 30)'
  for (const [probes, all, any] of [
    ['[]', true, false], ['[null, {a: [1.0]}, 3, 3]', true, true],
    ['[4, 3, 4, 5]', false, true], ['[4, 5, 6, 7]', false, false], ['[0.0/0.0, 2, 4, 5]', false, false],
  ] as const) {
    const q = `RETURN coll.hasAllOf(${xs}, ${probes}) AS a, coll.hasAnyOf(${xs}, ${probes}) AS b, coll.hasNoneOf(${xs}, ${probes}) AS c`
    assert.deepEqual((await db.query(q)).rows, [{ a: all, b: any, c: !any }])
  }
})
