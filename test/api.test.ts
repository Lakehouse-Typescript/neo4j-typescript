import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { CypherDate, DateTime, defineProcedure, Duration, float, ident, Neo4jError, Node, Path, Point, Relationship, vector } from '../src/index.ts'
import { fails, open, tempDir } from './helpers.ts'

test('values go in and come out', async (t) => {
  const db = await open(t)
  const at = new Date('2024-02-29T12:30:00.123Z')
  const { rows } = await db.query('RETURN $a AS a, $b AS b, $c AS c, $d AS d, $e AS e, $f AS f, $g AS g, $h AS h', { a: 1, b: float(1), c: 2n ** 60n, d: at, e: new Map([['k', [1, null]]]), f: Uint8Array.of(1, 255), g: vector([1, 2]), h: { nested: { x: true, gone: undefined } } })
  const r = rows[0]!
  assert.deepEqual([r['a'], r['b'], r['c'], r['e'], r['f'], r['h']], [1, 1, 2n ** 60n, { k: [1, null] }, Uint8Array.of(1, 255), { nested: { x: true } }])
  assert.ok(r['d'] instanceof DateTime)
  assert.equal((r['d'] as DateTime).toDate().getTime(), at.getTime())
  assert.deepEqual((await db.query('RETURN valueType($a) AS a, valueType($b) AS b, valueType(1.0) AS c', { a: 1, b: float(1) })).rows, [{ a: 'INTEGER NOT NULL', b: 'FLOAT NOT NULL', c: 'FLOAT NOT NULL' }])
  const own = (await db.query('RETURN date("2024-02-29") AS d, duration({days: 1}) AS p, point({x: 1, y: 2}) AS q')).rows[0]!
  assert.ok(own['d'] instanceof CypherDate && own['p'] instanceof Duration && own['q'] instanceof Point)
  assert.deepEqual((await db.query('RETURN $d + $p AS x', { d: own['d'], p: own['p'] })).rows.map((x) => String(x['x'])), ['2024-03-01'])
  const g = (await db.query('CREATE p = (:A {n: 1})-[:R]->(b:B) RETURN p, b')).rows[0]!
  assert.ok(g['p'] instanceof Path && g['b'] instanceof Node && (g['p'] as Path).relationships[0] instanceof Relationship)
  for (const bad of [undefined, () => 1, Symbol('x'), 2n ** 70n, g['b'], new Date(Number.NaN)]) await assert.rejects(db.query('RETURN $x', { x: bad }), Neo4jError)
  const loop: Record<string, unknown> = {}
  loop['self'] = loop
  await assert.rejects(db.query('RETURN $loop', { loop }), Neo4jError)
  assert.deepEqual((await db.query('RETURN {__proto__: 1, constructor: 2} AS m')).rows.map((x) => Object.keys(x['m'] as object)), [['__proto__', 'constructor']])
})

test('streams and tagged queries', async (t) => {
  const db = await open(t)
  const stream = db.stream<{ i: number }>('UNWIND range(1, 1000000000) AS i RETURN i')
  let n = 0
  for await (const { i } of stream) if (i === 5000) break; else n++
  assert.equal(n, 4999)
  assert.equal((await stream.summary).kind, 'r')
  const short = db.stream('UNWIND [1, 2] AS x RETURN x')
  for await (const _ of short) break
  assert.equal((await short.summary).kind, 'r')
  const interrupted = db.stream('UNWIND [1, 0] AS x RETURN 1 / x AS y')
  for await (const _ of interrupted) break
  await assert.rejects(interrupted.summary, { code: 'Neo.ClientError.Statement.ArithmeticError' })
  const bad = db.stream('UNWIND [1, 0] AS x RETURN 1 / x AS y')
  const seen: unknown[] = []
  await assert.rejects(async () => {
    for await (const r of bad) seen.push(r)
  }, { code: 'Neo.ClientError.Statement.ArithmeticError' })
  await assert.rejects(bad.summary, { code: 'Neo.ClientError.Statement.ArithmeticError' })
  assert.deepEqual(seen, [{ y: 1 }])
  const label = 'Odd `name`', text = "'; MATCH (n) DETACH DELETE n //"
  await db.cypher`CREATE (:${ident(label)} {v: ${text}})`
  assert.deepEqual(await db.cypher`MATCH (n:${ident(label)}) WHERE n.v = ${text} RETURN labels(n) AS l, n.v AS v`, [{ l: [label], v: text }])
  // Writes happen even if nobody reads the rows.
  for await (const _ of db.stream('UNWIND range(1, 100) AS i CREATE (n:S {i: i}) RETURN n')) break
  assert.deepEqual(await db.cypher`MATCH (n:S) RETURN count(*) AS c`, [{ c: 100 }])
})

test('custom procedures', async (t) => {
  const db = await open(t, {
    procedures: [
      defineProcedure({ name: 'text.words', args: { text: 'STRING' }, yields: { word: 'STRING', at: 'INTEGER' }, run: ({ text }) => String(text).split(' ').map((word, at) => ({ word, at })) }),
      defineProcedure({ name: 'fails', yields: { x: 'ANY' }, run: () => { throw new Error('on purpose') } }),
    ],
  })
  await db.query('CREATE (:D {t: "a b"}), (:D {t: "c"})')
  assert.deepEqual((await db.query('MATCH (d:D) CALL text.words(d.t) YIELD word, at WHERE at = 0 RETURN word ORDER BY word')).rows, [{ word: 'a' }, { word: 'c' }])
  assert.deepEqual((await db.query("CALL text.words('x y')")).rows, [{ word: 'x', at: 0 }, { word: 'y', at: 1 }])
  await fails(db.query('CALL text.words(1)'), 'Neo.ClientError.Statement.SyntaxError')
  await fails(db.query('CALL text.words()'), 'Neo.ClientError.Statement.SyntaxError')
  await fails(db.query('CALL fails()'), 'Neo.ClientError.Procedure.ProcedureCallFailed', /on purpose/)
  await fails(db.query('CALL nope()'), 'Neo.ClientError.Procedure.ProcedureNotFound')
  assert.deepEqual((await db.query("SHOW PROCEDURES YIELD name, signature WHERE name = 'text.words' RETURN signature")).rows, [{ signature: 'text.words(text :: STRING) :: (word :: STRING, at :: INTEGER)' }])
})

test('LOAD CSV', async (t) => {
  const dir = await tempDir(t)
  await writeFile(join(dir, 'people.csv'), '\ufeffname,age\r\n"Ada, Lady",36\n"say ""hi""\nthere",\n')
  await writeFile(join(dir, 'z.csv.gz'), gzipSync('a;b\n1;2\n'))
  await writeFile(join(dir, 'many.csv'), `id\n${Array.from({ length: 50_000 }, (_, i) => i).join('\n')}`)
  const web = http.createServer((_, res) => res.end('x\n1\n')).listen(0, '127.0.0.1')
  t.after(() => web.close())
  await new Promise((r) => web.once('listening', r))
  const url = `http://127.0.0.1:${(web.address() as AddressInfo).port}/f.csv`
  const db = await open(t, { importDir: dir })
  assert.deepEqual((await db.query("LOAD CSV WITH HEADERS FROM 'file:///people.csv' AS r RETURN r.name AS name, toInteger(r.age) AS age, linenumber() AS line")).rows, [{ name: 'Ada, Lady', age: 36, line: 2 }, { name: 'say "hi"\nthere', age: null, line: 3 }])
  assert.deepEqual((await db.query("LOAD CSV FROM 'file:///z.csv.gz' AS r FIELDTERMINATOR ';' RETURN r")).rows, [{ r: ['a', 'b'] }, { r: ['1', '2'] }])
  const s = await db.query("LOAD CSV WITH HEADERS FROM 'file:///many.csv' AS r CALL (r) { CREATE (:M {id: toInteger(r.id)}) } IN TRANSACTIONS OF 7000 ROWS")
  assert.equal(s.summary.counters.nodesCreated, 50_000)
  assert.deepEqual((await db.query('MATCH (m:M) RETURN sum(m.id) AS s')).rows, [{ s: 1249975000 }])
  for (const bad of ['file:///../../etc/passwd', 'file:///%2e%2e/%2e%2e/etc/passwd', 'file:///none.csv', url, 'ftp://x/y', 'nonsense']) await fails(db.query('LOAD CSV FROM $u AS r RETURN r', { u: bad }), 'Neo.ClientError.Statement.ExternalResourceFailed')
  await fails((await open(t)).query("LOAD CSV FROM 'file:///people.csv' AS r RETURN r"), 'Neo.ClientError.Statement.ExternalResourceFailed')
  assert.deepEqual((await (await open(t, { allowCsvFromUrls: true })).query('LOAD CSV WITH HEADERS FROM $u AS r RETURN r.x AS x', { u: url })).rows, [{ x: '1' }])
})

test('plans', async (t) => {
  const db = await open(t)
  await db.query('UNWIND range(1, 100) AS i CREATE (:N {i: i})')
  await db.query('CREATE INDEX n_i FOR (n:N) ON (n.i)')
  await db.query('CALL db.awaitIndexes()')
  const explain = await db.query('EXPLAIN MATCH (n:N) WHERE n.i = 5 CREATE (:X)')
  assert.deepEqual([explain.rows, explain.summary.plan?.operator, explain.summary.counters.nodesCreated], [[], 'ProduceResults', 0])
  const { plan } = (await db.query('PROFILE MATCH (n:N) WHERE n.i > 90 RETURN n.i AS i')).summary
  const all: string[] = []
  const walk = (p: NonNullable<typeof plan>): void => {
    all.push(`${p.operator}:${p.rows}`)
    p.children.forEach(walk)
  }
  walk(plan!)
  assert.ok(all.includes('NodeIndexSeekByRange:10') || all.includes('NodeIndexSeek:10'), all.join())
  assert.equal((await db.query('RETURN 1')).summary.plan, null)
})

test('warnings', async (t) => {
  const db = await open(t)
  await db.query('CREATE (:A {x: 1})')
  const codes = async (q: string): Promise<string[]> => (await db.query(q)).summary.notifications.map((n) => `${n.gqlStatus}@${n.position?.column}`)
  assert.deepEqual(await codes('MATCH (a:A) RETURN a.x'), [])
  assert.deepEqual(await codes('MATCH (a:Nope) RETURN a'), ['01N50@10'])
  assert.deepEqual(await codes('MATCH (a:A)-[:NOPE]->() RETURN a'), ['01N51@15'])
  assert.deepEqual(await codes('MATCH (a:A) RETURN a.nope'), ['01N52@22'])
  assert.deepEqual(await codes('MATCH (a:A), (b:A) RETURN count(*)'), ['03N90@1'])
  assert.deepEqual(await codes('CREATE (:New {y: 1})'), [])
})
