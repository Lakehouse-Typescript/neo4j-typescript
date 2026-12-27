# Running it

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
