# Neo4j Database - Query graphs with Cypher in Node.js or over Bolt

Keep a graph in memory or save it on disk. To share it with other applications, start the Bolt and HTTP server and connect with the built-in client or a Neo4j driver.

**Deployment:** Give each independent group its own database directory and server. Every signed-in user can read and change the entire graph and manage users. See the [deployment guide](docs/operations.md#planning-a-deployment).

Node.js 22.18+ · [`neo4j-database` on npm](https://www.npmjs.com/package/neo4j-database) · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/neo4j-typescript/blob/main/FEATURES.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notice](NOTICE)

<a id="install"></a>

## Quick start

Install the package to try an in-memory movie graph.

```sh
npm install neo4j-database
```

## Use it in your process

Save this as `example.mts` and run `node example.mts`. Two `ACTED_IN` relationships connect the actors to *The Matrix*. Each relationship stores the actor’s role.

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

The query sorts by actor name, putting Carrie-Anne Moss first. In the final line, `r` identifies a read query and `Trinity` is her role.

For a persistent graph, call `openDatabase({ path: "./data" })` and run the `CREATE` step once.

## Run a server

Before the first start, set `NEO4J_AUTH` to `neo4j/` followed by a password of at least eight characters. See [accounts and access](docs/operations.md#users-and-passwords) for user permissions.

Run `npx neo4j-ts server --data ./data`. Connect a driver to `bolt://localhost:7687` or use the HTTP API on port 7474.

## Bound transaction retries and statement time

Use `maxRetryMs` to bound new attempts and pass a shared `AbortSignal` for a deadline across statements. [Transaction examples](docs/operations.md#transactions) · [Timeouts](docs/operations.md#bound-transaction-retries-and-statement-time) · [Cypher compatibility](docs/compatibility.md)

This independent project uses the Neo4j and Cypher trademarks of Neo4j, Inc. The [notice](NOTICE) credits the openCypher test suite.
