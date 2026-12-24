/**
 * Measures long queries at the same time, and short ones beside them, through the official driver:
 *
 *   node scripts/parallel.ts bolt://localhost:7687 neo4j password
 *
 * It adds nodes with the label BenchPair and removes them at the end.
 */
import neo4j from 'neo4j-driver'

const [url = 'bolt://localhost:7687', user = 'neo4j', password = 'neo4j'] = process.argv.slice(2)
const driver = neo4j.driver(url, neo4j.auth.basic(user, password), { disableLosslessIntegers: true })
const run = async (q: string, p: object = {}): Promise<Record<string, unknown>[]> => {
  const s = driver.session()
  try {
    return (await s.run(q, p)).records.map((r) => r.toObject())
  } finally {
    await s.close()
  }
}
await run('MATCH (n:BenchPair) DETACH DELETE n')
await run('CREATE INDEX bench_pair IF NOT EXISTS FOR (n:BenchPair) ON (n.id)')
await run('CALL db.awaitIndexes()')
await run('UNWIND range(0, 9999) AS i CREATE (:BenchPair {id: i, city: i % 100, age: i * 7 % 90})')
await run('UNWIND range(0, 99999) AS i MATCH (a:BenchPair {id: i % 10000}), (b:BenchPair {id: (i * 7919 + 13) % 10000}) CREATE (a)-[:KNOWS]->(b)')
const long = 'MATCH (a:BenchPair)-[:KNOWS]->()-[:KNOWS]->(c) WHERE a.age < 30 RETURN c.city AS city, count(*) AS n ORDER BY n DESC, city LIMIT 3'

/** Runs the long query `count` times at once until `stop` says so. Resolves to how often it ended per second. */
async function busy(count: number, stop: () => boolean): Promise<number> {
  const began = performance.now()
  let n = 0
  await Promise.all(Array.from({ length: count }, async () => {
    while (!stop()) {
      await run(long)
      n++
    }
  }))
  return (n / (performance.now() - began)) * 1000
}
const after = (ms: number): (() => boolean) => {
  const end = performance.now() + ms
  return () => performance.now() > end
}
await busy(8, after(4000))
for (const count of [1, 8]) console.log(`Long queries per second, ${count} at a time:`, (await busy(count, after(6000))).toFixed(1))
for (const beside of [0, 4]) {
  let done = false
  const others = busy(beside, () => done)
  await new Promise((r) => setTimeout(r, 1000))
  const times: number[] = []
  for (const stop = after(4000); !stop(); ) {
    const began = performance.now()
    await run('MATCH (n:BenchPair {id: $id}) RETURN n.age AS age', { id: times.length % 10_000 })
    times.push(performance.now() - began)
  }
  done = true
  await others
  times.sort((a, b) => a - b)
  console.log(`Finding one node with ${beside} long queries beside it, in ms: half below ${times[times.length >> 1]!.toFixed(2)}, 99% below ${times[Math.floor(times.length * 0.99)]!.toFixed(2)}`)
}
await run('MATCH (n:BenchPair) DETACH DELETE n')
await run('DROP INDEX bench_pair')
await driver.close()
