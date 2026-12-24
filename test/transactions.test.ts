import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fails, open, sleep } from './helpers.ts'

test('uncommitted changes are visible inside the transaction only', async (t) => {
  const db = await open(t)
  await db.query('CREATE (:P {v: 1})')
  const tx = await db.begin()
  await tx.query('MATCH (p:P) SET p.v = 2 CREATE (p)-[:R]->(:P {v: 3})')
  const count = 'MATCH (p:P) RETURN count(p) AS n, sum(p.v) AS s'
  assert.deepEqual((await tx.query(count)).rows, [{ n: 2, s: 5 }])
  assert.deepEqual((await db.query(count)).rows, [{ n: 1, s: 1 }])
  await tx.commit()
  assert.deepEqual((await db.query(count)).rows, [{ n: 2, s: 5 }])
})

test('rollback and disposal undo everything', async (t) => {
  const db = await open(t)
  await db.query('CREATE INDEX FOR (p:P) ON (p.v)')
  await db.query('CREATE (:P {v: 1})-[:R]->(:P {v: 2})')
  const tx = await db.begin()
  await tx.query('MATCH (p:P {v: 1}) DETACH DELETE p')
  await tx.query('MATCH (p:P {v: 2}) SET p.v = 9, p:Q')
  assert.deepEqual((await tx.query('MATCH (p:P) RETURN p.v AS v')).rows, [{ v: 9 }])
  await tx[Symbol.asyncDispose]()
  assert.deepEqual((await db.query('MATCH (a:P {v: 1})-[:R]->(b:P {v: 2}) RETURN labels(b) AS l')).rows, [{ l: ['P'] }])
  assert.equal(db.engine.graph.locks.size, 0)
})

test('two transactions that change one node take turns', async (t) => {
  const db = await open(t)
  await db.query('CREATE (:C {n: 0})')
  await Promise.all(Array.from({ length: 200 }, () => db.query('MATCH (c:C) SET c.n = c.n + 1')))
  assert.deepEqual((await db.query('MATCH (c:C) RETURN c.n AS n')).rows, [{ n: 200 }])
  await Promise.all(Array.from({ length: 50 }, () => db.transaction(async (tx) => {
    // The lock is taken by the write; the value that it is based on is read under the lock.
    await tx.query('MATCH (c:C) SET c.lock = 1')
    const { rows } = await tx.query<{ n: number }>('MATCH (c:C) RETURN c.n AS n')
    await sleep(1)
    await tx.query('MATCH (c:C) SET c.n = $n', { n: rows[0]!.n + 1 })
  })))
  assert.deepEqual((await db.query('MATCH (c:C) RETURN c.n AS n')).rows, [{ n: 250 }])
  assert.equal(db.engine.graph.locks.size, 0)
})

test('MERGE under a uniqueness constraint creates one node', async (t) => {
  const db = await open(t)
  await db.query('CREATE CONSTRAINT FOR (u:U) REQUIRE u.id IS UNIQUE')
  await Promise.all(Array.from({ length: 300 }, (_, i) => db.query('MERGE (u:U {id: $id}) ON CREATE SET u.n = 1 ON MATCH SET u.n = u.n + 1', { id: i % 10 })))
  assert.deepEqual((await db.query('MATCH (u:U) RETURN count(u) AS c, sum(u.n) AS n')).rows, [{ c: 10, n: 300 }])
})

test('a deadlock ends one transaction, and transaction() runs it again', async (t) => {
  const db = await open(t)
  await db.query('CREATE (:A {n: 0}), (:B {n: 0})')
  const a = await db.begin(), b = await db.begin()
  await a.query('MATCH (x:A) SET x.n = 1')
  await b.query('MATCH (x:B) SET x.n = 1')
  const waiting = a.query('MATCH (x:B) SET x.n = 2')
  await sleep(20)
  await fails(b.query('MATCH (x:A) SET x.n = 2'), 'Neo.TransientError.Transaction.DeadlockDetected')
  await waiting
  await a.commit()
  await fails(b.commit(), 'Neo.TransientError.Transaction.DeadlockDetected')
  await b.rollback()

  let runs = 0
  const move = (from: string, to: string): Promise<void> => db.transaction(async (tx) => {
    runs++
    await tx.query(`MATCH (x:${from}) SET x.n = x.n - 1`)
    await sleep(2)
    await tx.query(`MATCH (x:${to}) SET x.n = x.n + 1`)
  })
  await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? move('A', 'B') : move('B', 'A'))))
  assert.ok(runs > 10, 'expected at least one deadlock')
  assert.deepEqual((await db.query('MATCH (a:A), (b:B) RETURN a.n AS a, b.n AS b')).rows, [{ a: 1, b: 2 }])
})

test('a node cannot be deleted while a relationship to it is being created', async (t) => {
  const db = await open(t)
  for (let i = 0; i < 20; i++) {
    await db.query('CREATE (:X {i: $i})', { i })
    const link = db.query('MATCH (x:X {i: $i}) CREATE (x)-[:R]->(:Y)', { i })
    const drop = db.query('MATCH (x:X {i: $i}) DELETE x', { i })
    const results = await Promise.allSettled([link, drop])
    const { rows } = await db.query<{ ok: boolean }>('MATCH ()-[r:R]->() RETURN startNode(r) IS NOT NULL AS ok')
    assert.ok(rows.every((r) => r.ok), JSON.stringify(results))
  }
})

test('constraints', async (t) => {
  const db = await open(t)
  const violated = 'Neo.ClientError.Schema.ConstraintValidationFailed'
  await t.test('uniqueness inside one transaction and against committed data', async () => {
    await db.query('CREATE CONSTRAINT u FOR (n:U) REQUIRE (n.a, n.b) IS UNIQUE')
    await db.query('CREATE (:U {a: 1, b: 1}), (:U {a: 1, b: 2}), (:U {a: 1})')
    await fails(db.query('CREATE (:U {a: 1, b: 2.0})'), violated, /already exists with label `U` and properties `a` = 1 and `b` = 2\.0/)
    await fails(db.query('CREATE (:U {a: 5, b: 5}), (:U {a: 5, b: 5})'), violated)
    await fails(db.query('MATCH (n:U {a: 1, b: 2}) SET n.b = 1'), violated)
    await fails(db.query('CREATE (n:V {a: 1, b: 1}) SET n:U'), violated)
    await db.query('CREATE (:U {a: 1})')
    await db.query('MATCH (n:U {a: 1, b: 2}) SET n.b = 3 CREATE (:U {a: 1, b: 2})')
    assert.deepEqual((await db.query('MATCH (n:U) RETURN count(n) AS n')).rows, [{ n: 5 }])
  })
  await t.test('existence, type and key', async () => {
    await db.query('CREATE CONSTRAINT FOR (n:E) REQUIRE n.x IS NOT NULL')
    await db.query('CREATE CONSTRAINT FOR (n:E) REQUIRE n.y IS :: INTEGER | LIST<STRING NOT NULL>')
    await db.query('CREATE CONSTRAINT FOR ()-[r:K]-() REQUIRE (r.id) IS RELATIONSHIP KEY')
    await fails(db.query('CREATE (:E)'), violated, /must have the property `x`/)
    await db.query('CREATE (n:E) SET n.x = 1')
    await fails(db.query('MATCH (n:E) REMOVE n.x'), violated)
    await fails(db.query("MATCH (n:E) SET n.y = 'a'"), violated, /value type INTEGER/)
    await db.query("MATCH (n:E) SET n.y = ['a']")
    await db.query('CREATE ()-[:K {id: 1}]->()')
    await fails(db.query('CREATE ()-[:K {id: 1}]->()'), violated)
    await fails(db.query('CREATE ()-[:K]->()'), violated)
  })
  await t.test('existing data is checked, also what is being written meanwhile', async () => {
    await db.query('CREATE (:D {k: 1}), (:D {k: 1})')
    await fails(db.query('CREATE CONSTRAINT FOR (n:D) REQUIRE n.k IS UNIQUE'), 'Neo.DatabaseError.Schema.ConstraintCreationFailed')
    const tx = await db.begin()
    await tx.query('CREATE (:F {k: 1}), (:F {k: 1})')
    const create = fails(db.query('CREATE CONSTRAINT FOR (n:F) REQUIRE n.k IS UNIQUE'), 'Neo.DatabaseError.Schema.ConstraintCreationFailed')
    await sleep(20)
    await tx.commit()
    await create
  })
  await t.test('a node with relationships can only be detached', async () => {
    await db.query('CREATE (:G)-[:R]->(:G)')
    await fails(db.query('MATCH (g:G) WHERE (g)-->() DELETE g'), violated, /still has relationships/)
    await db.query('MATCH (g:G) OPTIONAL MATCH (g)-[r]->() DELETE g, r')
    assert.deepEqual((await db.query('MATCH (g:G) RETURN count(g) AS n')).rows, [{ n: 0 }])
  })
})

test('timeouts and signals stop statements and waits', async (t) => {
  const db = await open(t)
  await db.query('UNWIND range(1, 3000) AS i CREATE (:N {i: i})')
  const endless = 'MATCH (a:N), (b:N), (c:N) WHERE a.i + b.i + c.i = -1 RETURN count(*)'
  await fails(db.query(endless, {}, { timeout: 50 }), 'Neo.ClientError.Transaction.TransactionTimedOutClientConfiguration')
  const stop = new AbortController()
  const run = db.query(endless, {}, { signal: stop.signal })
  setTimeout(() => stop.abort(new Error('enough')), 30)
  await assert.rejects(run, /enough/)

  const tx = await db.begin()
  await tx.query('MATCH (n:N {i: 1}) SET n.x = 1')
  await fails(db.query('MATCH (n:N {i: 1}) SET n.x = 2', {}, { timeout: 40 }), 'Neo.ClientError.Transaction.TransactionTimedOutClientConfiguration')
  await tx.commit()

  const idle = await db.begin({ timeout: 40 })
  await idle.query('MATCH (n:N {i: 1}) SET n.x = 3')
  await db.query('MATCH (n:N {i: 1}) SET n.x = 4')
  await fails(idle.commit(), 'Neo.ClientError.Transaction.TransactionTimedOutClientConfiguration')
  assert.equal(db.engine.graph.locks.size, 0)
  assert.equal(db.engine.transactions.size, 0)
})

test('other work goes on while a long statement runs', async (t) => {
  const db = await open(t)
  await db.query('UNWIND range(1, 2000) AS i CREATE (:N {i: i})')
  const stop = new AbortController()
  const long = db.query('MATCH (a:N), (b:N), (c:N) RETURN count(*)', {}, { signal: stop.signal }).catch(() => {})
  let worst = 0
  for (let i = 0; i < 20; i++) {
    const t = performance.now()
    await db.query('MATCH (n:N {i: 7}) RETURN n')
    worst = Math.max(worst, performance.now() - t)
  }
  stop.abort()
  await long
  assert.ok(worst < 250, `took ${worst} ms`)
})

test('CALL { } IN TRANSACTIONS commits in batches', async (t) => {
  const db = await open(t)
  await db.query('CREATE CONSTRAINT FOR (n:B) REQUIRE n.i IS UNIQUE')
  const { rows, summary } = await db.query<{ ok: boolean; n: number }>(
    'UNWIND range(1, 10) AS i CALL (i) { CREATE (:B {i: CASE i WHEN 7 THEN 1 ELSE i END}) } IN TRANSACTIONS OF 2 ROWS ON ERROR CONTINUE REPORT STATUS AS s RETURN s.committed AS ok, count(*) AS n ORDER BY ok',
  )
  assert.deepEqual(rows, [{ ok: false, n: 2 }, { ok: true, n: 8 }])
  assert.equal(summary.counters.nodesCreated, 8)
  assert.deepEqual((await db.query('MATCH (b:B) RETURN count(b) AS n')).rows, [{ n: 8 }])
  const tx = await db.begin()
  await fails(tx.query('UNWIND [1] AS i CALL (i) { CREATE () } IN TRANSACTIONS'), 'Neo.DatabaseError.Transaction.TransactionStartFailed')
  await tx.rollback()
})

test('read-only transactions refuse writes; ended ones refuse everything', async (t) => {
  const db = await open(t)
  const tx = await db.begin({ readOnly: true })
  await tx.query('MATCH (n) RETURN n')
  await fails(tx.query('CREATE ()'), 'Neo.ClientError.Statement.AccessMode')
  const done = await db.begin()
  await done.commit()
  await fails(done.query('RETURN 1'), 'Neo.ClientError.Transaction.TransactionNotFound')
  await done.rollback()
})

test('SHOW TRANSACTIONS lists and TERMINATE stops', async (t) => {
  const db = await open(t)
  const tx = await db.begin({ metadata: { app: 'test' } })
  await tx.query('CREATE (:T)')
  const { rows } = await db.query<{ transactionId: string; metaData: object }>("SHOW TRANSACTIONS YIELD transactionId, metaData, currentQuery WHERE NOT currentQuery CONTAINS 'SHOW' RETURN transactionId, metaData")
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0]!.metaData, { app: 'test' })
  const stopped = await db.query('TERMINATE TRANSACTION $id', { id: rows[0]!.transactionId })
  assert.equal((stopped.rows[0] as { message: string }).message, 'Transaction terminated.')
  await fails(tx.commit(), 'Neo.ClientError.Transaction.Terminated')
  assert.deepEqual((await db.query('MATCH (t:T) RETURN count(t) AS n')).rows, [{ n: 0 }])
})
