/**
 * Measures a server through the official driver, so that this one and Neo4j can be compared:
 *
 *   node scripts/bench.ts bolt://localhost:7687 neo4j password [people]
 *
 * It adds nodes with the label BenchPerson and removes them at the end.
 */
import neo4j from 'neo4j-driver'

const [url = 'bolt://localhost:7687', user = 'neo4j', password = 'neo4j', size = '50000'] = process.argv.slice(2)
const people = Number(size), known = people * 10
const driver = neo4j.driver(url, neo4j.auth.basic(user, password), { disableLosslessIntegers: true, maxConnectionPoolSize: 32 })
const run = async (q: string, p: object = {}): Promise<Record<string, unknown>[]> => {
  const s = driver.session()
  try {
    return (await s.run(q, p)).records.map((r) => r.toObject())
  } finally {
    await s.close()
  }
}
let seed = 42
const random = (n: number): number => (seed = (seed * 48271) % 2147483647) % n
const result: Record<string, number> = {}
const check: Record<string, unknown> = {}

/** Runs something for a while, after a warm-up, and keeps the mean time in milliseconds. */
async function timed(name: string, work: () => Promise<unknown>, { ms = 1200, warm = 400, per = 1 } = {}): Promise<void> {
  for (const end = performance.now() + warm; performance.now() < end; ) await work()
  let n = 0
  const began = performance.now()
  while (n < 3 || performance.now() - began < ms) {
    check[name] = await work()
    n++
  }
  result[name] = (performance.now() - began) / n / per
}
async function once(name: string, work: () => Promise<unknown>): Promise<void> {
  const began = performance.now()
  await work()
  result[name] = performance.now() - began
}

await run('MATCH (n:BenchPerson) CALL (n) { DETACH DELETE n } IN TRANSACTIONS OF 20000 ROWS')
await run('CREATE INDEX bench_id IF NOT EXISTS FOR (n:BenchPerson) ON (n.id)')
await run('CALL db.awaitIndexes()')
await once('load nodes', async () => {
  for (let at = 0; at < people; at += 10_000) {
    const rows = Array.from({ length: Math.min(10_000, people - at) }, (_, i) => ({ id: at + i, name: `person ${at + i}`, age: 18 + random(60), city: `city ${random(100)}` }))
    await run('UNWIND $rows AS r CREATE (n:BenchPerson) SET n = r', { rows })
  }
})
await once('load relationships', async () => {
  for (let at = 0; at < known; at += 20_000) {
    const rows = Array.from({ length: 20_000 }, () => [random(people), random(people)])
    await run('UNWIND $rows AS r MATCH (a:BenchPerson {id: r[0]}), (b:BenchPerson {id: r[1]}) CREATE (a)-[:BENCH_KNOWS {since: 2000 + r[0] % 20}]->(b)', { rows })
  }
})
const id = (): number => random(people)
await timed('find one by index', () => run('MATCH (n:BenchPerson {id: $id}) RETURN n.name AS name', { id: id() }))
await timed('find one by index, 32 at a time', () => Promise.all(Array.from({ length: 320 }, () => run('MATCH (n:BenchPerson {id: $id}) RETURN n.name AS name', { id: id() }))), { per: 320 })
await timed('friends of friends', () => run('MATCH (n:BenchPerson {id: $id})-[:BENCH_KNOWS]->()-[:BENCH_KNOWS]->(f) RETURN count(DISTINCT f) AS c', { id: id() }))
await timed('three steps away', () => run('MATCH (n:BenchPerson {id: $id})-[:BENCH_KNOWS*3]->(f) RETURN count(f) AS c', { id: id() }))
await timed('shortest path', () => run('MATCH (a:BenchPerson {id: $a}), (b:BenchPerson {id: $b}) MATCH p = shortestPath((a)-[:BENCH_KNOWS*..8]->(b)) RETURN length(p) AS l', { a: id(), b: id() }))
await timed('group all by city', () => run('MATCH (n:BenchPerson) RETURN n.city AS city, count(*) AS c, avg(n.age) AS age ORDER BY c DESC, city LIMIT 5'))
await timed('filter without index', () => run("MATCH (n:BenchPerson) WHERE n.name ENDS WITH '77' AND n.age > 40 RETURN count(*) AS c"))
await timed('ten oldest', () => run('MATCH (n:BenchPerson) RETURN n.id AS id ORDER BY n.age DESC, n.id LIMIT 10'))
await timed('all pairs that know each other', () => run('MATCH (a:BenchPerson)-[:BENCH_KNOWS]->(b)-[:BENCH_KNOWS]->(a) WHERE a.id < b.id RETURN count(*) AS c'))
await timed('read 20,000 nodes', () => run('MATCH (n:BenchPerson) RETURN n LIMIT 20000').then((r) => r.length))
let next = people
await timed('create one', () => run('CREATE (n:BenchPerson {id: $id, name: $name})', { id: next++, name: 'new' }))
await timed('create one, 32 at a time', () => Promise.all(Array.from({ length: 320 }, () => run('CREATE (n:BenchPerson {id: $id, name: $name})', { id: next++, name: 'new' }))), { per: 320 })
await timed('update one', () => run('MATCH (n:BenchPerson {id: $id}) SET n.age = n.age + 1', { id: id() }))
await once('delete everything', () => run('MATCH (n:BenchPerson) CALL (n) { DETACH DELETE n } IN TRANSACTIONS OF 20000 ROWS'))
await run('DROP INDEX bench_id')
await driver.close()
delete check['create one'], delete check['create one, 32 at a time'], delete check['update one'], delete check['find one by index, 32 at a time']
console.log(JSON.stringify({ result, check: Object.fromEntries(['group all by city', 'filter without index', 'ten oldest', 'all pairs that know each other', 'read 20,000 nodes'].map((k) => [k, check[k]])) }))
