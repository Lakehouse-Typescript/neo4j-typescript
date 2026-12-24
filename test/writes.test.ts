import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fails, open } from './helpers.ts'

// Each expected answer below was read from Neo4j 2026.11.

test('neighbouring properties of one node are set together', async (t) => {
  const db = await open(t)
  const swap = async (set: string): Promise<unknown[]> => {
    await db.query('MATCH (n) DETACH DELETE n')
    await db.query('CREATE (:P {x: 1, y: 2})')
    const { rows, summary } = await db.query(`MATCH (n:P) SET ${set} RETURN n.x AS x, n.y AS y`)
    return [rows[0]!['x'], rows[0]!['y'], summary.counters.propertiesSet]
  }
  assert.deepEqual(await swap('n.x = n.y, n.y = n.x'), [2, 1, 2])
  assert.deepEqual(await swap("n['x'] = n.y, n.y = n.x"), [2, 1, 2])
  assert.deepEqual(await swap('n.x = n.y SET n.y = n.x'), [2, 2, 2])
  assert.deepEqual(await swap('n.x = n.y, n:Z, n.y = n.x'), [2, 2, 2])
  assert.deepEqual(await swap('n.x = 5, n.x = n.x + 1'), [2, 2, 1])
  assert.deepEqual(await swap('n += {x: 20}, n.y = n.x'), [20, 20, 2])
  await db.query('MATCH (n:P) SET n.x = 1, n.y = 2')
  assert.deepEqual((await db.query('MERGE (n:P) ON MATCH SET n.x = n.y ON MATCH SET n.y = n.x RETURN n.x AS x, n.y AS y')).rows, [{ x: 2, y: 2 }])
})

test('a clause is done for all rows before the next one', async (t) => {
  const db = await open(t)
  await db.query('CREATE (a:X {id: 1, x: 5}), (a)-[:R]->(:Y {id: 2}), (a)-[:R]->(:Y {id: 3})')
  const seen = async (): Promise<unknown[]> => (await db.query('MATCH (n:Y) RETURN n.s AS s ORDER BY n.id')).rows.map((r) => r['s'])
  await db.query('MATCH (a:X)-->(b:Y) SET b.s = a.x, a.x = null')
  assert.deepEqual(await seen(), [5, 5])
  await db.query('MATCH (a:X) SET a.x = 1')
  await db.query('MATCH (a:X)-->(b:Y) SET a.x = a.x + 1, b.s = a.x')
  assert.deepEqual(await seen(), [3, 3])
  // What CREATE writes is worked out before it creates anything.
  await db.query('MATCH (a:X)-->(b:Y) CREATE (a)-[:R]->(:Z {s: size([(a)-->(m) | m]), c: COUNT { (a)-->() }})')
  assert.deepEqual((await db.query('MATCH (n:Z) RETURN n.s AS s, n.c AS c')).rows, [{ s: 2, c: 2 }, { s: 2, c: 2 }])
  // A clause does not find what it creates itself. Neo4j gets this one wrong and makes more.
  await db.query('MATCH (n) DETACH DELETE n')
  await db.query('CREATE (a:X)-[:R]->(b:X)-[:S]->(c:X), (c)-[:S]->(c), (a)-[:S]->(c), (:X)')
  const { summary } = await db.query('MATCH (a)-[:R|S]-(b) CREATE (a)-[:S]->(:B)')
  assert.equal(summary.counters.nodesCreated, 7)
})

test('counts from the store agree with counting', async (t) => {
  const db = await open(t)
  await db.query('UNWIND range(1, 50) AS i CREATE (:A {i: i})-[:R]->(:B:C {i: i})')
  await db.transaction(async (tx) => {
    await tx.query('MATCH (a:A) WHERE a.i <= 10 DETACH DELETE a')
    await tx.query('MATCH (b:B) WHERE b.i > 45 SET b:A REMOVE b:B')
    await tx.query('UNWIND range(1, 3) AS i CREATE (:A)-[:S]->(:D)')
    for (const [fast, slow] of [
      ['MATCH (n) RETURN count(*) AS c', 'MATCH (n) WHERE n.i IS NULL OR true RETURN count(*) AS c'],
      ['MATCH (n:A) RETURN count(*) AS c', 'MATCH (n) WHERE "A" IN labels(n) RETURN count(*) AS c'],
      ['MATCH (n:B) RETURN count(n) AS c', 'MATCH (n) WHERE "B" IN labels(n) RETURN count(*) AS c'],
      ['MATCH ()-[r]->() RETURN count(r) AS c', 'MATCH ()-[r]->() WHERE type(r) <> "" RETURN count(*) AS c'],
      ['MATCH ()-[r:R]->() RETURN count(r) AS c', 'MATCH ()-[r]->() WHERE type(r) = "R" RETURN count(*) AS c'],
      ['MATCH ()-[r:R|S]->() RETURN count(*) AS c', 'MATCH ()-[r]->() WHERE type(r) IN ["R", "S"] RETURN count(*) AS c'],
    ] as const) assert.deepEqual((await tx.query(fast)).rows, (await tx.query(slow)).rows, fast)
  })
})

test('properties of something deleted can be set, but not read', async (t) => {
  const db = await open(t)
  await db.query('CREATE (:A {x: 1})-[:R {w: 1}]->(:B {x: 2})')
  const counters = async (q: string): Promise<number[]> => {
    const tx = await db.begin()
    const { counters: c } = (await tx.query(q)).summary
    await tx.rollback()
    return [c.nodesDeleted, c.relationshipsDeleted, c.propertiesSet]
  }
  assert.deepEqual(await counters('MATCH (a:A)-[r]->() DETACH DELETE a SET r.w = 4, a.x = 5 REMOVE a.x'), [1, 1, 2])
  assert.deepEqual(await counters('MATCH (a:A)-[r]->() DELETE r SET r += {w: 3, v: null}'), [0, 1, 2])
  assert.deepEqual(await counters('CREATE (a:N)-[r:R]->(b:N) DETACH DELETE a SET a.w = 1, r.w = 2'), [1, 1, 2])
  assert.deepEqual(await counters('MATCH (a:A) SET a += {x: null, y: null, z: 1}'), [0, 0, 3])
  assert.deepEqual(await counters('MATCH (a:A) SET a = {y: null}'), [0, 0, 2])
  for (const q of ['SET a:C', 'REMOVE a:A', 'SET a.x = a.x + 1', 'RETURN a.x', 'CREATE (a)-[:R]->(:B)']) await fails(counters(`MATCH (a:A) DETACH DELETE a ${q}`), 'Neo.ClientError.Statement.EntityNotFound', /has been deleted in this transaction/)
})
