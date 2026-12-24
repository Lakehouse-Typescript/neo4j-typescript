# Compatibility

The reference is Neo4j Community 2026.11 with Cypher 25, its default language.

## How it was checked

| Check | Result |
| --- | --- |
| openCypher TCK, 3,867 scenarios with outlines expanded | All pass except five, in which Neo4j does not follow the TCK either; there this package does what Neo4j does. They are listed in `test/tck/run.ts` |
| Random statements on both, `test/compare/random.ts` | Of the last 4,000 that read and 1,365 that write, 4 differ. All are oddities of Neo4j, see below |
| Every function with many kinds of arguments, `test/compare/functions.ts` | More than 22,000 calls with the same answer; the rest differ in the error code, or answer where Neo4j refuses |
| Failing statements, `test/errors.test.ts` | Of 767, 642 give the same code, text, GQLSTATUS, cause and position. The rest fail as well, with a different text, status or position |
| Patterns for dates and durations, `test/patterns.test.ts` | Of 27,000 random ones, those that differ make no sense, such as a duration with text left over, which Neo4j ignores |
| Official drivers for JavaScript, Python and Java (through `cypher-shell`), Neo4j Browser | The same scripts give the same output on both, apart from the texts named below |
| 32 kills with `SIGKILL` while writing | 70,962 confirmed transactions, none lost |

These checks cannot prove that nothing differs. If something does, please report the statement.

## What is there

- Reading and writing: `MATCH`, `OPTIONAL MATCH`, `CREATE`, `INSERT`, `MERGE`, `SET`, `REMOVE`, `DELETE`, `FOREACH`, `UNWIND`, `FOR`, `LET`, `FILTER`, `WITH`, `RETURN`, `GROUP BY`, `UNION`, `NEXT`, `WHEN … THEN … ELSE`, `LOAD CSV`, `CALL { … }` also `IN TRANSACTIONS`, `EXISTS`, `COUNT` and `COLLECT { … }`.
- Patterns: label expressions, variable length, quantified path patterns, `SHORTEST k`, `ALL SHORTEST`, `shortestPath()`, `REPEATABLE ELEMENTS`, dynamic labels and types.
- Indexes: range, text, point, full-text, vector and lookup, with `SEARCH` and the `db.index.…` procedures. Constraints: unique, key, existence and type.
- All functions of Cypher 25 except those named below, among them temporal, spatial, vector and `coll.*`.
- Reading and writing dates, times and durations with a pattern: `format(d, 'dd.MM.yyyy')`, `date('03.02.2026', 'dd.MM.yyyy')`.
- `EXPLAIN`, `PROFILE`, notifications, counters, GQLSTATUS codes with their causes and positions, positions in error messages.
- Transactions are read committed, with locks and deadlock detection, as in Neo4j.

Existence, key and type constraints need Neo4j Enterprise; here they are always available.

## What is missing

- Several databases, aliases, roles and privileges, graph types, clusters, change data capture and other Enterprise features.
- APOC, Graph Data Science and other plugins. Write procedures in TypeScript with `defineProcedure`.
- The `UUID` type. `uuid()` returns a string.
- `trim(BOTH 'x', s)` with a comma, hexadecimal numbers with a fraction in text.
- The rules of Cypher 5. A statement that begins with `CYPHER 5` runs with those of Cypher 25.
- Opening the files, dumps and backups of Neo4j.

## What differs on purpose

Neo4j sometimes gives answers that contradict its own documentation. This package gives the documented answer:

- `MATCH (a)-[:R|S]-(b) CREATE (a)-[:S]->(:B)` can find the relationships that it has just created in Neo4j. Here a statement never sees its own later writes.
- `MATCH ()<-[:R]-(n) DETACH DELETE n` can leave nodes behind in Neo4j that the pattern matches.
- `RETURN DISTINCT … GROUP BY …` ignores `DISTINCT` in Neo4j.
- `COUNT { (n)-->() } <> 2.5` is false in Neo4j for two relationships, and comparing such a count with `true` fails.
- `rtrim('a', 'a')` is `'a'` in Neo4j, `coth` of a large number is `NaN`.

Small differences in what is accepted: type errors of operators can appear when the statement runs instead of before it, `INSERT (a:X:Y)`, `1f`, `rels(path)` and `SET a = r` are accepted, and the same column twice in `YIELD` of a `SHOW` command is refused.

Small differences in what is reported: plans have their own operators and estimates, lists of what a syntax error expected are shorter, and HTTP responses order their keys differently.

## Things to know

- **Subqueries in expressions** (`EXISTS`, `COUNT`, `COLLECT { … }` and pattern comprehensions) and sorting run to their end without giving other statements a turn, unless the statement has moved to a [reader thread](operations.md#long-queries). Use `CALL (x) { … }` for long ones.
- **`IST`** as the name of a time zone means India, not Israel, in patterns.
- **Regular expressions** run in linear time on an engine of this package. Those with look-around, back references or `\b` go to the engine of JavaScript, where an unfortunate pattern can take very long. Do not let strangers write such patterns.
- **Vector search** is approximate above some thousand vectors, as in Neo4j. With a filter it compares all vectors that pass, which is exact but slower.
- **Integers** arrive as `number` up to 2^53 and as `bigint` above. `SUM` and arithmetic fail on overflow of 64 bits, as in Neo4j.
