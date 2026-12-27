# Neo4j Database — Cypher graph queries in Node.js

Run Cypher queries in a TypeScript graph database embedded in Node.js or served over Bolt and HTTP. Connect with existing Neo4j drivers and tools, or use the built-in typed client. The database has zero runtime dependencies.

Node.js 22.18.0+ · [npm](https://www.npmjs.com/package/neo4j-database) · [Ecosystem][lh-hub]

[Quick start](#install) · [Features](https://github.com/Lakehouse-Typescript/neo4j-typescript/blob/main/FEATURES.md) · [Embedded](#use-it-in-your-process) · [Server](#run-a-server) · [Development](#development) · [License](#license)

- Use `openDatabase()` for an embedded graph in memory. Supply a directory for a write-ahead log and crash recovery.
- Serve the graph over Bolt or HTTP. Driver checks cover JavaScript, Python, Java, `cypher-shell` and Neo4j Browser.
- Connect to either this server or Neo4j with the typed client and connection pool.
- Run `neo4j-ts` with `server`, `query`, `shell` or `backup` from your terminal.

Answers are checked against the [openCypher TCK](https://github.com/opencypher/openCypher/tree/main/tck) and side by side with Neo4j Community 2026.11. See [Cypher features and compatibility results](docs/compatibility.md).

This project is independently maintained and unaffiliated with Neo4j, Inc. "Neo4j" and "Cypher" are trademarks of Neo4j, Inc. Choose Neo4j for clustering, roles or a support contract.

## Install

Use Node.js 22.18 or later.

```sh
npm install neo4j-database
```

## Use it in your process

Save this as `example.mts` and run `node --experimental-strip-types example.mts`.
The in-memory example creates a movie, two actors and their roles. The query
uses a `$title` parameter and sorts by actor name. Look for `r Trinity` on the
last line. To keep the graph between runs, use `openDatabase({ path: './data' })`
and run the `CREATE` step once.

```ts
import { openDatabase } from 'neo4j-database'

const db = await openDatabase() // or { path: './data' } to keep the data

try {
  await db.query(`
    CREATE (keanu:Person {name: 'Keanu Reeves', born: 1964}),
           (carrie:Person {name: 'Carrie-Anne Moss', born: 1967}),
           (matrix:Movie {title: 'The Matrix', released: 1999}),
           (keanu)-[:ACTED_IN {role: 'Neo'}]->(matrix),
           (carrie)-[:ACTED_IN {role: 'Trinity'}]->(matrix)`)

  const { rows, summary } = await db.query<{ name: string; role: string }>(
    'MATCH (p:Person)-[r:ACTED_IN]->(:Movie {title: $title}) RETURN p.name AS name, r.role AS role ORDER BY name',
    { title: 'The Matrix' },
  )
  console.log(rows)
  // → [
  // →   { name: 'Carrie-Anne Moss', role: 'Trinity' },
  // →   { name: 'Keanu Reeves', role: 'Neo' }
  // → ]
  console.log(summary.kind, rows[0]?.role)
  // → r Trinity
} finally {
  await db.close()
}
```

Tagged queries keep values separate from the Cypher statement by binding them as parameters. Use `ident` to quote labels and property names.

```ts
import { ident, openDatabase } from 'neo4j-database'

const db = await openDatabase()
const label = 'Person', born = 1964
await db.cypher`CREATE (:${ident(label)} {name: ${"Robert'); DROP"}, born: ${born}})`
console.log(await db.cypher<{ name: string }>`MATCH (p:${ident(label)} {born: ${born}}) RETURN p.name AS name`)
// → [ { name: "Robert'); DROP" } ]
await db.close()
```

### Transactions

`transaction` commits when your function returns, rolls back when it throws, and runs it again after a deadlock.

```ts
import { Neo4jError, openDatabase } from 'neo4j-database'

const db = await openDatabase()
await db.query('CREATE (:Account {id: 1, balance: 100}), (:Account {id: 2, balance: 0})')

const transfer = (from: number, to: number, amount: number): Promise<void> =>
  db.transaction(async (tx) => {
    const { rows } = await tx.query<{ balance: number }>('MATCH (a:Account {id: $from}) SET a.balance = a.balance - $amount RETURN a.balance AS balance', { from, amount })
    if (rows[0]!.balance < 0) throw new Error('not enough money')
    await tx.query('MATCH (a:Account {id: $to}) SET a.balance = a.balance + $amount', { to, amount })
  })

await transfer(1, 2, 70)
await transfer(1, 2, 70).catch((e: Error) => console.log(e.message))
// → not enough money
console.log((await db.query('MATCH (a:Account) RETURN a.id AS id, a.balance AS balance ORDER BY id')).rows)
// → [ { id: 1, balance: 30 }, { id: 2, balance: 70 } ]

// Errors have the codes of Neo4j.
await db.query('CREATE CONSTRAINT FOR (a:Account) REQUIRE a.id IS UNIQUE')
await db.query('CREATE (:Account {id: 1})').catch((e: unknown) => {
  if (e instanceof Neo4jError) console.log(e.code, e.retryable)
})
// → Neo.ClientError.Schema.ConstraintValidationFailed false
await db.close()
```

`db.begin()` starts a transaction that you end yourself. Use `await using tx = await db.begin()` for automatic cleanup on Node.js 24, or compile with TypeScript for Node.js 22.

### Large results

`stream` computes rows as you read them. Leaving the loop ends the statement. Await `stream.summary` after the loop, including after `break`. It resolves with the statement summary or rejects with the query or cleanup error. Writes still complete when you stop reading rows.

```ts
import { openDatabase } from 'neo4j-database'

const db = await openDatabase()
try {
  let sum = 0
  const stream = db.stream<{ n: number }>('UNWIND range(1, 1000000000) AS n RETURN n')
  for await (const { n } of stream) {
    sum += n
    if (n === 1000) break
  }
  console.log(sum)
  // → 500500
  console.log((await stream.summary).kind)
  // → r
} finally {
  await db.close()
}
```

Pass `{ timeout: 500 }` as the third argument of `query` or `stream` for a
500 ms deadline. Pass `{ signal }` to cancel from the caller. If a statement exceeds the available memory,
the engine returns `Neo.TransientError.General.OutOfMemoryError` and keeps
the process running.

### Several cores

With `openDatabase({ readers: 4 })`, long statements that only read run on four threads next to the main one. Each thread keeps a **copy of the graph**, so this needs five times the memory. The answers are the same: a statement always sees every commit that was confirmed before it began.

A server does this by itself. When long statements overlap it starts as many threads as there are cores and free memory for, and ends them after five minutes without work. `--readers 0` turns this off, `--readers 4` keeps four.

### Values

| Cypher | JavaScript, as a result | Accepted as a parameter |
| --- | --- | --- |
| `INTEGER` | `number`, or `bigint` above 2^53 | whole `number`, `bigint` |
| `FLOAT` | `number` | `number` with a fraction; `float(1)` for a whole one |
| `STRING`, `BOOLEAN`, `null` | the same | the same; `undefined` counts as `null` |
| `LIST`, `MAP` | array, plain object | array, typed array, plain object, `Map` |
| `NODE`, `RELATIONSHIP`, `PATH` | `Node`, `Relationship`, `Path` | Pass an `elementId` |
| `DATE`, `ZONED DATETIME`, … | `CypherDate`, `DateTime`, `LocalDateTime`, `Time`, `LocalTime`, `Duration` | the same, and `Date` |
| `POINT`, `VECTOR` | `Point`, `Vector` | the same; `vector([…], 'FLOAT32')` |

```ts
import { CypherDate, float, type Node, openDatabase } from 'neo4j-database'

const db = await openDatabase()
const [row] = await db.cypher<{ e: Node<{ day: CypherDate; price: number }>; big: bigint; type: string }>`
  CREATE (e:Event {day: ${CypherDate.of(2026, 12, 22)}, price: ${float(5)}})
  RETURN e, 9007199254740993 AS big, valueType(e.price) AS type`
console.log(row!.e.properties.day.toString(), row!.e.labels, row!.big, row!.type)
// → 2026-12-22 [ 'Event' ] 9007199254740993n FLOAT NOT NULL
await db.close()
```

### Vector and full-text search

```ts
import { openDatabase } from 'neo4j-database'

const db = await openDatabase()
await db.query(`CREATE VECTOR INDEX moviePlots FOR (m:Movie) ON (m.embedding) WITH [m.year]
                OPTIONS {indexConfig: {\`vector.dimensions\`: 3}}`)
await db.query('CREATE FULLTEXT INDEX movieText FOR (m:Movie) ON EACH [m.title]')
await db.query('UNWIND $movies AS m CREATE (n:Movie) SET n = m', {
  movies: [
    { title: 'Alien', year: 1979, embedding: [0.9, 0.1, 0.2] },
    { title: 'Aliens', year: 1986, embedding: [0.8, 0.2, 0.3] },
    { title: 'Notting Hill', year: 1999, embedding: [0.1, 0.9, 0.4] },
  ],
})

const similar = await db.query(`
  MATCH (m:Movie)
  SEARCH m IN (VECTOR INDEX moviePlots FOR $query WHERE m.year > 1980 LIMIT 1) SCORE AS score
  RETURN m.title AS title, round(score, 2) AS score`, { query: [1, 0, 0.1] })
console.log(similar.rows)
// → [ { title: 'Aliens', score: 0.97 } ]

const found = await db.query(`
  MATCH (m) SEARCH m IN (FULLTEXT INDEX movieText FOR 'alien~' LIMIT 10) SCORE AS score
  RETURN collect(m.title) AS titles`)
console.log(found.rows)
// → [ { titles: [ 'Alien', 'Aliens' ] } ]
await db.close()
```

### Your own procedures

```ts
import { defineProcedure, openDatabase } from 'neo4j-database'

const words = defineProcedure({
  name: 'text.words',
  args: { text: 'STRING' },
  yields: { word: 'STRING' },
  run: ({ text }) => String(text).split(/\s+/).map((word) => ({ word })),
})
const db = await openDatabase({ procedures: [words] })
console.log((await db.query("CALL text.words('graphs are everywhere') YIELD word RETURN count(word) AS n")).rows)
// → [ { n: 3 } ]
await db.close()
```

## Run a server

```sh
NEO4J_AUTH=neo4j/a-long-password npx neo4j-ts server --data ./data
```

Any Neo4j driver can now connect to `bolt://localhost:7687` or `neo4j://localhost:7687`. The HTTP API is on port 7474.

The same from code, with the client of this package:

```ts
import { connect } from 'neo4j-database/client'
import { startServer } from 'neo4j-database/server'

const server = await startServer({ boltPort: 0, httpPort: false, auth: { password: 'a-long-password' } })
const db = await connect(server.boltUrl, { auth: { username: 'neo4j', password: 'a-long-password' } })
await db.query('CREATE (:Person {name: $name})', { name: 'Ada' })
console.log((await db.query('MATCH (p:Person) RETURN p.name AS name')).rows)
// → [ { name: 'Ada' } ]
await db.close()
await server.close()
```

The client has the same methods as the embedded database, so code can move from one to the other. Security, TLS, backups and files are described in [docs/operations.md](docs/operations.md).

## Command line

```sh
neo4j-ts server --memory --no-auth                       # try something out
neo4j-ts query 'MATCH (n) RETURN count(n) AS n'          # asks the server
neo4j-ts query --data ./data --format json -f report.cypher
neo4j-ts shell
neo4j-ts backup --data ./data ./backup-2026-12-22
```

## Speed

Measured with `scripts/bench.ts`: 50,000 people and 500,000 relationships, both servers on the same 4-core machine, writing to disk before each commit is confirmed, through the official JavaScript driver. The better of two runs, in milliseconds; lower is better. Your numbers will differ.

| | This package | Neo4j Community 2026.11 |
| --- | ---: | ---: |
| Load 50,000 nodes | 386 | 596 |
| Load 500,000 relationships | 4,500 | 11,386 |
| Find a node by index | 0.30 | 1.19 |
| The same, 32 at a time, per query | 0.09 | 0.15 |
| Friends of friends | 0.34 | 0.72 |
| Three steps away | 1.11 | 1.25 |
| Shortest path | 0.82 | 1.15 |
| Group 50,000 nodes by city | 6.8 | 20.1 |
| Filter 50,000 nodes without an index | 3.6 | 11.0 |
| Ten oldest of 50,000 | 7.3 | 14.2 |
| All pairs that know each other | 650 | **355** |
| Read 20,000 nodes | 80 | 91 |
| Create one node | 0.82 | 1.40 |
| Create 32 at a time, per node | 0.11 | 0.19 |
| Update one node | 0.76 | 0.93 |
| Delete everything | 1,935 | 4,487 |

Long queries at the same time, and short ones beside them, measured with `scripts/parallel.ts` over 30,000 two-step paths:

| | Without reader threads | With four | Neo4j |
| --- | ---: | ---: | ---: |
| Long queries per second, one at a time | 18 | 20 | 12 |
| The same, eight at a time | 19 | 75 | 49 |
| Find a node beside four long queries, in ms | 32.5 | 0.12 | 0.49 |

Neo4j can also use several cores for one query, in its Enterprise edition. Here one query uses one core.

## Planning a deployment

- **Memory.** Size the heap for the full graph. Allow about 215 bytes per node with three properties and 210 per relationship. To increase the heap, set `NODE_OPTIONS=--max-old-space-size=16000`.
- **Parallel reads.** One process handles writes on a single thread. Run long reads on [additional cores](docs/operations.md#long-queries) and allow one copy of the graph per reader. Statements on the main thread take turns except during sorts and expression subqueries such as `COUNT { … }`.
- **Access.** Use one database per directory or server. Every user has full access. Choose Neo4j Enterprise for clustering, replicas, or role-based permissions.
- **Data exchange.** This database uses its own file format. Move data from Neo4j through `LOAD CSV` or the client API.

## Bound transaction retries and statement time

```js
async function loadCount(db) {
  const signal = AbortSignal.timeout(2000);
  return db.transaction(async (tx) => {
    const result = await tx.query("MATCH (n) RETURN count(n) AS total", {}, { signal });
    return result.rows[0];
  }, { maxRetryMs: 750, signal });
}
```

`maxRetryMs` controls whether another attempt can start after a retryable
failure. The current statement can run longer. Sharing the same signal with
each statement and the transaction gives all attempts one deadline. An
aborted statement rejects with the signal reason. The transaction attempts
a rollback and propagates cancellation. Keep external effects after commit
because the callback can run more than once.

## Handle errors

Import `Neo4jError` and `isNeo4jError` from `neo4j-database` or
`neo4j-database/errors`. Use `isNeo4jError(error,
'Neo.ClientError.Statement.SyntaxError')` to narrow a caught value and its
`code` in TypeScript. The guard checks the error class and the exact code.

## Development

```sh
npm test             # needs no build
npm run typecheck
```

`test/compare` holds the programs that compare this package with a running Neo4j. Start one that you can afford to lose; they delete its data.

### Check ties across pages

Include equal sort keys on either side of a batch boundary. The ordering
fixtures check stable results across pages and verify that `LIMIT 1` uses
secondary keys before choosing the first tied row.

```sh
node --experimental-strip-types --test test/sort.test.ts
```

## License

[Apache License 2.0](LICENSE). The test suite in `test/tck/features` comes from openCypher, see [NOTICE](NOTICE).

[lh-hub]: https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs
