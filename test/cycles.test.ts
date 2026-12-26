import assert from 'node:assert/strict'
import { test } from 'node:test'
import { open } from './helpers.ts'

/** Closing a cycle looks for relationships between two nodes that are both known. The same is counted here by hand. */
test('cycles: parallel relationships, loops, every direction and type', async (t) => {
  const db = await open(t)
  let seed = 11
  const random = (n: number): number => (seed = (seed * 48271) % 2147483647) % n
  const N = 14
  const rels = Array.from({ length: 150 }, (_, id) => ({ id, a: random(3) === 0 ? 0 : random(N), b: random(4) === 0 ? 1 : random(N), type: random(3) === 0 ? 'S' : 'R' }))
  await db.query('UNWIND range(0, $n - 1) AS i CREATE (:N {i: i})', { n: N })
  for (const type of ['R', 'S']) await db.query(`UNWIND $rels AS x MATCH (a:N {i: x.a}), (b:N {i: x.b}) CREATE (a)-[:${type} {id: x.id}]->(b)`, { rels: rels.filter((r) => r.type === type) })

  /** All relationships that lead from `a` to `b`. A loop counts once in either direction. */
  const between = (a: number, b: number, dir: '>' | '<' | '-', type: string): number[] =>
    rels.filter((r) => (type === '' || r.type === type) && ((dir !== '<' && r.a === a && r.b === b) || (dir !== '>' && r.b === a && r.a === b))).map((r) => r.id)
  const arrow = { '>': ['-', '->'], '<': ['<-', '-'], '-': ['-', '-'] } as const
  const step = (dir: '>' | '<' | '-', name: string, type: string): string => `${arrow[dir][0]}[${name}${type && `:${type}`}]${arrow[dir][1]}`

  for (const [d1, d2, d3, t1, t3] of [['>', '>', '>', 'R', 'R'], ['-', '-', '-', '', ''], ['>', '<', '-', 'R', ''], ['<', '-', '>', '', 'S'], ['-', '>', '<', 'S', 'R']] as const) {
    let count = 0, sum = 0
    for (let a = 0; a < N; a++) for (let b = 0; b < N; b++) for (const x of between(a, b, d1, t1)) for (let c = 0; c < N; c++) for (const y of between(b, c, d2, '')) {
      if (y === x) continue
      for (const z of between(c, a, d3, t3)) if (z !== x && z !== y) {
        count++
        sum += x + 3 * y + 7 * z
      }
    }
    const query = `MATCH (a:N)${step(d1, 'x', t1)}(b)${step(d2, 'y', '')}(c)${step(d3, 'z', t3)}(a) RETURN count(*) AS count, sum(x.id + 3 * y.id + 7 * z.id) AS sum`
    assert.deepEqual((await db.query(query)).rows, [{ count, sum }], query)
  }

  // Every pair, whether joined or not.
  const pairs = (await db.query('MATCH (a:N), (b:N) OPTIONAL MATCH (a)-[r]-(b) WITH a.i AS a, b.i AS b, r.id AS id ORDER BY id RETURN a, b, collect(id) AS ids ORDER BY a, b')).rows
  assert.deepEqual(pairs, Array.from({ length: N * N }, (_, k) => ({ a: Math.floor(k / N), b: k % N, ids: between(Math.floor(k / N), k % N, '-', '') })))
})

test('bound endpoints: colliding neighbor bits never create or hide a match', async (t) => {
  const db = await open(t)
  // 0 and 32 share a bit, as do 31 and 63 (the sign bit).
  await db.query('UNWIND range(0, 63) AS i CREATE (:N {i: i})')
  await db.query('UNWIND [[0,31], [0,63], [32,31]] AS p MATCH (a:N {i: p[0]}), (b:N {i: p[1]}) CREATE (a)-[:R]->(b)')
  const pairs = 'MATCH (a:N), (b:N) WHERE a.i IN [0,32] AND b.i IN [31,63] WITH a,b'
  const read = 'RETURN a.i AS x, b.i AS y ORDER BY x, y'
  const query = `${pairs} MATCH (a)-[:R]->(b) ${read}`
  const remaining = [{ x: 0, y: 63 }, { x: 32, y: 31 }]
  assert.deepEqual((await db.query(query)).rows, [{ x: 0, y: 31 }, ...remaining])
  await db.query('MATCH (:N {i: 0})-[r:R]->(:N {i: 31}) DELETE r')
  assert.deepEqual((await db.query(query)).rows, remaining)
  assert.deepEqual((await db.query(`${pairs} MATCH (b)<-[:R]-(a) ${read}`)).rows, remaining)
  assert.deepEqual((await db.query(`${pairs} MATCH (b)-[:R]-(a) ${read}`)).rows, remaining)

  const reverse = `${pairs} MATCH (b)-[:R]->(a) ${read}`
  const tx = await db.begin()
  await tx.query('MATCH (a:N {i: 0}), (b:N {i: 31}) CREATE (b)-[:R]->(a)')
  assert.deepEqual((await tx.query(reverse)).rows, [{ x: 0, y: 31 }])
  assert.deepEqual((await db.query(reverse)).rows, [])
  await tx.commit()
  assert.deepEqual((await db.query(reverse)).rows, [{ x: 0, y: 31 }])
})

test('bound endpoints: a miss preserves the order of parallel relationships of different types', async (t) => {
  const db = await open(t)
  // A holds R before S, while the second B holds S before R. The first probe makes A worth caching.
  await db.query(`CREATE (a:A), (first:B {i: 1}), (second:B {i: 2}),
    (a)-[:R]->(), (a)-[:S]->(second), (a)-[:R]->(second),
    ()-[:R]->(first), ()-[:R]->(first), ()-[:R]->(first)`)
  for (const types of ['', ':R|S']) {
    const q = `MATCH (a:A), (b:B) WITH a,b ORDER BY b.i MATCH (a)-[r${types}]->(b) RETURN type(r) AS t`
    assert.deepEqual((await db.query(q)).rows, [{ t: 'R' }, { t: 'S' }])
  }
})

test('expansion reuses a cursor when the number and direction of relationship lists change', async (t) => {
  const db = await open(t)
  await db.query(`CREATE (a:N {i: 1}), (:N {i: 2}), (c:N {i: 3}), (d:N {i: 4}),
    (a)-[:R]->(), (a)-[:S]->(), ()-[:R]->(a), (a)-[:T]->(a), ()-[:U]->(c), (d)-[:V]->(d)`)
  const q = 'MATCH (n:N) WITH n ORDER BY n.i MATCH (n)-[r]-(m) RETURN n.i AS i, type(r) AS t ORDER BY i, t'
  assert.deepEqual((await db.query(q)).rows, [
    { i: 1, t: 'R' }, { i: 1, t: 'R' }, { i: 1, t: 'S' }, { i: 1, t: 'T' }, { i: 3, t: 'U' }, { i: 4, t: 'V' },
  ])
})

test('cycles: a statement sees the relationships it has just made or deleted', async (t) => {
  const db = await open(t)
  await db.query('UNWIND range(1, 40) AS i CREATE (:A {i: i}), (:B {i: i}) WITH count(*) AS _ MATCH (a:A), (b:B) WHERE (a.i + b.i) % 5 = 0 CREATE (a)-[:R]->(b)')
  const before = (await db.query('MATCH (a:A), (b:B) MATCH (a)-[r]->(b) RETURN count(r) AS n')).rows[0]!.n
  assert.equal(before, 320)
  const made = await db.query(`MATCH (a:A), (b:B) MATCH (a)-[r:R]->(b) WITH count(r) AS had
    MATCH (a:A), (b:B) WHERE (a.i + b.i) % 5 = 1 CREATE (a)-[:R]->(b) WITH had, count(*) AS made
    MATCH (a:A), (b:B) MATCH (a)-[r:R]->(b) RETURN had, made, count(r) AS has`)
  assert.deepEqual(made.rows, [{ had: 320, made: 320, has: 640 }])
  const gone = await db.query(`MATCH (a:A {i: 5})-[r]->() DELETE r WITH count(*) AS gone MATCH (a:A), (b:B) MATCH (a)-[r:R]->(b) RETURN gone, count(r) AS has`)
  assert.deepEqual(gone.rows, [{ gone: 16, has: 624 }])
  // Another transaction commits between two statements of this one.
  assert.equal((await db.query('MATCH (a:A), (b:B) MATCH (a)-[r:R]->(b) RETURN count(r) AS n')).rows[0]!.n, 624)
  await db.query('MATCH (a:A {i: 1}), (b:B {i: 1}) CREATE (a)-[:R]->(b), (a)-[:R]->(b), (b)-[:R]->(a)')
  assert.equal((await db.query('MATCH (a:A), (b:B) MATCH (a)-[r:R]->(b) RETURN count(r) AS n')).rows[0]!.n, 626)
  assert.equal((await db.query('MATCH (a:A), (b:B) MATCH (a)-[r:R]-(b) RETURN count(r) AS n')).rows[0]!.n, 627)
})

test('cycles: a statement that is read slowly sees what others commit meanwhile', async (t) => {
  const db = await open(t)
  // Both ends have many other relationships, so theirs are read once and kept.
  await db.query('CREATE (a:A)-[:R]->(b:B) WITH a, b UNWIND range(1, 200) AS i CREATE (a)-[:R]->(:X), (:X)-[:R]->(b)')
  let rows = 0
  for await (const { i } of db.stream<{ i: number }>('MATCH (a:A), (b:B) UNWIND range(1, 30000) AS i MATCH (a)-[r:R]->(b) RETURN i, r')) {
    assert.equal(i, ++rows)
    if (rows === 1) await db.query('MATCH (:A)-[r:R]->(:B) DELETE r')
  }
  assert.ok(rows > 0 && rows < 30000, `${rows} rows`)
})
