import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fails, open } from './helpers.ts'

// Each expected answer below was read from Neo4j 2026.11.

const SYNTAX = 'Neo.ClientError.Statement.SyntaxError'

test('NEXT hands the rows of one query to the next', async (t) => {
  const db = await open(t)
  const all = async (q: string): Promise<unknown[]> => (await db.query(q)).rows.map((r) => (Object.keys(r).length === 1 ? Object.values(r)[0] : r))
  assert.deepEqual(await all('RETURN 1 AS a NEXT RETURN a'), [1])
  assert.deepEqual(await all('UNWIND [1, 2, 3] AS a RETURN a NEXT RETURN sum(a) AS s'), [6])
  assert.deepEqual(await all('UNWIND [3, 1, 2] AS a RETURN a ORDER BY a LIMIT 2 NEXT RETURN collect(a) AS l'), [[1, 2]])
  // Each part of a UNION sees all rows.
  assert.deepEqual(await all('UNWIND [1, 2, 3] AS a RETURN a NEXT RETURN sum(a) AS s UNION ALL RETURN 0 AS s'), [6, 0, 0, 0])
  assert.deepEqual(await all('UNWIND [1, 2, 3] AS a RETURN a NEXT RETURN a ORDER BY a DESC LIMIT 1 UNION ALL RETURN a ORDER BY a LIMIT 1'), [3, 1])
  assert.deepEqual(await all('UNWIND [1, 2, 3] AS a RETURN a NEXT { RETURN a UNION ALL RETURN 10 AS a } NEXT RETURN sum(a) AS s'), [36])
  assert.deepEqual(await all('UNWIND [1, 1, 2] AS a RETURN a NEXT RETURN a UNION RETURN 2 AS a'), [1, 2])
  // A query without columns leaves one row.
  assert.deepEqual(await all('UNWIND [1, 2] AS x CREATE (:N {x: x}) NEXT MATCH (n:N) RETURN count(*) AS c'), [2])
  assert.deepEqual(await all('FINISH NEXT FINISH NEXT RETURN 1 AS a'), [1])
  assert.deepEqual(await all('MATCH (n:None) RETURN n NEXT RETURN count(*) AS c'), [0])
  const both = await db.query('UNWIND [1, 2, 3] AS a RETURN a NEXT CREATE (:NX {a: a}) UNION ALL CREATE (:NX {a: 10})')
  assert.deepEqual([both.rows, both.summary.counters.nodesCreated], [[], 6])
  // In subqueries, what was imported stays visible throughout.
  assert.deepEqual(await all('UNWIND [1, 2] AS x CALL (x) { RETURN 5 AS z NEXT RETURN 6 AS w NEXT RETURN w + x AS y } RETURN y'), [7, 8])
  assert.deepEqual(await all('UNWIND [1, 2] AS x RETURN COLLECT { UNWIND [1, 2] AS y RETURN y NEXT RETURN sum(y) AS z UNION ALL RETURN x AS z } AS e'), [[3, 1, 1], [3, 2, 2]])
  await fails(db.query('UNWIND [1, 2] AS x CALL (x) { RETURN 5 AS z NEXT RETURN 6 AS w NEXT RETURN z AS y } RETURN y'), SYNTAX, /Variable `z` not defined/)
  await fails(db.query('UNWIND [1, 2] AS x CALL (x) { RETURN x NEXT RETURN x AS y } RETURN y'), SYNTAX, /`x` is shadowing/)
  await fails(db.query('UNWIND [1, 2] AS x CALL (x) { RETURN 5 AS z NEXT RETURN x, z } RETURN z'), SYNTAX, /Variable `x` already declared in outer scope/)
  await fails(db.query('CALL { RETURN 1 AS a NEXT RETURN a } RETURN a'), SYNTAX, /Not possible to enclose NEXT in 'CALL \{ \.\.\. \}'/)
  await fails(db.query('RETURN 1 + 1 NEXT RETURN 1 AS a'), SYNTAX, /Expression in RETURN followed by NEXT must be aliased/)
  await fails(db.query('MATCH (n) NEXT RETURN 1 AS a'), SYNTAX, /Query cannot conclude with MATCH/)
})

test('WHEN runs the first query whose condition holds', async (t) => {
  const db = await open(t)
  const all = async (q: string): Promise<unknown[]> => (await db.query(q)).rows.map((r) => Object.values(r)[0])
  assert.deepEqual(await all('WHEN false THEN RETURN 1 AS a WHEN true THEN RETURN 2 AS a ELSE RETURN 3 AS a'), [2])
  assert.deepEqual(await all('WHEN null THEN RETURN 1 AS a ELSE RETURN 3 AS a'), [3])
  assert.deepEqual(await all('WHEN false THEN RETURN 1 AS a'), [])
  assert.deepEqual(await all('UNWIND [1, 2, 3] AS x CALL (x) { WHEN x = 1 THEN RETURN "one" AS w WHEN x = 2 THEN { RETURN "two" AS w UNION ALL RETURN "zwei" AS w } } RETURN w'), ['one', 'two', 'zwei'])
  // The condition is looked at row by row, so the aggregate is as well.
  assert.deepEqual(await all('UNWIND [1, 2, 3] AS a RETURN a NEXT WHEN true THEN RETURN sum(a) AS s'), [1, 2, 3])
  assert.deepEqual(await all('UNWIND [1, 2] AS x CALL (*) { WHEN x = 1 THEN RETURN 5 AS z ELSE RETURN 6 AS z NEXT RETURN z + x AS y } RETURN y'), [6, 8])
  assert.deepEqual(await all('UNWIND [1, 2] AS x RETURN EXISTS { WHEN x = 1 THEN RETURN 1 AS a } AS e'), [true, false])
  const { rows, summary } = await db.query('UNWIND [1, 2] AS x CALL (x) { WHEN x = 1 THEN CREATE (:A) } RETURN x')
  assert.deepEqual([rows.length, summary.counters.nodesCreated], [2, 1])
  await fails(db.query('WHEN true THEN RETURN 1 AS a ELSE RETURN 2 AS b'), SYNTAX, /must have the same return column names/)
  await fails(db.query('WHEN true THEN RETURN 1 AS a ELSE CREATE (:A)'), SYNTAX, /either return rows or update the graph/)
  await fails(db.query('WHEN true THEN RETURN 1 + 1'), SYNTAX, /must be aliased/)
  await fails(db.query('WHEN 1 THEN RETURN 1 AS a'), SYNTAX, /expected Boolean/)
  await fails(db.query('WHEN true THEN RETURN 1 AS a UNION ALL RETURN 2 AS a'), SYNTAX, /Invalid input 'UNION'/)
})

test('GROUP BY names the groups', async (t) => {
  const db = await open(t)
  const all = async (q: string): Promise<unknown[]> => (await db.query(q)).rows.map((r) => Object.values(r))
  assert.deepEqual(await all('UNWIND [1, 2, 3] AS x RETURN x % 2 AS k, collect(x) AS l GROUP BY k ORDER BY k'), [[0, [2]], [1, [1, 3]]])
  assert.deepEqual(await all('UNWIND [1, 2, 3] AS x RETURN sum(x) AS s GROUP BY x % 2 ORDER BY x % 2 DESC'), [[4], [2]])
  assert.deepEqual(await all('UNWIND [1, 2, 3] AS x RETURN sum(x) + x AS s GROUP BY x ORDER BY sum(x) DESC'), [[6], [4], [2]])
  assert.deepEqual(await all('UNWIND [1, 1, 2] AS x RETURN x GROUP BY x ORDER BY x'), [[1], [2]])
  assert.deepEqual(await all('UNWIND [1, 2, 3] AS x RETURN 1 AS one GROUP BY x'), [[1], [1], [1]])
  assert.deepEqual(await all('UNWIND [] AS x RETURN count(x) AS c GROUP BY ()'), [[0]])
  assert.deepEqual(await all('UNWIND [{a: 1, b: 2}, {a: 1, b: 3}] AS m RETURN m.a AS a, sum(m.b) AS b GROUP BY m'), [[1, 2], [1, 3]])
  assert.deepEqual(await all('UNWIND [1, 2, 3] AS x WITH x % 2 AS k, count(*) AS c GROUP BY k WHERE c > 1 RETURN k'), [[1]])
  assert.deepEqual(await all('UNWIND [1, 2, 3] AS x RETURN [x IN [1] | x] AS l, count(*) AS c GROUP BY x'), [[[1], 1], [[1], 1], [[1], 1]])
  await fails(db.query('UNWIND [{a: 1, b: 2}] AS m RETURN m.a AS a, m.b AS b GROUP BY m.a'), SYNTAX, /implicit grouping expressions/)
  await fails(db.query('UNWIND [1, 2] AS x RETURN x GROUP BY count(x)'), SYNTAX, /aggregating function/)
})

test('SEARCH finds the best hits of an index', async (t) => {
  const db = await open(t)
  await db.query("CREATE VECTOR INDEX near FOR (d:Doc) ON (d.e) WITH [d.k] OPTIONS {indexConfig: {`vector.dimensions`: 2, `vector.similarity_function`: 'cosine'}}")
  await db.query('CREATE FULLTEXT INDEX words FOR (d:Doc) ON EACH [d.t]')
  await db.query("CREATE (:Doc:Old {e: [1.0, 0.0], k: 1, t: 'hello world'}), (:Doc {e: [0.9, 0.1], k: 2, t: 'hello'}), (:Doc {e: [0.0, 1.0], k: 3, t: 'world peace'})")
  const all = async (q: string, params = {}): Promise<unknown[]> => (await db.query(q, params)).rows.map((r) => Object.values(r)[0])
  assert.deepEqual(await all('MATCH (d:Doc) SEARCH d IN (VECTOR INDEX near FOR $q LIMIT 2) SCORE AS s RETURN d.k AS k ORDER BY s DESC', { q: [1.5, 0] }), [1, 2])
  // The pattern is checked after the search, the filter of the index during it.
  assert.deepEqual(await all('MATCH (d:Old) SEARCH d IN (VECTOR INDEX near FOR [0, 1] LIMIT 1) RETURN d.k AS k'), [])
  assert.deepEqual(await all('MATCH (d) SEARCH d IN (VECTOR INDEX near FOR [0, 1] WHERE d.k < 3 LIMIT 1) RETURN d.k AS k'), [2])
  assert.deepEqual(await all('MATCH (d) SEARCH d IN (VECTOR INDEX near FOR [0, 1] LIMIT 2) WHERE d.k < 3 RETURN d.k AS k'), [2])
  assert.deepEqual(await all("MATCH (d:Doc) SEARCH d IN (FULLTEXT INDEX words FOR 'hello' LIMIT 5) SCORE AS s RETURN d.k AS k ORDER BY s DESC"), [2, 1])
  assert.deepEqual(await all("MATCH (d:Doc) SEARCH d IN (FULLTEXT INDEX words FOR 'world' SKIP 1 LIMIT 5) RETURN count(*) AS c"), [1])
  assert.deepEqual(await all('MATCH (d) SEARCH d IN (VECTOR INDEX near FOR null LIMIT 2) RETURN d.k AS k'), [])
  assert.deepEqual(await all('OPTIONAL MATCH (d:Old) SEARCH d IN (VECTOR INDEX near FOR [0, 1] LIMIT 1) RETURN d.k AS k'), [null])
  // What this transaction wrote is found as well.
  await db.transaction(async (tx) => {
    await tx.query('CREATE (:Doc {e: [0.0, 2.0], k: 4})')
    const { rows } = await tx.query('MATCH (d) SEARCH d IN (VECTOR INDEX near FOR [0, 1] WHERE d.k > 3 LIMIT 3) RETURN d.k AS k')
    assert.deepEqual(rows, [{ k: 4 }])
  })
  const shown = await db.query("SHOW INDEXES YIELD name, properties, createStatement WHERE name = 'near'")
  assert.deepEqual(shown.rows[0]!['properties'], ['e', 'k'])
  assert.match(String(shown.rows[0]!['createStatement']), /ON \(n\.`e`\) WITH \[n\.`k`\] OPTIONS/)
  await fails(db.query('MATCH (d) SEARCH d IN (VECTOR INDEX nope FOR [0, 1] LIMIT 2) RETURN d'), 'Neo.ClientError.Schema.IndexNotFound', /'nope' does not exist/)
  await fails(db.query('MATCH (d) SEARCH d IN (VECTOR INDEX near FOR [0] LIMIT 2) RETURN d'), 'Neo.ClientError.Statement.TypeError', /dimensionality of 2/)
  await fails(db.query('MATCH (d) SEARCH d IN (VECTOR INDEX near FOR [0, 1] WHERE d.t = 1 LIMIT 2) RETURN d'), 'Neo.ClientError.Statement.PropertyNotFound', /`t` is not an additional property/)
  await fails(db.query('MATCH (d) SEARCH d IN (VECTOR INDEX near FOR [0, 1] WHERE d.k = 1 OR d.k = 2 LIMIT 2) RETURN d'), SYNTAX, /property predicates joined by AND/)
  await fails(db.query('MATCH (d)-->(e) SEARCH d IN (VECTOR INDEX near FOR [0, 1] LIMIT 2) RETURN d'), SYNTAX, /only have one bound variable/)
  await fails(db.query("MATCH (d) SEARCH d IN (FULLTEXT INDEX near FOR 'a' LIMIT 2) RETURN d"), 'Neo.ClientError.Statement.ArgumentError', /to be a fulltext index but was a vector index/)
})

test('names from around a subquery cannot be used again inside', async (t) => {
  const db = await open(t)
  for (const q of ['WITH 1 AS x RETURN x AS y', 'UNWIND [1] AS x RETURN x AS y', 'LET x = 3 RETURN x AS y', 'RETURN 1 AS x']) {
    await fails(db.query(`UNWIND [1, 2] AS x RETURN COLLECT { ${q} } AS e`), SYNTAX, /`x` is shadowing/)
  }
  assert.deepEqual((await db.query('UNWIND [1, 2] AS x RETURN COLLECT { WITH x, 1 AS z RETURN x + z AS y } AS e')).rows, [{ e: [2] }, { e: [3] }])
  assert.deepEqual((await db.query('UNWIND [1, 2] AS x CALL () { WITH 1 AS x RETURN x AS y } RETURN y')).rows, [{ y: 1 }, { y: 1 }])
})

test('only nodes match a node pattern', async (t) => {
  const db = await open(t)
  await fails(db.query('UNWIND [1, 2] AS x MATCH (x) RETURN x'), SYNTAX, /conflicting type Integer \(expected Node\)/)
  await fails(db.query('UNWIND $l AS x MATCH (x) RETURN x', { l: [1] }), 'Neo.ClientError.Statement.TypeError', /Expected a Node, got: Long\(1\)/)
  assert.deepEqual((await db.query('UNWIND $l AS x MATCH (x) RETURN x', { l: [null] })).rows, [])
})
