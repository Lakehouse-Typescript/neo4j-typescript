import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { appendFile, copyFile, cp, mkdir, open as openFile, readdir, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { inspect } from 'node:util'
import { DateTime, Duration, type EmbeddedDatabase, float, openDatabase, Point, vector } from '../src/index.ts'
import { fails, open, sleep, tempDir } from './helpers.ts'

const DAMAGED = 'Neo.DatabaseError.Database.UnableToStartDatabase'
/** Everything in a graph, in a form that can be compared. */
async function dump(db: EmbeddedDatabase): Promise<unknown> {
  const nodes = await db.query('MATCH (n) RETURN elementId(n) AS id, labels(n) AS l, properties(n) AS p ORDER BY id')
  const rels = await db.query('MATCH (a)-[r]->(b) RETURN elementId(r) AS id, type(r) AS t, properties(r) AS p, elementId(a) AS a, elementId(b) AS b ORDER BY id')
  const schema = await db.query('SHOW INDEXES YIELD name, type, state, createStatement RETURN * ORDER BY name')
  const constraints = await db.query('SHOW CONSTRAINTS YIELD name, createStatement RETURN * ORDER BY name')
  return [nodes.rows, rels.rows, schema.rows, constraints.rows]
}

test('everything comes back after a restart, from the log and from a snapshot', async (t) => {
  const path = await tempDir(t)
  let db = await openDatabase({ path })
  await db.query('CREATE CONSTRAINT u FOR (n:A) REQUIRE n.id IS UNIQUE')
  await db.query('CREATE CONSTRAINT ty FOR (n:A) REQUIRE n.s IS :: STRING')
  await db.query('CREATE TEXT INDEX tx FOR (n:A) ON (n.s)')
  await db.query('CREATE FULLTEXT INDEX ft FOR (n:A|B) ON EACH [n.s, n.t] OPTIONS {indexConfig: {`fulltext.analyzer`: "english"}}')
  await db.query('CREATE VECTOR INDEX ve FOR (n:B) ON (n.v) OPTIONS {indexConfig: {`vector.dimensions`: 2}}')
  await db.query('CREATE INDEX gone FOR (n:A) ON (n.x)')
  await db.query('DROP INDEX gone')
  await db.query('CREATE (a:A {id: 1, s: "führt", big: 9007199254740993, max: $max, one: $one, list: [1, 2], floats: [1.0, 2.5], empty: [], t: true})-[:R {w: 1.5}]->(b:B {v: $v, at: $at, d: $d, p: $p, bytes: $bytes})', {
    max: 2n ** 63n - 1n, one: float(1), v: vector([1, 0]), at: DateTime.parse('2026-10-25T02:30:00.123456789+01:00[Europe/Berlin]'), d: Duration.parse('P1Y2M3DT4.5S'), p: new Point(4326, 12.5, 55.25), bytes: Uint8Array.of(1, 2, 255),
  })
  await db.query('MATCH (a:A) SET a.id = 2, a:Extra REMOVE a.t')
  await db.query('CREATE (x:Temp)-[:R]->(y:Temp) WITH x, y DETACH DELETE x, y')
  await db.query('MATCH (a:A)-[r:R]->(b) SET r.w = null, r.z = "z" CREATE (b)-[:BACK]->(a)')
  const before = await dump(db)
  await db.close()

  db = await openDatabase({ path })
  assert.deepEqual(await dump(db), before)
  await fails(db.query('CREATE (:A {id: 2})'), 'Neo.ClientError.Schema.ConstraintValidationFailed')
  await fails(db.query('CREATE (:A {s: 1})'), 'Neo.ClientError.Schema.ConstraintValidationFailed')
  assert.equal((await db.query("CALL db.index.fulltext.queryNodes('ft', 'führt') YIELD node RETURN node")).rows.length, 1)
  assert.equal((await db.query("CALL db.index.vector.queryNodes('ve', 1, [1.0, 0.1]) YIELD node RETURN node")).rows.length, 1)
  await db.checkpoint()
  await db.query('CREATE (:After {n: 1})')
  const after = await dump(db)
  await db.close()

  db = await openDatabase({ path })
  assert.deepEqual(await dump(db), after)
  const { rows } = await db.query<{ id: string }>('CREATE (n:New) RETURN elementId(n) AS id')
  assert.ok(!inspect(after, { depth: 9, maxArrayLength: null }).includes(`'${rows[0]!.id}'`), 'an id was used twice')
  await db.close()
})

test('a log that was cut off anywhere loses only the transactions at the cut', async (t) => {
  const source = await tempDir(t)
  let db = await openDatabase({ path: source })
  const sizes: number[] = []
  const log = join(source, 'log-1.wal')
  for (let i = 1; i <= 6; i++) {
    await db.query('CREATE (:N {i: $i})-[:R]->(:M {i: $i})', { i })
    sizes.push((await stat(log)).size)
  }
  await db.close()
  const root = await tempDir(t)
  const start = sizes[3]!, end = sizes[5]!
  const cuts = Array.from({ length: 24 }, (_, k) => start + Math.round((k * (end - start)) / 23))
  await Promise.all(cuts.map(async (cut) => {
    const path = join(root, String(cut))
    await mkdir(path)
    await copyFile(log, join(path, 'log-1.wal'))
    await truncate(join(path, 'log-1.wal'), cut)
    const expected = sizes.filter((s) => s <= cut).length
    let db = await openDatabase({ path })
    const count = 'MATCH (n:N)-[:R]->(m:M {i: n.i}) RETURN count(*) AS n'
    assert.deepEqual((await db.query(count)).rows, [{ n: expected }], `cut at ${cut}`)
    await db.query('CREATE (:N {i: 99})-[:R]->(:M {i: 99})')
    await db.close()
    db = await openDatabase({ path })
    assert.deepEqual((await db.query(count)).rows, [{ n: expected + 1 }])
    await db.close()
  }))
  // The space after the cut may also hold zeros or old data.
  for (const tail of [Buffer.alloc(5000), Buffer.from('N4TF'.repeat(50))]) {
    const path = join(root, `tail-${tail[0]}`)
    await mkdir(path)
    await copyFile(log, join(path, 'log-1.wal'))
    await appendFile(join(path, 'log-1.wal'), tail)
    db = await openDatabase({ path })
    assert.deepEqual((await db.query('MATCH (n:N) RETURN count(n) AS n')).rows, [{ n: 6 }])
    await db.close()
  }
})

test('damage to the final committed frame preserves the log for recovery', async (t) => {
  const path = await tempDir(t)
  const db = await openDatabase({ path })
  await db.query('CREATE (:N {i: 1})')
  await db.close()
  const log = join(path, 'log-1.wal')
  const original = await readFile(log)
  const finalFrame = original.lastIndexOf('N4TF')
  assert.ok(finalFrame >= 0)
  for (const offset of [original.length - 1, finalFrame + 4, finalFrame, finalFrame + 8]) {
    const bytes = Buffer.from(original)
    bytes[offset]! ^= 0x40
    await writeFile(log, bytes)
    await fails(openDatabase({ path }), DAMAGED, /log-1\.wal is damaged/)
    assert.deepEqual(await readFile(log), bytes)
  }
  await writeFile(log, original)
  const restored = await openDatabase({ path })
  assert.deepEqual((await restored.query('MATCH (n:N) RETURN count(n) AS n')).rows, [{ n: 1 }])
  await restored.close()
})

test('damage before the end is reported, not cut away', async (t) => {
  const path = await tempDir(t)
  const db = await openDatabase({ path })
  const log = join(path, 'log-1.wal')
  await db.query('CREATE (:N {i: 1})')
  const { size } = await stat(log)
  await db.query('CREATE (:N {i: 2})')
  await db.query('CREATE (:N {i: 3})')
  await db.close()
  const flip = async (file: string, at: number): Promise<void> => {
    const h = await openFile(file, 'r+')
    const b = Buffer.alloc(1)
    await h.read(b, 0, 1, at)
    b[0]! ^= 0x40
    await h.write(b, 0, 1, at)
    await h.close()
  }
  await flip(log, size - 3)
  await fails(openDatabase({ path }), DAMAGED, /log-1\.wal is damaged/)
  await flip(log, size - 3)
  const again = await openDatabase({ path })
  await again.checkpoint()
  await again.close()
  assert.deepEqual((await readdir(path)).sort(), ['log-2.wal', 'snapshot-2.db'])
  const snapshot = join(path, 'snapshot-2.db')
  const bytes = (await stat(snapshot)).size
  await flip(snapshot, bytes - 30)
  await fails(openDatabase({ path }), DAMAGED, /snapshot-2\.db is damaged/)
  await flip(snapshot, bytes - 30)
  await truncate(snapshot, bytes - 1)
  await fails(openDatabase({ path }), DAMAGED)
})

test('one directory is opened once', async (t) => {
  const path = await tempDir(t)
  const db = await open(t, { path })
  await fails(openDatabase({ path }), DAMAGED, /in use/)
  await db.close()
  const long = join(path, 'd'.repeat(120), 'e'.repeat(120))
  const other = await open(t, { path: long })
  await fails(openDatabase({ path: long }), DAMAGED, /in use/)
  await other.close()
})

test('a killed process loses nothing that it had reported', async (t) => {
  const path = await tempDir(t)
  const script = join(import.meta.dirname, 'crash-child.ts')
  let known = 0
  for (let round = 0; round < 8; round++) {
    const child = spawn(process.execPath, [script, path], { stdio: ['ignore', 'pipe', 'inherit'] })
    let out = ''
    child.stdout.on('data', (d: Buffer) => (out += d.toString()))
    const exit = new Promise((r) => child.once('exit', r))
    const from = Date.now()
    while (!out.includes('\n') && Date.now() - from < 20_000) await sleep(5)
    await sleep(40 + round * 45)
    child.kill('SIGKILL')
    await exit
    const reported = out.split('\n').filter((l) => /^\d+$/.test(l)).map(Number)
    assert.ok(reported.length > 0, 'the child reported nothing')
    // Without a lock left behind, the directory can be opened at once.
    const db = await openDatabase({ path })
    const { rows } = await db.query<{ i: number }>('MATCH (a:Head)-[:HAS]->(p:Part) WITH a, count(p) AS parts, sum(p.v) AS s WHERE parts = 3 AND s = a.i * 6 RETURN a.i AS i')
    const found = new Set(rows.map((r) => r.i))
    assert.deepEqual(reported.filter((i) => !found.has(i)), [], `round ${round} lost transactions`)
    const { rows: [all] } = await db.query<{ heads: number; parts: number; versions: number }>('MATCH (a:Head) WITH count(a) AS heads MATCH (p:Part) WITH heads, count(p) AS parts MATCH (c:Counter) RETURN heads, parts, c.n AS versions')
    assert.equal(all!.heads, found.size, 'a transaction came back in part')
    assert.equal(all!.parts, found.size * 3)
    assert.equal(all!.versions, found.size, 'the counter does not match')
    assert.ok(found.size >= known + reported.length)
    known = found.size
    await db.close()
  }
  const files = await readdir(path)
  assert.ok(files.some((f) => f.startsWith('snapshot-')), 'expected snapshots while the process ran')
})

test('a snapshot taken during writes is complete', async (t) => {
  const path = await tempDir(t)
  const db = await openDatabase({ path })
  await db.query('UNWIND range(1, 30000) AS i CREATE (:N {i: i, v: 0})')
  await db.query('MATCH (a:N) MATCH (b:N {i: a.i + 1}) CREATE (a)-[:NEXT]->(b)').catch(() => {})
  let stop = false
  let writes = 0
  const writer = async (k: number): Promise<void> => {
    for (let i = 0; !stop; i++) {
      const at = ((i * 7919 + k * 101) % 30000) + 1
      await db.query('MATCH (n:N {i: $at}) SET n.v = n.v + 1, n.last = $s', { at, s: `w${k}-${i}` })
      if (i % 5 === 0) await db.query('MATCH (n:N {i: $at}) DETACH DELETE n CREATE (m:M {i: $at})-[:FROM]->(:X {k: $at})', { at: ((i * 31 + k * 7) % 30000) + 1 })
      if (i % 11 === 0) await db.query('MATCH (m:M) WITH m LIMIT 1 DETACH DELETE m')
      writes++
    }
  }
  const writers = [1, 2, 3, 4].map(writer)
  // Keep taking snapshots until writers have crossed the coverage threshold.
  try {
    for (let i = 0; i < 3 || writes <= 50; i++) {
      await db.checkpoint()
      if (i === 29) break
    }
  } finally {
    stop = true
  }
  await Promise.all(writers)
  assert.ok(writes > 50, `only ${writes} writes ran beside the snapshots`)
  const before = await dump(db)
  await db.close()
  const again = await openDatabase({ path })
  assert.deepEqual(await dump(again), before)
  await again.close()
})

test('a full disk refuses commits, and nothing else is lost', async (t) => {
  const path = await tempDir(t)
  try {
    execFileSync('mount', ['-t', 'tmpfs', '-o', 'size=2m', 'tmpfs', path], { stdio: 'ignore' })
  } catch {
    t.skip('needs the right to mount a small file system')
    return
  }
  try {
    await fill(path)
  } finally {
    execFileSync('umount', [path])
  }
})
async function fill(path: string): Promise<void> {
  let db = await openDatabase({ path, log: () => {} })
  const filler = join(path, 'filler')
  let good = 0
  const refused: string[] = []
  const add = async (): Promise<void> => {
    await db.query('CREATE (:N {i: $good, text: $text})', { good, text: 'x'.repeat(50_000) }).then(() => void good++, (e: { code: string }) => void refused.push(e.code))
  }
  await writeFile(filler, Buffer.alloc(1_000_000))
  for (let i = 0; i < 40; i++) await add()
  assert.ok(good > 5 && refused.length > 5, `${good} written, ${refused.length} refused`)
  assert.deepEqual([...new Set(refused)], ['Neo.TransientError.General.DatabaseUnavailable'])
  assert.deepEqual((await db.query('MATCH (n:N) RETURN count(n) AS n')).rows, [{ n: good }])
  await rm(filler)
  const before = good
  for (let i = 0; i < 10; i++) await add()
  assert.equal(good, before + 10, 'writes go on once there is space')
  await db.close()
  db = await openDatabase({ path })
  assert.deepEqual((await db.query('MATCH (n:N) RETURN count(n) AS n')).rows, [{ n: good }])
  await db.close()
}

test('a backup taken in use opens as a database of its own', async (t) => {
  const path = join(await tempDir(t), 'data'), copy = join(await tempDir(t), 'copy')
  const db = await open(t, { path })
  await db.query('CREATE (:N {i: 1})')
  await db.backup(copy)
  await db.query('CREATE (:N {i: 2})')
  await fails(db.backup(copy), 'Neo.ClientError.Statement.ArgumentError', /not empty/)
  const other = await open(t, { path: copy })
  assert.deepEqual((await other.query('MATCH (n:N) RETURN n.i AS i')).rows, [{ i: 1 }])
  await other.query('CREATE (:N {i: 3})')
  assert.deepEqual((await db.query('MATCH (n:N) RETURN n.i AS i ORDER BY i')).rows, [{ i: 1 }, { i: 2 }])
})

test('leftovers of an interrupted start or snapshot are cleaned up', async (t) => {
  const path = await tempDir(t)
  await writeFile(join(path, 'log-1.wal.tmp'), 'half')
  let db = await openDatabase({ path })
  await db.query('CREATE (:N)')
  await db.checkpoint()
  await db.query('CREATE (:N)')
  await db.close()
  await writeFile(join(path, 'snapshot-3.db.tmp'), 'half')
  await writeFile(join(path, 'log-1.wal'), 'old')
  await writeFile(join(path, 'notes.txt'), 'mine')
  db = await openDatabase({ path })
  assert.deepEqual((await db.query('MATCH (n:N) RETURN count(n) AS n')).rows, [{ n: 2 }])
  await db.close()
  assert.deepEqual((await readdir(path)).sort(), ['log-2.wal', 'notes.txt', 'snapshot-2.db'])
  assert.equal(await readFile(join(path, 'notes.txt'), 'utf8'), 'mine')
  await cp(join(path, 'snapshot-2.db'), join(path, 'keep'))
})
