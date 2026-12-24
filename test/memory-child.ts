/** Statements that need more memory than there is, on both kinds of threads. Started by `readers.test.ts`. */
import { type Neo4jError, openDatabase } from '../src/index.ts'

const db = await openDatabase({ readers: 1, log: () => {} })
await db.engine.readers!.started()
await db.query('UNWIND range(1, 50) AS i CREATE (:A {id: i})')
const answer = (p: Promise<{ rows: unknown[] }>): Promise<string> => p.then(({ rows }) => `${rows.length} rows`, (e: Neo4jError) => e.code)
const onReader = (q: string): Promise<{ rows: unknown[] }> => {
  const c = db.engine.compile(q)
  if (c.k === 'query') c.plan.heavy = true
  return db.query(q)
}
const all = 'UNWIND range(1, 30000000) AS i'
console.log('reader:', await answer(onReader(`${all} WITH collect(toString(i)) AS l RETURN size(l) AS n`)))
for (const q of [
  `${all} WITH collect(toString(i)) AS l RETURN size(l) AS n`,
  `${all} RETURN DISTINCT toString(i) AS s`,
  `${all} RETURN toString(i) AS s, count(*) AS c ORDER BY c LIMIT 1`,
  `${all} WITH toString(i) AS s ORDER BY s RETURN collect(s)[0] AS s`,
  `${all} CREATE (:B {i: i})`,
  'RETURN size([x IN range(1, 30000000) | toString(x)]) AS n',
  'UNWIND range(1, 30000) AS i WITH collect(range(1, 100000)) AS l RETURN size(l) AS n',
  'RETURN size(reduce(l = [1], i IN range(1, 30) | l + l)) AS n',
]) console.log('main:', await answer(db.query(q)))
// Many commits, none of them large, until the graph is.
let made = -1000, last = ''
do {
  made += 1000
  last = await answer(db.query('UNWIND range(1, 1000) AS i CREATE (:C {i: i, text: toString(i)})'))
} while (last === '0 rows')
console.log('full:', last)
console.log('all there:', (await db.query('MATCH (c:C) RETURN count(c.text) AS n')).rows[0]!['n'] === made)
console.log('delete:', await answer(db.query('MATCH (c:C) WHERE c.i < 10 DETACH DELETE c')))
console.log('reader:', await answer(onReader('MATCH (n:A) RETURN n')))
await db.close()
