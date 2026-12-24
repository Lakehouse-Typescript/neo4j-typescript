import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import type { Worker } from 'node:worker_threads'
import type { Exec } from '../src/cypher/exec.ts'
import { Engine } from '../src/engine.ts'
import { Neo4jError } from '../src/errors.ts'
import type { DatabaseOptions, EmbeddedDatabase } from '../src/index.ts'
import { type RowFormat, rowWriter } from '../src/readers/format.ts'
import { fails, open, sleep, tempDir } from './helpers.ts'
import { scenarios } from './tck/run.ts'

async function engineWith(t: TestContext, readers: number): Promise<Engine> {
  const engine = new Engine({ readers, log: (level, message) => void (level !== 'info' && assert.fail(message)) })
  t.after(() => engine.close())
  await engine.readers?.started()
  assert.equal(engine.readers?.size ?? 0, readers)
  return engine
}
const NONE = new Map<string, unknown>()
const run = async (engine: Engine, text: string, params = NONE): Promise<void> => void (await engine.run(text, params).pull(Infinity, () => {}))

interface Outcome { rows: string; error: unknown; notes: unknown }
/** Runs a statement on the main thread or on a reader, and returns exactly what a client would get. */
async function outcome(engine: Engine, text: string, params: ReadonlyMap<string, unknown>, format: RowFormat, far: boolean): Promise<Outcome> {
  const compiled = engine.compile(text)
  assert.equal(compiled.k, 'query')
  if (compiled.k === 'query') compiled.plan.heavy = far
  const pieces: (Uint8Array | string)[] = []
  let error: unknown = null
  const x = engine.run(text, params)
  const out = rowWriter(format)
  try {
    if (far) await x.pull(Infinity, () => assert.fail('it ran on the main thread'), { format, write: (data) => void pieces.push(data) })
    else await x.pull(Infinity, (values: unknown[], ctx: Exec) => out.add(values, ctx))
  } catch (e) {
    if (!(e instanceof Neo4jError)) throw e
    error = [e.code, e.message, e.gqlStatus, e.gqlStatusDescription, e.gqlCause, e.position, e.detail, e.compileTime]
  }
  if (!far && out.size > 0) pieces.push(out.take())
  const text2 = format.k === 'json' || format.k === 'data'
  return { rows: text2 ? pieces.join(',') : Buffer.concat(pieces as Uint8Array[]).toString('latin1'), error, notes: x.notifications }
}
/** Compares both ways of running a statement: the same rows in the same order, errors and warnings. */
async function same(engine: Engine, text: string, params: ReadonlyMap<string, unknown> = NONE, format: RowFormat = { k: 'values' }): Promise<Outcome> {
  const near = await outcome(engine, text, params, format, false)
  const far = await outcome(engine, text, params, format, true)
  assert.deepEqual(far, near, text)
  return near
}

test('openCypher queries give the same on a reader thread', async (t) => {
  const engine = await engineWith(t, 1)
  let compared = 0
  for (const s of scenarios()) {
    if (s.steps.some((x) => x.text.startsWith('there exists a procedure') || x.text.includes('binary-tree'))) continue
    await run(engine, 'MATCH (n) DETACH DELETE n')
    const params = new Map<string, unknown>()
    for (const step of s.steps) {
      if (step.text === 'having executed:') await run(engine, step.doc!, params)
      else if (step.text === 'parameters are:') for (const [k, v] of step.table!) await engine.run(`RETURN ${v!}`, NONE).pull(Infinity, ([x]) => params.set(k!, x))
      else if (step.text === 'executing query:' || step.text === 'executing control query:') {
        let movable = false
        try {
          const x = engine.run(step.doc!, params)
          movable = x.movable
          x.cancel()
        } catch {
          // It does not compile.
        }
        if (!movable) await run(engine, step.doc!, params).catch(() => {})
        else if (!/\b(rand|randomUUID|timestamp|date|time|datetime|localtime|localdatetime)\(\s*\)|realtime|transaction\(|statement\(/i.test(step.doc!)) {
          await same(engine, step.doc!, params)
          compared++
        }
      }
    }
  }
  assert.ok(compared > 2500, `only ${compared} queries were compared`)
})

/** Every kind of value, each in a list and a map as well. */
const VALUES = `[1, -7, 9007199254740993, 1.5, 3.0, -0.0, 1.0/0, 'text', 'ñ漢字🙂', '', true, null, date('2024-02-29'), time('10:11:12.5+02:00'), localtime('10:11:12'), localdatetime('2024-02-29T10:11:12.000000001'),
  datetime('2024-02-29T10:11:12+01:00'), datetime('2024-07-01T10:11:12[Europe/Paris]'), duration({months: 14, days: 3, seconds: 5, nanoseconds: 7}), point({x: 1, y: 2.5}), point({longitude: 1, latitude: 2, height: 3}),
  vector([1, 2, 3], 3, INTEGER8), vector([1.5, 2], 2, FLOAT32), vector([1.5, 2], 2, FLOAT64), [], {}, {a: [1, {b: null}]}]`
const READS = [
  'MATCH (n) RETURN n', 'MATCH ()-[r]->() RETURN r', 'MATCH (n)-[r]-(m) RETURN n.id, type(r), r.w, m.id', 'MATCH (n)-->(m) RETURN n.id, m.id', 'MATCH (n)<--(m) RETURN n.id, m.id', 'MATCH p = (:A)-[*1..2]->() RETURN p LIMIT 200',
  'MATCH (n:A {x: 3}) RETURN n.id', 'MATCH (n:B) WHERE n.s STARTS WITH "a" RETURN n.id, n.s', 'MATCH (n:A) WHERE n.x > 2 RETURN n.id, labels(n), keys(n)', 'MATCH ()-[r:S]->() WHERE r.w >= 2 RETURN r.w, id(r)', 'MATCH (n:C) WHERE n.t CONTAINS "bcd" RETURN n.id ORDER BY n.id',
  'MATCH (n) RETURN labels(n) AS l, count(*) AS c, collect(n.id) AS ids', 'MATCH (n:A) OPTIONAL MATCH (n)-[r:R]->(b:B) RETURN n.id, count(r), sum(b.x)', 'MATCH (a:A), (b:B) WHERE a.x = b.x RETURN a.id, b.id LIMIT 500', 'MATCH p = SHORTEST 1 (a:A)-[:R|S]->+(b:C) RETURN length(p) LIMIT 20',
  'MATCH (n) RETURN n SKIP 5 LIMIT 5', 'MATCH (n:Missing) RETURN n', 'UNWIND range(1, 30000) AS i RETURN i, toString(i)',
]
const FORMATS: RowFormat[] = [{ k: 'values' }, { k: 'bolt', major: 4, utc: false }, { k: 'bolt', major: 4, utc: true }, { k: 'bolt', major: 5, utc: true }, { k: 'bolt', major: 6, utc: true }, { k: 'json', typed: false }, { k: 'json', typed: true }, { k: 'data', contents: ['row', 'graph'] }]

test('all values arrive unchanged in every format', async (t) => {
  const engine = await engineWith(t, 1)
  await run(engine, `CREATE (a:A:B {id: 1, l: [1, 2]})-[:R {d: date('2024-01-01')}]->(b:C {p: point({x: 1, y: 2})})-[:R]->(a)`)
  for (const format of FORMATS) {
    await same(engine, `UNWIND ${VALUES} AS v RETURN v, [v] AS l, {v: v} AS m`, NONE, format)
    await same(engine, 'MATCH p = (a)-[r]->(b) RETURN a, r, b, p, [a, {r: r}] AS l', NONE, format)
    await same(engine, 'UNWIND range(1, 20000) AS i RETURN i, "some text " + i AS s', NONE, format)
  }
  const values: unknown[] = []
  await engine.run(`RETURN ${VALUES} AS v`, NONE).pull(Infinity, ([v]) => void values.push(...(v as unknown[])))
  for (const v of values) await same(engine, 'RETURN $v AS v, valueType($v) AS t', new Map([['v', v]]))
  // One value that is larger than a piece, and rows that end exactly with one.
  await same(engine, "RETURN reduce(s = 'x', i IN range(1, 18) | s + s) AS s")
})

test('errors, warnings and limits are the same on a reader thread', async (t) => {
  const engine = await engineWith(t, 1)
  await run(engine, 'UNWIND range(1, 100) AS i CREATE (:A {id: i})')
  assert.ok((await same(engine, 'UNWIND range(10, -10, -1) AS i RETURN 100 / i')).error, 'rows and then an error')
  assert.ok((await same(engine, 'UNWIND [1, "a"] AS x RETURN date(x)')).error)
  await same(engine, 'MATCH (n:Nope) RETURN n.nothing, sum(null)')
  await same(engine, 'MATCH (n:A) RETURN max(n.missing), count(n.missing)')
  // Reading in steps, with a stop exactly at the end.
  for (const step of [1, 7, 50, 100, 101]) {
    const compiled = engine.compile('MATCH (n:A) RETURN n.id AS id')
    if (compiled.k === 'query') compiled.plan.heavy = true
    const x = engine.run('MATCH (n:A) RETURN n.id AS id', NONE)
    let rows = 0
    const counts: number[] = []
    for (let more = true; more; ) {
      let got = 0
      more = await x.pull(step, () => assert.fail('near'), { format: { k: 'bolt', major: 5, utc: true }, write: (_, n) => void (got += n) })
      counts.push(got)
      rows += got
    }
    assert.equal(rows, 100)
    assert.ok(counts.slice(0, -1).every((n) => n === step), counts.join())
    assert.ok(counts.at(-1)! > 0, 'no empty step at the end')
  }
})

for (const durable of [false, true]) {
  test(`a reader follows every commit, ${durable ? 'on disk' : 'in memory'}`, async (t) => {
    const db = await open(t, { readers: 2, ...(durable ? { path: await tempDir(t) } : {}), log: (level, m) => void (level !== 'info' && assert.fail(m)) })
    const { engine } = db
    await engine.readers!.started()
    let seed = 7
    const int = (n: number): number => (seed = (seed * 48271) % 2147483647) % n
    const pick = <T>(l: readonly T[]): T => l[int(l.length)]!
    const props = (): string => `{id: ${int(1e6)}, x: ${int(5)}, s: '${pick(['a', 'ab', 'b'])}', t: '${pick(['abcde', 'xbcdx', 'zzz'])}'}`
    const some = (n: number): string => `MATCH (n) WITH n ORDER BY n.id * ${1 + int(1000)} % 1009 LIMIT ${n}`
    const writes: (() => string)[] = [
      () => `CREATE (:${pick(['A', 'B', 'C', 'A:B', 'New' + int(5)])} ${props()})`, () => `UNWIND range(1, ${1 + int(30)}) AS i CREATE (:${pick(['A', 'B', 'C'])} ${props()})`,
      () => `${some(6)} WITH collect(n) AS l UNWIND l AS a UNWIND l AS b WITH a, b WHERE a.id % 3 <> b.id % 2 CREATE (a)-[:${pick(['R', 'S', 'T', 'U' + int(3)])} {w: ${int(5)}}]->(b)`,
      () => `${some(3)} DETACH DELETE n`, () => `${some(4)} MATCH (n)-[r]-() DELETE r`, () => `${some(5)} SET n.x = ${int(5)}, n.k${int(4)} = [1, 2.5]`, () => `${some(5)} SET n = ${props()}`, () => `${some(5)} SET n:${pick(['A', 'B', 'C'])}`, () => `${some(5)} REMOVE n:${pick(['A', 'B'])}, n.s`,
      () => `${some(4)} MATCH (n)-[r]->() SET r.w = ${int(5)}, r.new = date('2024-01-01')`, () => `MERGE (n:A {x: ${int(9)}}) ON MATCH SET n.m = 1`,
    ]
    const schema = [
      'CREATE INDEX ax FOR (n:A) ON (n.x)', 'CREATE INDEX bs FOR (n:B) ON (n.s)', 'CREATE TEXT INDEX ct FOR (n:C) ON (n.t)', 'CREATE INDEX sw FOR ()-[r:S]-() ON (r.w)', 'CREATE FULLTEXT INDEX ft FOR (n:C) ON EACH [n.t]', 'DROP INDEX ax', 'CREATE INDEX ax2 FOR (n:A) ON (n.x, n.s)',
      'CREATE CONSTRAINT z FOR (n:Z) REQUIRE n.id IS UNIQUE', 'CREATE INDEX later FOR (n:NotYet) ON (n.x)', 'DROP CONSTRAINT z', 'DROP INDEX sw',
    ]
    for (let round = 0; round < 66; round++) {
      if (round % 6 === 5) await run(engine, schema[(round - 5) / 6]!)
      const work = Array.from({ length: 6 }, () => run(engine, pick(writes)()).catch((e: Neo4jError) => assert.ok(e.retryable || e.code === 'Neo.ClientError.Statement.EntityNotFound', e.stack)))
      await Promise.all(work)
      await engine.indexesReady()
      // Both readers get their turn, because the first is busy.
      await Promise.all([same(engine, pick(READS)), same(engine, pick(READS)), same(engine, 'MATCH (n)-[r]->(m) RETURN n, r, m')])
    }
    for (const q of READS) await same(engine, q)
    assert.equal(engine.readers!.size, 2)
  })
}

test('commits that happen while readers start are not lost, and rows keep their order', async (t) => {
  const engine = new Engine({ readers: 'auto' })
  t.after(() => engine.close())
  await run(engine, 'UNWIND range(1, 30000) AS i CREATE (:A {id: i, x: i % 7})')
  await run(engine, 'MATCH (a:A) WITH a ORDER BY a.id DESC MATCH (b:A {id: a.id * 7 % 30000 + 1}) CREATE (a)-[:R]->(b), (b)-[:S]->(a)')
  await run(engine, 'MATCH (:A {x: 3})-[r:R]->() DELETE r')
  // Relationships whose ids are not in the order of the commits.
  const [one, two] = [engine.begin(), engine.begin()]
  await engine.run('MATCH (a:A {id: 1}), (b:A {id: 2}) CREATE (a)-[:T {n: 1}]->(b)', NONE, { tx: one }).pull(Infinity, () => {})
  await engine.run('MATCH (a:A {id: 3}), (b:A {id: 4}) CREATE (a)-[:T {n: 2}]->(b)', NONE, { tx: two }).pull(Infinity, () => {})
  await engine.commit(two)
  await engine.commit(one)
  // Nodes that are not committed yet when the copy passes them, with relationships that are when it gets there.
  const open = Array.from({ length: 60 }, () => engine.begin())
  for (const [i, tx] of open.entries()) await engine.run(`MATCH (a:A {id: ${i + 1000}}) CREATE (a)-[:LATE]->(:Late {id: ${i}})`, NONE, { tx }).pull(Infinity, () => {})
  engine.readers!.start()
  const late = (async () => {
    for (const tx of open) {
      await sleep(2)
      await engine.commit(tx)
    }
  })()
  let writing = true
  const writer = (async () => {
    for (let i = 0; writing; i++) {
      await run(engine, `MATCH (a:A {id: ${1 + (i * 37) % 30000}}) SET a.x = ${i}`)
      await run(engine, `MATCH (a:A {id: ${1 + (i * 91) % 30000}}) CREATE (a)-[:U]->(:New {id: ${i}})`)
      if (i % 5 === 0) await run(engine, `MATCH (a:A {id: ${1 + (i * 53) % 30000}}) DETACH DELETE a`)
      await new Promise((r) => setImmediate(r))
    }
  })()
  await engine.readers!.started()
  writing = false
  await Promise.all([writer, late])
  assert.ok(engine.readers!.size > 0)
  await same(engine, 'MATCH (n) RETURN n')
  await same(engine, 'MATCH (n)-[r]->(m) RETURN id(n), id(r), type(r), id(m)')
  await same(engine, 'MATCH (n)<-[r]-(m) RETURN id(n), id(r), type(r), id(m)')
  await same(engine, 'MATCH (n)--(m) RETURN id(n), id(m)')
})

const LONG = 'UNWIND range(1, 100000) AS a UNWIND range(1, 100000) AS b WITH a, b WHERE a + b < 0 RETURN count(*) AS n'
/** One step that cannot be paused, so the thread does not look at its messages. */
const STUCK = 'RETURN reduce(n = 0, i IN range(1, 5000000) | n + size([x IN range(1, 100) WHERE x % 2 = 0])) AS n'

async function databaseWith(t: TestContext, options: DatabaseOptions): Promise<EmbeddedDatabase> {
  const db = await open(t, { log: () => {}, ...options })
  await db.engine.readers?.started()
  return db
}
function heavy(db: EmbeddedDatabase, ...texts: string[]): void {
  for (const q of texts) {
    const c = db.engine.compile(q)
    if (c.k === 'query') c.plan.heavy = true
  }
}

test('statements on a reader stop when they should', async (t) => {
  const db = await databaseWith(t, { readers: 1 })
  heavy(db, LONG, STUCK)
  for (const q of [LONG, STUCK]) {
    const began = performance.now()
    await fails(db.query(q, {}, { timeout: 200 }), 'Neo.ClientError.Transaction.TransactionTimedOutClientConfiguration')
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 100)
    await assert.rejects(db.query(q, {}, { signal: stop.signal }), { name: 'AbortError' })
    const { rows } = await Promise.race([db.query('RETURN 1 AS one'), sleep(1000).then(() => ({ rows: [] }))])
    assert.deepEqual(rows, [{ one: 1 }], 'the main thread is free')
    assert.ok(performance.now() - began < 1500)
  }
  // The reader works again after it, and nothing is left behind.
  heavy(db, 'RETURN 2 AS two')
  assert.deepEqual((await db.query('RETURN 2 AS two', {}, { timeout: 3000 })).rows, [{ two: 2 }])
  assert.equal(db.engine.running.size, 0)
  assert.equal(db.engine.transactions.size, 0)
  // Leaving a stream early.
  const all = 'UNWIND range(1, 1000000) AS i RETURN i'
  heavy(db, all)
  for await (const { i } of db.stream<{ i: number }>(all)) if (i === 5000) break
  assert.equal(db.engine.running.size, 0)
  const running = fails(db.query(LONG), 'Neo.TransientError.General.DatabaseUnavailable')
  await sleep(50)
  await db.close()
  await running
})

test('only transactions that read use a reader', async (t) => {
  const db = await databaseWith(t, { readers: 1 })
  await db.query('CREATE (:A {id: 1})')
  const q = 'MATCH (n:A) RETURN count(n) AS n'
  // A transaction sees its own changes.
  const tx = await db.begin()
  heavy(db, q)
  await tx.query('CREATE (:A {id: 2})')
  assert.deepEqual((await tx.query(q)).rows, [{ n: 2 }])
  heavy(db, q)
  assert.deepEqual((await db.query(q)).rows, [{ n: 1 }])
  const reader = await db.begin({ readOnly: true })
  heavy(db, q)
  assert.deepEqual((await reader.query(q)).rows, [{ n: 1 }])
  await tx.commit()
  heavy(db, q)
  assert.deepEqual((await reader.query(q)).rows, [{ n: 2 }], 'read committed')
  await reader.commit()
  // The same objects come back as from the main thread.
  await db.query(`MATCH (a:A {id: 1}), (b:A {id: 2}) CREATE (a)-[:R {at: date('2024-01-01')}]->(b)`)
  const p = 'MATCH p = (a)-[r]->(b) RETURN p, a, r, [b, {v: vector([1.5], 1, FLOAT32)}] AS l, 9007199254740993 AS big, 2.0 AS f'
  const near = await db.query(p)
  heavy(db, p)
  const far = await db.query(p)
  assert.deepEqual(far.rows, near.rows)
  assert.deepEqual(far.summary.counters, near.summary.counters)
})

test('readers start by themselves when long statements overlap', async (t) => {
  const db = await databaseWith(t, { readers: 'auto' })
  if (availableParallelism() < 2) return t.skip('there is only one core')
  await db.query('UNWIND range(1, 1500) AS i CREATE (:A {id: i})')
  const q = 'MATCH (a:A), (b:A), (c:A {id: 1}) WHERE a.id + b.id < 0 RETURN count(*) AS n'
  await db.query(q)
  assert.equal(db.engine.readers!.active, false, 'one statement at a time needs no other threads')
  const end = performance.now() + 20_000
  while (db.engine.readers!.size === 0 && performance.now() < end) await Promise.all([db.query(q), db.query(q)])
  assert.ok(db.engine.readers!.size > 0)
  await Promise.all([db.query(q), db.query(q)])
})

test('statements that need too much memory fail, and nothing else does', { timeout: 60_000 }, async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ['--max-old-space-size=300', join(import.meta.dirname, 'memory-child.ts')])
  const refused = 'Neo.TransientError.General.OutOfMemoryError'
  assert.deepEqual(stdout.trim().split('\n'), [`reader: ${refused}`, ...Array<string>(8).fill(`main: ${refused}`), `full: ${refused}`, 'all there: true', 'delete: 0 rows', 'reader: 50 rows'])
})

test('readers that are lost are replaced while the graph changes', async (t) => {
  const threads: Worker[] = []
  const created = (w: Worker): void => void threads.push(w)
  process.on('worker', created)
  t.after(() => process.off('worker', created))
  const messages: string[] = []
  const engine = new Engine({ readers: 'auto', log: (level, m) => void (level !== 'info' && messages.push(m)) })
  t.after(() => engine.close())
  await run(engine, 'UNWIND range(1, 5000) AS i CREATE (:A {id: i})-[:R]->(:B {id: i})')
  let writing = true
  // Transactions that overlap: a relationship can be committed long after its id was given out.
  const writers = Array.from({ length: 12 }, async (_, w) => {
    for (let i = 0; writing; i++) {
      const tx = engine.begin()
      const step = (text: string): Promise<unknown> => engine.run(text, NONE, { tx }).pull(Infinity, () => {})
      await step(`MATCH (a:A {id: ${w * 100 + 1}}) CREATE (a)-[:NEW]->(:C {id: ${i}})-[:NEW]->(:C {id: ${-i}})`)
      for (let k = 0; k < (w * 7 + i) % 5; k++) await new Promise((r) => setImmediate(r))
      await step(`MATCH (a:A {id: ${w * 100 + 1}})-[r:NEW]->(c) WITH r, c ORDER BY c.id LIMIT ${i % 3} DETACH DELETE c`)
      if (i % 7 === 0) tx.rollback()
      else await engine.commit(tx)
      await new Promise((r) => setImmediate(r))
    }
  })
  try {
    for (let round = 0; round < 5; round++) {
      engine.readers!.start()
      await engine.readers!.started()
      assert.ok(engine.readers!.size > 0, messages.join('\n'))
      // A statement whose thread ends before it has returned a row starts again on the main thread.
      const text = 'UNWIND range(1, 300000) AS i WITH i WHERE i % 2 = 0 RETURN count(*) AS n'
      const c = engine.compile(text)
      if (c.k === 'query') c.plan.heavy = true
      const rows: unknown[] = []
      const answer = engine.run(text, NONE).pull(Infinity, ([n]) => void rows.push(n), { format: { k: 'values' }, write: () => assert.fail('the thread was too quick') })
      await Promise.all(threads.splice(0).map((w) => w.terminate()))
      await answer
      assert.deepEqual(rows, [150000])
      assert.equal(engine.readers!.size, 0)
    }
  } finally {
    writing = false
    await Promise.all(writers)
  }
  engine.readers!.start()
  await engine.readers!.started()
  await same(engine, 'MATCH (n)-[r]->(m) RETURN n, r, m')
  await same(engine, 'MATCH (n) RETURN n')
})
