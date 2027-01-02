# Running Neo4j Database in Node.js

[Quick start](../README.md) · [Cypher examples](#cypher-examples) · [Bolt client](#run-a-server) · [Deployment](#planning-a-deployment)

## Users and passwords

A new server has one user, `neo4j` with the password `neo4j`. It can do nothing until that password is changed: drivers and Neo4j Browser ask for a new one, or run

```sh
neo4j-ts set-password neo4j          # while the server is stopped; asks for the password
```

To choose the password before the first start, set `NEO4J_AUTH=neo4j/a-long-password`, or pass `auth` to `startServer`. Passwords need at least 8 characters. They are kept in `auth.json` in the data directory as salted scrypt hashes.

More users: `CREATE USER ada SET PASSWORD 'a-long-password' CHANGE NOT REQUIRED`, `ALTER USER`, `DROP USER`, `SHOW USERS`. There are no roles: **everyone who can sign in can read and change everything**, users included.

After three wrong passwords for a user, the address they came from has to wait five seconds.

## Network

By default a server listens on `127.0.0.1`, so only programs on the same machine reach it. `--host 0.0.0.0` opens it to the network. Then use TLS as well, because passwords otherwise travel unencrypted:

```sh
neo4j-ts server --host 0.0.0.0 --tls-cert cert.pem --tls-key key.pem --advertise graph.example.com:7687
```

Clients then use `neo4j+s://`, `bolt+s://` or `https://`. `--advertise` is the address that `neo4j://` drivers are told to connect to.

Without a password (`--no-auth`), only web pages opened from the same machine may use the server. Allow others with `--allow-origin https://app.example.com`.

| Port | Protocol | |
| --- | --- | --- |
| 7687 | Bolt | Protocol versions 4.0 to 4.4, 5.0 to 5.8 and 6.0; also over WebSocket, for browsers |
| 7474 | HTTP | `POST /db/{name}/query/v2` with implicit and explicit transactions, and the older `/db/{name}/tx` |

```sh
curl -u neo4j:a-long-password -H 'Content-Type: application/json' \
  http://localhost:7474/db/neo4j/query/v2 -d '{"statement": "RETURN $x AS x", "parameters": {"x": 1}}'
```

## Files

| File in the data directory | |
| --- | --- |
| `log-<n>.wal` | Every commit since the snapshot with the same number |
| `snapshot-<n>.db` | The whole graph at one moment |
| `auth.json` | Users of the server |
| `lock.sock` | Keeps two processes from opening the same directory |

A commit is confirmed when it is in the log and the disk has reported it as written. Commits that arrive together share one write. When the log is larger than 64 MB (`checkpointBytes`) and larger than the last snapshot, a new snapshot is written in the background while the database keeps working.

At startup the database loads the latest snapshot and replays the subsequent log. It removes a partial, unconfirmed transaction at the end of the log and emits a warning. For any other damage, startup stops and reports the file and position so you can investigate before proceeding.

With `fsync: false`, commits return before the disk flush completes. The data survives a process crash. A power outage can cost about the last second of writes. Use the default synchronization behavior when you need durable acknowledgement.

When the disk is full or fails, the transaction that was being written fails, and so does every later write until the database is opened again. Reading keeps working.

## Backups

While the database is open, from the process that has it open:

```ts
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from 'neo4j-database'

const dir = await mkdtemp(join(tmpdir(), 'graph-'))
const db = await openDatabase({ path: join(dir, 'data') })
await db.query('CREATE (:Person {name: "Ada"})')
await db.backup(join(dir, 'backup')) // other work goes on meanwhile
await db.close()

// A backup is a data directory. To restore it, open it, or put it in place of the old one.
const copy = await openDatabase({ path: join(dir, 'backup') })
console.log((await copy.query('MATCH (p:Person) RETURN p.name AS name')).rows)
// → [ { name: 'Ada' } ]
await copy.close()
```

`server.database.backup(…)` does the same in a program that calls `startServer`. From the command line, `neo4j-ts backup --data ./data ./copy` needs the server to be stopped.

## Memory

The whole graph is kept in memory. As a guide, one million nodes and four million relationships took 2.6 GB, and opening them took nine seconds. Node.js has a limit of its own, which is often 2 to 4 GB. Raise it with

```sh
NODE_OPTIONS=--max-old-space-size=16000 neo4j-ts server --data ./data
```

Before that limit is reached, statements that would need more fail with `Neo.TransientError.General.OutOfMemoryError`, and so does creating nodes and relationships when the graph fills nine tenths of it. Reading, deleting and all other statements go on. This works by watching the garbage collection, not by counting bytes: with a limit below 512 MB and several statements at once that are far too large, Node.js can still end the process. What was confirmed is safe then.

Each reader thread (below) keeps a copy of the graph. A server only starts them when half of the free memory is enough for all copies.

To load many rows, use `UNWIND $rows AS row …` with 1,000 to 10,000 rows for each statement, or `CALL (row) { … } IN TRANSACTIONS`.

## Long queries

Writing, and everything short, happens on one thread. A statement that only reads and turns out to take long moves to a reader thread, if there is one:

| `readers`, or `--readers` | |
| --- | --- |
| `auto`, the default of a server | Starts threads when long statements overlap, and ends them when they were not needed for five minutes |
| a number | Keeps that many from the start |
| `0`, the default of `openDatabase` | All statements take turns on the main thread |

These stay on the main thread: statements in a transaction that has already written, those that call procedures, read a file or use a vector or full-text index, and those that have already returned rows. When a reader thread fails, the statements on it start again on the main thread, and another thread takes its place.

Starting takes about as long as opening the database. Until then statements run as they would without readers.

## Looking inside

- `EXPLAIN` and `PROFILE` in front of a statement show its plan.
- `SHOW TRANSACTIONS` lists what is running, `TERMINATE TRANSACTION 'id'` stops it. `--timeout 30s` sets a limit for all.
- `SHOW INDEXES`, `SHOW CONSTRAINTS`, `SHOW FUNCTIONS`, `SHOW PROCEDURES`, `SHOW SETTINGS`.
- The option `log` receives messages about recovery, snapshots and disk errors. The command line prints them.

## Cypher examples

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

The client has the same methods as the embedded database, so code can move from one to the other. See [network settings](#network), [files](#files) and [backups](#backups).

## Command line

The package installs `neo4j`, `neo4j-ts` and `neo4j-typescript`. All three commands run the same CLI. Run `neo4j-ts --help` for options or `neo4j-ts --version` for the installed version.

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
- **Parallel reads.** One process handles writes on a single thread. Run long reads on [additional cores](operations.md#long-queries) and allow one copy of the graph per reader. Statements on the main thread take turns except during sorts and expression subqueries such as `COUNT { … }`.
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

`test/compare` holds the programs that compare this package with a running Neo4j instance. Use a disposable instance because the comparison replaces its data.

### Check ties across pages

Include equal sort keys on either side of a batch boundary. The ordering
fixtures check stable results across pages and verify that `LIMIT 1` uses
secondary keys before choosing the first tied row.

```sh
node --experimental-strip-types --test test/sort.test.ts
```
