// Writes transactions and reports each one after its commit, until it is killed.
import { openDatabase } from '../src/index.ts'

const db = await openDatabase({ path: process.argv[2]!, checkpointBytes: 40_000 })
await db.query('CREATE CONSTRAINT IF NOT EXISTS FOR (h:Head) REQUIRE h.i IS UNIQUE')
await db.query('MERGE (c:Counter) ON CREATE SET c.n = 0')
const { rows } = await db.query<{ n: number }>('MATCH (h:Head) RETURN coalesce(max(h.i), 0) AS n')
let next = rows[0]!.n
await Promise.all(Array.from({ length: 4 }, async () => {
  for (;;) {
    const i = ++next
    await db.transaction(async (tx) => {
      await tx.query('MATCH (c:Counter) SET c.n = c.n + 1')
      await tx.query('CREATE (h:Head {i: $i}) WITH h UNWIND [1, 2, 3] AS k CREATE (h)-[:HAS]->(:Part {v: h.i * k})', { i })
    })
    process.stdout.write(`${i}\n`)
  }
}))
