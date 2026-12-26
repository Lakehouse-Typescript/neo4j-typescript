import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FUNCTIONS } from '../src/cypher/functions.ts'
import { fails, open } from './helpers.ts'

test('count(DISTINCT endpoint) counts nodes even on a plain relationship scan', async (t) => {
  const db = await open(t)
  await db.query('CREATE (a)-[:R]->(b), (a)-[:R]->(b), (a)-[:R]->(c), (c)-[:S]->(c)')
  const counts = 'RETURN count(*) AS rows, count(a) AS allA, count(DISTINCT a) AS a, count(DISTINCT b) AS b, count(DISTINCT r) AS rels'
  for (const [pattern, rows, a, b, rels] of [
    ['(a)-[r:R]->(b)', 3, 1, 2, 3],
    ['(a)<-[r:R]-(b)', 3, 2, 1, 3],
    ['(a)-[r]->(b)', 4, 2, 2, 4],
    ['(a)-[r:R|S]->(b)', 4, 2, 2, 4],
    ['(a)-[r]-(b)', 7, 3, 3, 4],
    ['(a)-[r:Missing]->(b)', 0, 0, 0, 0],
  ] as const) {
    assert.deepEqual((await db.query(`MATCH ${pattern} ${counts}`)).rows, [{ rows, allA: rows, a, b, rels }], pattern)
  }
  const q = 'MATCH (a)-[:R]->() RETURN count(DISTINCT a) AS n'
  assert.deepEqual((await db.query(q)).rows, [{ n: 1 }])
  const tx = await db.begin()
  await tx.query('CREATE ()-[:R]->()')
  assert.deepEqual((await tx.query(q)).rows, [{ n: 2 }])
  await tx.rollback()
  assert.deepEqual((await db.query(q)).rows, [{ n: 1 }])
})

test('counts of unique scan variables still use graph totals', async (t) => {
  const db = await open(t)
  await db.query('CREATE (a:A)-[:R]->(b:A), (a)-[:R]->(b)')
  for (const q of [
    'MATCH (a:A) RETURN count(DISTINCT a) AS n, count(*) AS total',
    'MATCH (a)-[r:R]->() RETURN count(DISTINCT r) AS n, count(a) AS total',
  ]) {
    const { rows, summary } = await db.query('PROFILE ' + q)
    assert.deepEqual(rows, [{ n: 2, total: 2 }])
    const scan = summary.plan!.children[0]!.children[0]!
    assert.equal(scan.rows, 0, scan.operator)
  }
})

test('DISTINCT aggregates evaluate each input once and keep the first value per group', async (t) => {
  const db = await open(t)
  const values = ['a', 'b', 'a', 'b', 'c', 'b']
  let calls = 0
  t.mock.method(FUNCTIONS.get('randomuuid')!, 'fn', () => values[calls++])
  const { rows } = await db.query('UNWIND [1,1,1,2,2,2] AS g RETURN g, collect(DISTINCT randomUUID()) AS xs ORDER BY g')
  assert.equal(calls, values.length)
  assert.deepEqual(rows, [{ g: 1, xs: ['a', 'b'] }, { g: 2, xs: ['b', 'c'] }])
})

test('DISTINCT uses Cypher equality and passes nulls and percentile arguments through', async (t) => {
  const db = await open(t)
  const { rows } = await db.query(`UNWIND [null, 1, 1.0, 2, 2, 9, null] AS x
    RETURN count(DISTINCT x) AS n, sum(DISTINCT x) AS total, avg(DISTINCT x) AS mean,
           collect(DISTINCT x) AS xs, percentileCont(DISTINCT x, $p) AS p, percentileDisc(DISTINCT x, $p) AS d`, { p: 0.75 })
  assert.deepEqual(rows, [{ n: 3, total: 12, mean: 4, xs: [1, 2, 9], p: 5.5, d: 9 }])
  await fails(db.query('UNWIND [null] AS x RETURN percentileCont(DISTINCT x, 2)'), 'Neo.ClientError.Statement.ArgumentError')
})

test('sum and avg reject mixed numbers and durations regardless of order or total', async (t) => {
  const db = await open(t)
  for (const name of ['sum', 'avg']) {
    for (const values of ["0, duration('P2D')", "duration('P2D'), null, 0", "1, -1, duration('P2D')", "duration('P2D'), 0.5", "10, duration('P2D')"]) {
      await fails(db.query(`UNWIND [${values}] AS x RETURN ${name}(x)`), 'Neo.ClientError.Statement.TypeError')
    }
  }
  const { rows } = await db.query(`UNWIND [duration('P2D'), null, duration('P4D')] AS x
    RETURN toString(sum(x)) AS total, toString(avg(x)) AS mean`)
  assert.deepEqual(rows, [{ total: 'P6D', mean: 'P3D' }])
})

test('avg keeps small terms and stays finite when the intermediate sum or difference overflows', async (t) => {
  const db = await open(t)
  for (const [values, expected] of [
    ['1e16, 1, -1e16', 1 / 3],
    ['1.7e308, -1.7e308', 0],
    ['1.7e308, 1.7e308, 1.7e308', 1.7e308],
    ['1.7e308, 1.7e308, -1.7e308, -1.7e308, 5', 1],
    ['9223372036854775807, -9223372036854775808', -0.5],
  ] as const) {
    const { rows } = await db.query(`UNWIND [${values}] AS x RETURN avg(x) AS mean`)
    assert.deepEqual(rows, [{ mean: expected }], values)
  }
})

test('sum combines integer and float subtotals before rounding and still checks integer overflow', async (t) => {
  const db = await open(t)
  for (const values of ['1e16, 1.0, -10000000000000000', '9007199254740993, -9007199254740992.0']) {
    const { rows } = await db.query(`UNWIND [${values}] AS x RETURN sum(x) AS total`)
    assert.deepEqual(rows, [{ total: 1 }], values)
  }
  await fails(db.query('UNWIND [9223372036854775807, 1] AS x RETURN sum(x)'), 'Neo.ClientError.Statement.ArithmeticError')
})

test('deviation keeps the distance between adjacent 64-bit integers and handles extreme scales', async (t) => {
  const db = await open(t)
  for (const [values, expected] of [
    ['9007199254740992, 9007199254740993', 0.5],
    ['9223372036854775807, null, 9223372036854775806', 0.5],
    ['9007199254740992.0, 9007199254740993', 0.5],
    ['1e308, -1e308', 1e308],
    ['-1e-200, 1e-200', 1e-200],
  ] as const) {
    const { rows: [r] } = await db.query<{ pop: number; sample: number }>(
      `UNWIND [${values}] AS x RETURN stDevP(x) AS pop, stDev(x) AS sample`)
    assert.ok(Math.abs(r!.pop / expected - 1) < 1e-14, values)
    assert.ok(Math.abs(r!.sample / expected - Math.SQRT2) < 1e-14, values)
  }
})

test('deviation preserves non-finite inputs and ordinary integer series', async (t) => {
  const db = await open(t)
  const q = 'UNWIND $xs AS x RETURN stDevP(x) AS sd'
  for (const xs of [[0, NaN], [Infinity, 1]]) {
    assert.deepEqual((await db.query(q, { xs })).rows, [{ sd: NaN }])
  }
  const n = 10_000
  const { rows } = await db.query('UNWIND range(1, $n) AS x RETURN stDevP(x) AS sd', { n })
  assert.deepEqual(rows, [{ sd: Math.sqrt((n * n - 1) / 12) }])
})

test('a single aggregate produces one row per subquery even after an empty input', async (t) => {
  const db = await open(t)
  const q = `UNWIND [0, 5000, 1, 0] AS n
    CALL (n) { UNWIND range(1, n) AS x RETURN avg(x) AS mean }
    RETURN n, mean`
  assert.deepEqual((await db.query(q)).rows, [
    { n: 0, mean: null }, { n: 5000, mean: 2500.5 }, { n: 1, mean: 1 }, { n: 0, mean: null },
  ])
  const large = 'UNWIND [9007199254740991, 1, -9007199254740991] AS x RETURN avg(x) AS mean'
  assert.deepEqual((await db.query(large)).rows, [{ mean: 1 / 3 }])
})
