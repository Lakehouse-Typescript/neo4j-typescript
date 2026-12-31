import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type EmbeddedDatabase, type PlanDescription, vector } from '../src/index.ts'
import { fails, open } from './helpers.ts'

/** Same numbers on every run. */
function random(seed: number): () => number {
  let s = seed
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 4294967296
  }
}
const operators = (p: PlanDescription): string[] => [p.operator, ...p.children.flatMap(operators)]

test('an index never changes a result', async (t) => {
  const plain = await open(t), indexed = await open(t)
  for (const q of [
    'CREATE INDEX FOR (n:N) ON (n.a)', 'CREATE INDEX FOR (n:N) ON (n.a, n.b)', 'CREATE INDEX FOR (n:N) ON (n.s)', 'CREATE TEXT INDEX FOR (n:N) ON (n.s)', 'CREATE POINT INDEX FOR (n:N) ON (n.p)', 'CREATE INDEX FOR (n:N) ON (n.d)',
    'CREATE INDEX FOR ()-[r:R]-() ON (r.a)', 'CREATE CONSTRAINT FOR (n:N) REQUIRE n.id IS UNIQUE',
  ]) await indexed.query(q)
  const next = random(7)
  const int = (n: number): number => Math.floor(next() * n)
  const pick = <T>(list: T[]): T => list[int(list.length)]!
  const values = [1, 2, 3, 2.5, 'x', 'xy', 'ab', '', true, false, null, [1, 2], ['a'], Number.NaN, 9007199254740993n]
  const words = ['alpha', 'alphabet', 'beta', 'betamax', 'gamma', 'aLpha', 'zeta', '', 'ßtraße', '日本語', '日本']
  const both = async (q: string, params: object = {}): Promise<void> => {
    const [a, b] = await Promise.all([plain, indexed].map((db) => db.query(q, params).then((r) => JSON.stringify(r.rows.map((x) => JSON.stringify(x, (_, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v))).sort()), (e: Error) => e.message)))
    assert.equal(b, a, `${q} ${JSON.stringify(params, (_, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v))}`)
  }
  const rows = Array.from({ length: 400 }, (_, id) => ({ id, a: pick(values), b: pick(values), s: pick([...words, null]), x: int(10), y: int(10), d: int(400) }))
  await both('UNWIND $rows AS r CREATE (n:N {id: r.id, a: r.a, b: r.b, s: r.s, p: point({x: r.x, y: r.y}), d: date("2026-01-01") + duration({days: r.d})})', { rows })
  await both('UNWIND range(0, 799) AS i MATCH (a:N {id: i % 400}), (b:N {id: (i * 7) % 400}) CREATE (a)-[:R {a: i % 9, i: i}]->(b)')
  const queries: (() => [string, object])[] = [
    () => ['MATCH (n:N) WHERE n.a = $v RETURN n.id', { v: pick(values) }],
    () => ['MATCH (n:N {a: $v, b: $w}) RETURN n.id', { v: pick(values), w: pick(values) }],
    () => ['MATCH (n:N) WHERE n.a IN $v RETURN n.id', { v: [pick(values), pick(values), pick(values)] }],
    () => [`MATCH (n:N) WHERE n.a ${pick(['<', '<=', '>', '>='])} $v RETURN n.id`, { v: pick(values) }],
    () => ['MATCH (n:N) WHERE $v <= n.a < $w RETURN n.id', { v: pick(values), w: pick(values) }],
    () => ['MATCH (n:N) WHERE n.a = $v AND n.b > $w RETURN n.id', { v: pick(values), w: pick(values) }],
    () => ['MATCH (n:N) WHERE n.a IS NOT NULL AND n.b = 1 RETURN n.id', {}],
    () => ['MATCH (n:N) WHERE n.a IS NULL RETURN n.id', {}],
    () => [`MATCH (n:N) WHERE n.s ${pick(['STARTS WITH', 'ENDS WITH', 'CONTAINS', '=', '<', '>='])} $v RETURN n.id`, { v: pick([...words, 'a', 'al', 'ta', 'et', '本', 'raß']) }],
    () => ['MATCH (n:N) WHERE point.distance(n.p, point({x: $x, y: $y})) < $d RETURN n.id', { x: int(10), y: int(10), d: next() * 5 }],
    () => ['MATCH (n:N) WHERE point.withinBBox(n.p, point({x: $x, y: $y}), point({x: $x + 3, y: $y + 2})) RETURN n.id', { x: int(8), y: int(8) }],
    () => ['MATCH (n:N) WHERE n.d >= date("2026-03-01") + duration({days: $k}) AND n.d < date("2026-04-01") RETURN n.id', { k: int(30) }],
    () => ['MATCH (a)-[r:R {a: $v}]->(b) RETURN r.i', { v: int(10) }],
    () => ['MATCH (a:N {id: $i})-[r:R]-(b:N) WHERE b.a = $v OR b.s = "beta" RETURN r.i', { i: int(400), v: pick(values) }],
    () => ['MATCH (a:N), (b:N) WHERE a.id < 20 AND b.a = a.a RETURN a.id, b.id', {}],
    () => ['MATCH (n:N) WHERE n.id = $i OR n.a = $v RETURN n.id', { i: int(400), v: pick(values) }],
  ]
  const changes: (() => [string, object])[] = [
    () => ['MATCH (n:N {id: $i}) SET n.a = $v', { i: int(400), v: pick(values) }],
    () => ['MATCH (n:N {id: $i}) SET n.s = $v, n.b = 5', { i: int(400), v: pick(words) }],
    () => ['MATCH (n:N {id: $i}) SET n.p = point({x: $x, y: 3})', { i: int(400), x: int(10) }],
    () => ['MATCH (n:N {id: $i}) REMOVE n:N', { i: int(400) }],
    () => ['MATCH (n {id: $i}) SET n:N', { i: int(400) }],
    () => ['MATCH ()-[r:R {i: $i}]->() SET r.a = $v', { i: int(800), v: int(10) }],
    () => ['MATCH (n:N {id: $i}) DETACH DELETE n', { i: 100 + int(300) }],
  ]
  for (let round = 0; round < 160; round++) {
    for (let i = 0; i < 4; i++) await both(...pick(queries)())
    await both(...pick(changes)())
  }
  // The same inside a transaction, where its own changes and the committed data are read together.
  const txs = await Promise.all([plain.begin(), indexed.begin()])
  for (let round = 0; round < 60; round++) {
    const [change, cp] = pick(changes)()
    await Promise.all(txs.map((x) => x.query(change, cp)))
    const [q, p] = pick(queries)()
    const [a, b] = await Promise.all(txs.map(async (x) => JSON.stringify((await x.query(q, p)).rows.map((r) => JSON.stringify(r)).sort())))
    assert.equal(b, a, q)
  }
  await Promise.all(txs.map((x) => x.rollback()))
  await both('MATCH (n) RETURN n.id, n.a')
})

for (const kind of ['TEXT', 'POINT']) {
  test(`${kind} indexes keep matches for other property types in the same query`, async (t) => {
    const db = await open(t)
    await db.query(`CREATE ${kind} INDEX byNode FOR (n:N) ON (n.k)`)
    await db.query(`CREATE ${kind} INDEX byRel FOR ()-[r:R]-() ON (r.k)`)
    await db.query(`WITH [1,2,3,4,5,6,7,8,9,10,'7',point({x:1,y:2})] AS keys
      UNWIND range(0, size(keys) - 1) AS i
      CREATE (:N {k:keys[i], i:i})-[:R {k:keys[i], i:i}]->(:B)`)
    await db.query('CREATE (:Other {k:7})-[:Other {k:7}]->(:B)')

    for (const pattern of ['(n:N)', '()-[n:R]->()']) {
      const { rows } = await db.query(`UNWIND [7, '7', null, 99, point({x:1,y:2})] AS key
        MATCH ${pattern} WHERE n.k = key RETURN n.i AS i ORDER BY i`)
      assert.deepEqual(rows, [{ i: 6 }, { i: 10 }, { i: 11 }], pattern)
    }
    const { rows } = await db.query("SHOW INDEXES YIELD name, readCount WHERE name IN ['byNode','byRel'] RETURN name, readCount ORDER BY name")
    assert.deepEqual(rows, [{ name: 'byNode', readCount: 1 }, { name: 'byRel', readCount: 1 }])
  })

  test(`MERGE sees existing and newly created numeric keys with a ${kind} index`, async (t) => {
    const db = await open(t)
    await db.query(`CREATE ${kind} INDEX FOR (n:N) ON (n.k)`)
    await db.query(`CREATE ${kind} INDEX FOR ()-[r:R]-() ON (r.k)`)
    await db.query('UNWIND range(1, 20) AS i CREATE (:N {k:i})-[:R {k:i}]->(:B)')
    for (const [pattern, nodes, rels] of [['(n:N {k:key})', 1, 0], ['()-[n:R {k:key}]->()', 2, 1]] as const) {
      const { rows, summary } = await db.query(`UNWIND [7, 42, 42] AS key MERGE ${pattern}
        RETURN key, count(DISTINCT n) AS records ORDER BY key`)
      assert.deepEqual(rows, [{ key: 7, records: 1 }, { key: 42, records: 1 }], pattern)
      assert.equal(summary.counters.nodesCreated, nodes)
      assert.equal(summary.counters.relationshipsCreated, rels)
    }
  })
}

test('equality uses other compatible indexes on the same property before scanning', async (t) => {
  const db = await open(t)
  await db.query('CREATE TEXT INDEX strings FOR (n:N) ON (n.k)')
  await db.query('CREATE POINT INDEX points FOR (n:N) ON (n.k)')
  await db.query('CREATE INDEX pair FOR (n:N) ON (n.k, n.b)')
  await db.query('CREATE INDEX general FOR (n:N) ON (n.k)')
  await db.query(`UNWIND range(1, 20) AS i CREATE (:N {k:7}), (:N {k:'7'}), (:N {k:point({x:1,y:2})})`)
  const { rows } = await db.query(`UNWIND [7, '7', point({x:1,y:2}), null] AS key
    MATCH (n:N {k:key}) RETURN count(n) AS total`)
  assert.deepEqual(rows, [{ total: 60 }])
  const reads = await db.query('SHOW INDEXES YIELD name, readCount WHERE readCount > 0 RETURN name ORDER BY name')
  assert.deepEqual(reads.rows, [{ name: 'general' }, { name: 'points' }, { name: 'strings' }])
})

test('indexes are used where they help', async (t) => {
  const db = await open(t)
  await db.query('CREATE INDEX FOR (n:N) ON (n.i)')
  await db.query('CREATE TEXT INDEX FOR (n:N) ON (n.s)')
  await db.query('CREATE INDEX FOR ()-[r:R]-() ON (r.i)')
  await db.query('UNWIND range(1, 2000) AS i CREATE (:N {i: i, s: "text " + i})-[:R {i: i}]->(:M)')
  const plan = async (db: EmbeddedDatabase, q: string): Promise<string[]> => operators((await db.query(`EXPLAIN ${q}`)).summary.plan!)
  assert.ok((await plan(db, 'MATCH (n:N {i: 5}) RETURN n')).includes('NodeIndexSeek'))
  assert.ok((await plan(db, 'MATCH (n:N) WHERE n.i > 1990 RETURN n')).includes('NodeIndexSeekByRange'))
  assert.ok((await plan(db, "MATCH (n:N) WHERE n.s CONTAINS '199' RETURN n")).some((o) => o.startsWith('NodeIndex')))
  assert.ok((await plan(db, 'MATCH ()-[r:R {i: 5}]->() RETURN r')).some((o) => o.includes('RelationshipIndexSeek')))
  const { summary } = await db.query('PROFILE MATCH (n:N {i: 5}) RETURN n.s')
  assert.equal(summary.plan!.rows, 1)
})

test('an index made while the data changes ends up complete', async (t) => {
  const db = await open(t)
  await db.query('UNWIND range(1, 60000) AS i CREATE (:N {i: i})')
  await db.query('CREATE INDEX late FOR (n:N) ON (n.v)')
  for (let i = 1; i <= 40; i++) await db.query('MATCH (n:N) WHERE n.i = $i SET n.v = $i CREATE (:N {v: $i})', { i: i * 1400 })
  await db.query('CALL db.awaitIndexes()')
  assert.equal((await db.query("SHOW INDEXES YIELD name, state WHERE name = 'late' RETURN state")).rows[0]!['state'], 'ONLINE')
  assert.deepEqual((await db.query('MATCH (n:N) WHERE n.v > 0 RETURN count(n) AS n')).rows, [{ n: 80 }])
})

test('full-text search', async (t) => {
  const db = await open(t)
  await db.query("CREATE FULLTEXT INDEX ft FOR (n:Doc|Note) ON EACH [n.title, n.body] OPTIONS {indexConfig: {`fulltext.analyzer`: 'english'}}")
  await db.query(`CREATE (:Doc {id: 1, title: 'Graph databases', body: 'Running queries on connected data'}), (:Note {id: 2, title: 'Shopping', body: 'graph paper and pencils'}), (:Doc {id: 3, title: 'Cooking', body: 'Pasta without a graph? The quick brown fox'}), (:Other {id: 4, title: 'graph'})`)
  const search = async (q: string, options = {}): Promise<number[]> => (await db.query<{ id: number }>("CALL db.index.fulltext.queryNodes('ft', $q, $options) YIELD node, score RETURN node.id AS id, score", { q, options })).rows.map((r) => r.id)
  assert.deepEqual((await search('graph')).sort(), [1, 2, 3])
  assert.equal((await search('graph'))[0], 1, 'a short field with the word comes first')
  assert.deepEqual(await search('query'), [1], 'words are stemmed')
  assert.deepEqual(await search('"quick brown"'), [3])
  assert.deepEqual(await search('"brown quick"'), [])
  assert.deepEqual((await search('graph AND NOT pasta')).sort(), [1, 2])
  assert.deepEqual(await search('title:cook*'), [3])
  assert.deepEqual(await search('penzils~'), [2])
  assert.equal((await search('graph', { limit: 2 })).length, 2)
  const tx = await db.begin()
  await tx.query('MATCH (n:Note) SET n.body = "ruler" CREATE (:Doc {id: 5, body: "graph theory"})')
  assert.deepEqual((await tx.query<{ id: number }>("CALL db.index.fulltext.queryNodes('ft', 'graph') YIELD node RETURN node.id AS id ORDER BY id")).rows.map((r) => r.id), [1, 3, 5])
  await tx.rollback()
  await fails(search('"open'), 'Neo.ClientError.Procedure.ProcedureCallFailed')
})

test('vector search finds the nearest, also in a large index', async (t) => {
  const db = await open(t)
  await db.query("CREATE VECTOR INDEX v FOR (n:P) ON (n.e) OPTIONS {indexConfig: {`vector.dimensions`: 16, `vector.similarity_function`: 'euclidean'}}")
  const next = random(3)
  const points = Array.from({ length: 5000 }, (_, id) => ({ id, e: Array.from({ length: 16 }, () => next()) }))
  await db.query('UNWIND $points AS p CREATE (:P {id: p.id, e: p.e})', { points })
  const nearest = (q: number[], k: number): number[] => points.map((p) => ({ id: p.id, d: p.e.reduce((s, x, i) => s + (x - q[i]!) ** 2, 0) })).sort((a, b) => a.d - b.d).slice(0, k).map((x) => x.id)
  const recall = async (): Promise<number> => {
    let hit = 0
    for (let i = 0; i < 20; i++) {
      const q = Array.from({ length: 16 }, () => next())
      const { rows } = await db.query<{ id: number; score: number }>("CALL db.index.vector.queryNodes('v', 10, $q) YIELD node, score RETURN node.id AS id, score", { q: i % 2 ? q : vector(q, 'FLOAT64') })
      assert.equal(rows.length, 10)
      for (let j = 1; j < rows.length; j++) assert.ok(rows[j]!.score <= rows[j - 1]!.score)
      const want = new Set(nearest(q, 10))
      hit += rows.filter((r) => want.has(r.id)).length
    }
    return hit / 200
  }
  assert.equal(await recall(), 1, 'vectors that are not linked yet are compared one by one')
  await db.query('CALL db.awaitIndexes()')
  const linked = await recall()
  assert.ok(linked > 0.9, `recall ${linked}`)
  await fails(db.query("CALL db.index.vector.queryNodes('v', 10, [1.0])"), 'Neo.ClientError.Procedure.ProcedureCallFailed', /1 dimensions/)
  await fails(db.query("CALL db.index.vector.queryNodes('nope', 10, [1.0])"), 'Neo.ClientError.Schema.IndexNotFound')
})
