# Compatibility

The reference is Neo4j Community 2026.11 with Cypher 25, its default language.

## How it was checked

| Check | Result |
| --- | --- |
| openCypher TCK, 3,867 scenarios with outlines expanded | 3,862 match the TCK. The other five follow Neo4j Community behavior and are listed in `test/tck/run.ts`. |
| Random statements on both, `test/compare/random.ts` | Four results differed across 4,000 reads and 1,365 writes. See the examples below. |
| Every function with many kinds of arguments, `test/compare/functions.ts` | More than 22,000 calls with the same answer; the rest differ in the error code, or answer where Neo4j refuses |
| Failing statements, `test/errors.test.ts` | Of 767, 642 give the same code, text, GQLSTATUS, cause and position. The rest fail as well, with a different text, status or position |
| Patterns for dates and durations, `test/patterns.test.ts` | 27,000 random patterns checked. Differences involve malformed inputs, such as extra text after a duration. |
| Official drivers for JavaScript, Python and Java (through `cypher-shell`), Neo4j Browser | The same scripts give the same output on both, apart from the texts named below |
| 32 kills with `SIGKILL` while writing | 70,962 confirmed transactions, none lost |

To report a compatibility difference, include the Cypher statement and the results from each engine.

## Cypher features

- Reading and writing: `MATCH`, `OPTIONAL MATCH`, `CREATE`, `INSERT`, `MERGE`, `SET`, `REMOVE`, `DELETE`, `FOREACH`, `UNWIND`, `FOR`, `LET`, `FILTER`, `WITH`, `RETURN`, `GROUP BY`, `UNION`, `NEXT`, `WHEN … THEN … ELSE`, `LOAD CSV`, `CALL { … }` also `IN TRANSACTIONS`, `EXISTS`, `COUNT` and `COLLECT { … }`.
- Patterns: label expressions, variable length, quantified path patterns, `SHORTEST k`, `ALL SHORTEST`, `shortestPath()`, `REPEATABLE ELEMENTS`, dynamic labels and types.
- Indexes: range, text, point, full-text, vector and lookup, with `SEARCH` and the `db.index.…` procedures. Constraints: unique, key, existence and type.
- Cypher 25 functions include temporal, spatial, vector and `coll.*` operations.
- Reading and writing dates, times and durations with a pattern: `format(d, 'dd.MM.yyyy')`, `date('03.02.2026', 'dd.MM.yyyy')`.
- `EXPLAIN`, `PROFILE`, notifications, counters, GQLSTATUS codes with their causes and positions, positions in error messages.
- Transactions are read committed, with locks and deadlock detection, as in Neo4j.

Existence, key and type constraints need Neo4j Enterprise; here they are always available.

## Porting a Neo4j application

- **Deployment.** Use one database per server or directory. Plan for a single process with full access for each user. Keep workloads requiring clusters, database aliases, roles, graph types, or change data capture on a suitable Neo4j deployment.
- **Procedures.** Use `defineProcedure` to implement custom logic in TypeScript when porting applications that use APOC, Graph Data Science or other plugins.
- **Values.** `uuid()` returns a string. Rewrite the comma form of `trim(BOTH 'x', s)` and convert fractional hexadecimal text before querying.
- **Queries.** Cypher 25 rules apply to every statement, including those with a `CYPHER 5` prefix.
- **Data transfer.** Export records from Neo4j and import them with `LOAD CSV` or the client. Server files, dumps and backups use a different format.

## Query semantics

These examples follow the documented Cypher rules where results vary between engines.

- In `MATCH (a)-[:R|S]-(b) CREATE (a)-[:S]->(:B)`, the match uses the graph as it stood before the later writes in the statement. Neo4j can also match relationships created by the same statement.
- `MATCH ()<-[:R]-(n) DETACH DELETE n` can leave nodes behind in Neo4j that the pattern matches.
- `RETURN DISTINCT … GROUP BY …` ignores `DISTINCT` in Neo4j.
- `COUNT { (n)-->() } <> 2.5` is false in Neo4j for two relationships, and comparing such a count with `true` fails.
- `rtrim('a', 'a')` is `'a'` in Neo4j, `coth` of a large number is `NaN`.

Small differences in what is accepted: type errors of operators can appear when the statement runs instead of before it, `INSERT (a:X:Y)`, `1f`, `rels(path)` and `SET a = r` are accepted, and the same column twice in `YIELD` of a `SHOW` command is refused.

Small differences in what is reported: plans have their own operators and estimates, lists of what a syntax error expected are shorter, and HTTP responses order their keys differently.

## Things to know

- **Subqueries in expressions** (`EXISTS`, `COUNT`, `COLLECT { … }` and pattern comprehensions) and sorting run to completion before other statements get a turn, except on a [reader thread](operations.md#long-queries). Use `CALL (x) { … }` for long subqueries.
- **Time zones** in patterns interpret `IST` as India Standard Time. Use an explicit regional name for Israel.
- **Regular expressions** use the package’s linear-time engine by default. Patterns with look-around, back references or `\b` use the JavaScript engine and can run for a long time. Restrict those patterns to trusted authors.
- **Vector search** is approximate above some thousand vectors, as in Neo4j. With a filter it compares all vectors that pass, which is exact but slower.
- **Integers** arrive as `number` up to 2^53 and `bigint` above it. Keep arithmetic and `SUM` within the 64-bit range. Overflow raises an error, as in Neo4j.
