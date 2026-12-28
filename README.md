# Neo4j Database — Cypher graph queries in TypeScript and Node.js

Embed a graph in memory or on disk, run parameterized Cypher queries and serve results over Bolt or HTTP. Use the built-in client or connect a Neo4j driver.

Node.js 22.18+ · [`neo4j-database` on npm](https://www.npmjs.com/package/neo4j-database) · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/neo4j-typescript/blob/main/FEATURES.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notice](NOTICE)

<a id="install"></a>

## Quick start

```sh
npm install neo4j-database
```

## Use it in your process

Save this as `example.mts` and run `node example.mts`. The query finds the cast of The Matrix, sorts by name and prints `r Trinity` on the last line.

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

For a persistent graph, call `openDatabase({ path: "./data" })` and run the `CREATE` step once.

## Run a server

Set `NEO4J_AUTH` to `neo4j/` followed by your password, then run `npx neo4j-ts server --data ./data`. Connect to `bolt://localhost:7687` or use the HTTP API on port 7474. See [accounts and access](docs/operations.md#users-and-passwords).

## Bound transaction retries and statement time

Use `maxRetryMs` to bound new attempts and pass a shared `AbortSignal` for a deadline across statements. [Transaction examples](docs/operations.md#transactions) · [Timeouts](docs/operations.md#bound-transaction-retries-and-statement-time) · [Cypher compatibility](docs/compatibility.md)

This independent project uses the Neo4j and Cypher trademarks of Neo4j, Inc. The [notice](NOTICE) credits the openCypher test suite.
