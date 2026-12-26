import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fails, open } from './helpers.ts'

test('ORDER BY keeps input order for ties across batches and pages', async (t) => {
  const db = await open(t)
  const ids = Array.from({ length: 4097 }, (_, i) => i)
  // The best groups arrive last. Ties cross both page boundaries and batch boundaries.
  const ordered = ids.slice().sort((a, b) => Math.floor(b / 512) - Math.floor(a / 512) || a % 3 - b % 3 || b % 5 - a % 5)
  const q = 'UNWIND range(0, 4096) AS i RETURN i ORDER BY toInteger(i / 512) DESC, i % 3, i % 5 DESC'
  const expected = ordered.map((i) => ({ i }))
  assert.deepEqual((await db.query(q)).rows, expected)
  for (const [skip, limit] of [[0, 1], [0, 10], [28, 13], [64, 64], [980, 100], [4090, 10], [5000, 1]]) {
    const { rows } = await db.query(`${q} SKIP $skip LIMIT $limit`, { skip, limit })
    assert.deepEqual(rows, expected.slice(skip, skip + limit))
  }
})

test('Top handles a reverse-ordered run followed by lower and higher values', async (t) => {
  const db = await open(t)
  const { rows } = await db.query('UNWIND range(1, 3000) + range(1, 2000) + [3001, 3002] AS i RETURN i ORDER BY i DESC LIMIT 4')
  assert.deepEqual(rows, [{ i: 3002 }, { i: 3001 }, { i: 3000 }, { i: 2999 }])
})

test('ORDER BY LIMIT 1 compares secondary keys and keeps the first equal row', async (t) => {
  const db = await open(t)
  const q = 'UNWIND $xs AS x RETURN x.id AS id ORDER BY x.a, x.b DESC LIMIT 1'
  const xs = [{ id: 0, a: null, b: 1 }, { id: 1, a: 1, b: 1 }, { id: 2, a: 1, b: 2 }, { id: 3, a: 1, b: 2 }]
  assert.deepEqual((await db.query(q, { xs })).rows, [{ id: 2 }])
  assert.deepEqual((await db.query(q, { xs: [] })).rows, [])
})

test('Top evaluates later keys even on rejected rows and drains writes at LIMIT 0', async (t) => {
  const db = await open(t)
  for (const limit of [1, 10]) {
    await fails(db.query('UNWIND range(0, 2048) AS i RETURN i ORDER BY i, 1 / (2048 - i) LIMIT $limit', { limit }), 'Neo.ClientError.Statement.ArithmeticError')
  }
  const { rows, summary } = await db.query('UNWIND range(1, 200) AS i CREATE (:N {i: i}) RETURN i ORDER BY i LIMIT 0')
  assert.deepEqual(rows, [])
  assert.equal(summary.counters.nodesCreated, 200)
})
