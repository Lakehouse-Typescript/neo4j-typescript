import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import neo4j from 'neo4j-driver'
import { connect } from '../src/client/index.ts'
import { type Server, type ServerOptions, startServer } from '../src/server.ts'
import { fails } from './helpers.ts'

const PASSWORD = 'correct-horse'
const auth = { username: 'neo4j', password: PASSWORD }

async function serve(t: TestContext, options: ServerOptions = {}): Promise<Server> {
  const s = await startServer({ boltPort: 0, httpPort: 0, auth: { password: PASSWORD }, log: () => {}, ...options })
  t.after(() => s.close())
  return s
}
const portOf = (s: Server): number => Number(new URL(s.boltUrl.replace(/^bolt(\+s)?/, 'http')).port)
const until = async (check: () => boolean | Promise<boolean>, what: string): Promise<void> => {
  for (let i = 0; i < 300; i++) {
    if (await check()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.fail(`Waited too long until ${what}`)
}

test('the official driver works', async (t) => {
  const s = await serve(t)
  for (const scheme of ['bolt', 'neo4j']) {
    const driver = neo4j.driver(s.boltUrl.replace('bolt', scheme), neo4j.auth.basic('neo4j', PASSWORD), { fetchSize: 50 })
    try {
      const { records, summary } = await driver.executeQuery('CREATE (a:A {n: $n})-[r:R]->(b:B {d: date($d)}) RETURN a, r, b.d AS d', { n: neo4j.int(7), d: '2024-02-29' })
      const row = records[0]!.toObject() as { a: { labels: string[]; properties: { n: { toNumber(): number } } }; r: { type: string }; d: { toString(): string } }
      assert.deepEqual([row.a.labels, row.a.properties.n.toNumber(), row.r.type, row.d.toString()], [['A'], 7, 'R', '2024-02-29'])
      assert.equal(summary.counters.updates().nodesCreated, 2)
      const session = driver.session()
      const tx = await session.beginTransaction()
      const one = tx.run('UNWIND range(1, 300) AS i RETURN i'), two = tx.run('UNWIND range(1, 200) AS i RETURN i')
      assert.deepEqual([(await two).records.length, (await one).records.length], [200, 300])
      await tx.rollback()
      let n = 0
      for await (const _ of session.run('UNWIND range(1, 100000) AS i RETURN i')) if (++n === 120) break
      assert.equal(n, 120)
      await session.close()
      await assert.rejects(driver.executeQuery('RETURN 1/0'), { code: 'Neo.ClientError.Statement.ArithmeticError', gqlStatus: '22012' })
      const read = driver.session({ defaultAccessMode: 'READ' })
      await assert.rejects(read.run('CREATE (:X)'), { code: 'Neo.ClientError.Statement.AccessMode' })
      await read.close()
    } finally {
      await driver.close()
    }
  }
})

test('the client has the methods of an embedded database', async (t) => {
  const s = await serve(t)
  const db = await connect(s.boltUrl, { auth })
  t.after(() => db.close())
  const { rows, columns, summary } = await db.query('CREATE p = (:P {n: 1})-[:R {w: 2.5}]->(:P {n: 9007199254740993}) RETURN p, 1.5 AS f, null AS z')
  assert.deepEqual(columns, ['p', 'f', 'z'])
  assert.equal(summary.counters.nodesCreated, 2)
  const { p } = rows[0] as { p: import('../src/index.ts').Path }
  assert.deepEqual([p.start.properties, p.end.properties, p.relationships[0]!.properties, p.length], [{ n: 1 }, { n: 9007199254740993n }, { w: 2.5 }, 1])
  assert.equal(p.relationships[0]!.startNodeElementId, p.start.elementId)
  assert.deepEqual((await db.query('MATCH (x) WHERE elementId(x) = $id RETURN x.n AS n', { id: p.start.elementId })).rows, [{ n: 1 }])
  assert.deepEqual(await db.cypher`UNWIND ${[3, 1]} AS x RETURN x ORDER BY x`, [{ x: 1 }, { x: 3 }])

  let n = 0
  const stream = db.stream('UNWIND range(1, 50000) AS i RETURN i')
  for await (const _ of stream) if (++n === 2100) break
  assert.equal((await stream.summary).kind, 'r')
  await fails(db.query('RETURN 1/0'), 'Neo.ClientError.Statement.ArithmeticError')
  await fails(db.query('NOPE'), 'Neo.ClientError.Statement.SyntaxError')

  // Two streams of one transaction at the same time, and a transaction that fails.
  await db.transaction(async (tx) => {
    const a = tx.stream<{ i: number }>('UNWIND range(1, 3000) AS i RETURN i')[Symbol.asyncIterator](), b = tx.stream<{ i: number }>('UNWIND range(1, 3000) AS i RETURN -i AS i')[Symbol.asyncIterator]()
    let sum = 0
    for (let i = 0; i < 3000; i++) sum += (await a.next()).value!.i + (await b.next()).value!.i
    assert.equal(sum, 0)
  })
  const tx = await db.begin()
  await tx.query('CREATE (:Gone)')
  await fails(tx.query('RETURN 1/0'), 'Neo.ClientError.Statement.ArithmeticError')
  await fails(tx.commit(), 'Neo.ClientError.Transaction.TransactionNotFound')
  await tx.rollback()
  assert.deepEqual((await db.query('MATCH (g:Gone) RETURN count(*) AS c')).rows, [{ c: 0 }])

  const controller = new AbortController()
  setTimeout(() => controller.abort(), 50)
  await assert.rejects(db.query('UNWIND range(1, 1000000000) AS i WITH i WHERE i % 7 = 8 RETURN count(*)', {}, { signal: controller.signal }), { name: 'AbortError' })
  await fails(db.query('UNWIND range(1, 1000000000) AS i WITH i WHERE i % 7 = 8 RETURN count(*)', {}, { timeout: 50 }), 'Neo.ClientError.Transaction.TransactionTimedOutClientConfiguration')
  await fails(db.query('CREATE (:X)', {}, { readOnly: true }), 'Neo.ClientError.Statement.AccessMode')
  assert.deepEqual((await Promise.all(Array.from({ length: 300 }, (_, i) => db.query('RETURN $i AS i', { i })))).map((r) => (r.rows[0] as { i: number }).i), Array.from({ length: 300 }, (_, i) => i))
  assert.ok(s.connections <= 100)
})

test('the pool limits connections, and waiting ends', async (t) => {
  const s = await serve(t)
  const db = await connect(s.boltUrl, { auth, maxConnections: 2, acquireTimeout: 60 })
  t.after(() => db.close())
  const a = await db.begin(), b = await db.begin()
  await fails(db.query('RETURN 1'), 'ConnectionAcquisitionTimeout')
  const waiting = db.query('RETURN 1 AS x')
  await a.rollback()
  assert.deepEqual((await waiting).rows, [{ x: 1 }])
  await b.rollback()
  assert.equal(s.connections, 2)
})

test('the client reports lost servers, and connects again', async (t) => {
  const s = await serve(t)
  const port = portOf(s)
  const db = await connect(s.boltUrl, { auth })
  t.after(() => db.close())
  const tx = await db.begin()
  await s.close()
  await fails(tx.query('RETURN 1'), 'ServiceUnavailable')
  await fails(db.query('RETURN 1'), 'ServiceUnavailable')
  await serve(t, { boltPort: port })
  assert.deepEqual((await db.query('RETURN 1 AS x')).rows, [{ x: 1 }])
  await fails(connect('bolt://127.0.0.1:1'), 'ServiceUnavailable')
  await fails(connect('http://127.0.0.1:7474'), 'Neo.ClientError.General.InvalidArguments')
  await fails(connect(`bolt://neo4j:nope@127.0.0.1:${port}`), 'Neo.ClientError.Security.Unauthorized')
})

test('users and passwords', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'neo4j-ts-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const first = await startServer({ path: dir, boltPort: 0, httpPort: 0, log: () => {} })
  t.after(() => first.close())
  await fails(connect(first.boltUrl), 'Neo.ClientError.Security.Unauthorized')
  const start = await connect(first.boltUrl, { auth: { username: 'neo4j', password: 'neo4j' } })
  await fails(start.query('RETURN 1'), 'Neo.ClientError.Security.CredentialsExpired')
  await start.database('system').query("ALTER CURRENT USER SET PASSWORD FROM 'neo4j' TO $p", { p: PASSWORD })
  assert.deepEqual((await start.query('RETURN 1 AS x')).rows, [{ x: 1 }])
  await start.database('system').query("CREATE USER ada SET PASSWORD 'ada-secret-1' CHANGE NOT REQUIRED")
  await start.close()
  await first.close()

  // The first password only counts for the first start.
  const s = await serve(t, { path: dir, auth: { password: 'something-else' } })
  await fails(connect(s.boltUrl, { auth: { username: 'neo4j', password: 'something-else' } }), 'Neo.ClientError.Security.Unauthorized')
  const db = await connect(s.boltUrl, { auth }), ada = await connect(s.boltUrl, { auth: { username: 'ada', password: 'ada-secret-1' } })
  assert.deepEqual((await ada.query('SHOW CURRENT USER YIELD user')).rows, [{ user: 'ada' }])
  await db.database('system').query('DROP USER ada')
  await fails(ada.query('RETURN 1'), 'Neo.ClientError.Security.Unauthorized')
  // Guessing gets slow.
  for (let i = 0; i < 3; i++) await fails(connect(s.boltUrl, { auth: { username: 'neo4j', password: `guess-${i}` } }), 'Neo.ClientError.Security.Unauthorized')
  await fails(connect(s.boltUrl, { auth: { username: 'neo4j', password: 'guess-4' } }), 'Neo.ClientError.Security.AuthenticationRateLimit')
  await ada.close()
  await db.close()
  assert.doesNotMatch(readFileSync(join(dir, 'auth.json'), 'utf8'), /correct-horse|ada-secret/)
})

test('encrypted connections', async (t) => {
  const cert = readFileSync(new URL('./fixtures/cert.pem', import.meta.url)), key = readFileSync(new URL('./fixtures/key.pem', import.meta.url))
  const s = await serve(t, { tls: { cert, key } })
  assert.match(s.boltUrl, /^bolt\+s:/)
  const db = await connect(s.boltUrl, { auth, tls: { ca: cert } })
  assert.deepEqual((await db.query('RETURN 1 AS x')).rows, [{ x: 1 }])
  await db.close()
  await fails(connect(s.boltUrl, { auth }), 'ServiceUnavailable')
  const any = await connect(s.boltUrl.replace('+s', '+ssc'), { auth })
  await any.close()
  await fails(connect(s.boltUrl.replace('+s', ''), { auth, connectTimeout: 500 }), 'ServiceUnavailable')
})

test('hostile and broken connections do not disturb others', async (t) => {
  const s = await serve(t, { maxMessageBytes: 1 << 20 })
  const port = portOf(s)
  const db = await connect(s.boltUrl, { auth })
  t.after(() => db.close())
  const hello = Buffer.from('6060b01700000006000000000000000000000000', 'hex')
  const send = async (parts: (Buffer | string)[], reset = false): Promise<Buffer> => {
    const c = net.connect(port, '127.0.0.1')
    const got: Buffer[] = []
    c.on('data', (d) => got.push(d))
    c.on('error', () => {})
    await once(c, 'connect')
    for (const p of parts) {
      c.write(p)
      await new Promise((r) => setTimeout(r, 15))
    }
    if (reset) c.resetAndDestroy()
    else if (!c.destroyed) {
      const t = setTimeout(() => c.destroy(), 200)
      await once(c, 'close')
      clearTimeout(t)
    }
    return Buffer.concat(got)
  }
  const chunk = (hex: string): Buffer => {
    const b = Buffer.from(hex, 'hex')
    return Buffer.concat([Buffer.from([b.length >> 8, b.length & 255]), b, Buffer.from([0, 0])])
  }
  await Promise.all([
    send([Buffer.alloc(5000, 0xff)]), send(['\x00']), send([hello.subarray(0, 7)], true), send([hello, chunk('ff')]), send([hello, chunk('b1')]), send([hello, chunk('b101d9ffff')]), send([hello, chunk(`b1${'01'}db7fffffff`)]),
    send([hello, chunk('91'.repeat(20_000))]), send([hello, ...Array.from({ length: 40 }, () => Buffer.concat([Buffer.from([0xff, 0xff]), Buffer.alloc(65535, 0x80)]))]),
    send(['GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'], true), send(['GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n', Buffer.alloc(300, 0xff)]),
    send(['GET / HTTP/1.1\r\n'], true), send(['GET /%zz HTTP/1.1\r\nHost: x\r\n\r\n']), send(['GET']), send([hello, chunk('b00f')]), send([hello, chunk('b002')]),
  ])
  assert.deepEqual((await db.query('RETURN 1 AS x')).rows, [{ x: 1 }])
  await until(() => s.connections === 1, 'the broken connections are gone')
})

test('a lost connection stops its statement and rolls back', async (t) => {
  const s = await serve(t)
  const db = await connect(s.boltUrl, { auth })
  t.after(() => db.close())
  const relay = net.createServer((c) => {
    const to = net.connect(portOf(s), '127.0.0.1')
    c.on('error', () => {}).pipe(to).on('error', () => {}).pipe(c)
    c.on('close', () => to.resetAndDestroy())
    pipes.push(c)
  })
  const pipes: net.Socket[] = []
  await new Promise<void>((r) => relay.listen(0, '127.0.0.1', r))
  t.after(() => relay.close())
  const other = await connect(`bolt://127.0.0.1:${(relay.address() as net.AddressInfo).port}`, { auth })
  const tx = await other.begin()
  await tx.query('CREATE (:Half {n: 1})')
  const endless = other.query('UNWIND range(1, 100000000000) AS i WITH i WHERE i % 7 = 8 RETURN count(*)').catch((e: { code: string }) => e.code)
  const running = async (): Promise<number> => ((await db.query('SHOW TRANSACTIONS YIELD transactionId RETURN count(*) AS c')).rows[0] as { c: number }).c
  await until(async () => (await running()) === 3, 'both run')
  for (const p of pipes) p.destroy()
  assert.equal(await endless, 'ServiceUnavailable')
  await until(async () => (await running()) === 1, 'both have ended')
  assert.deepEqual((await db.query('MATCH (h:Half) RETURN count(*) AS c')).rows, [{ c: 0 }])
  await other.close()
})

test('a client that reads slowly does not fill the memory', async (t) => {
  const s = await serve(t)
  const db = await connect(s.boltUrl, { auth })
  t.after(() => db.close())
  const before = process.memoryUsage().rss
  const c = net.connect(portOf(s), '127.0.0.1')
  await once(c, 'connect')
  c.pause()
  const { Packer } = await import('../src/bolt/packstream.ts')
  const { chunked, MSG } = await import('../src/bolt/messages.ts')
  const message = (tag: number, ...fields: unknown[]): Buffer => {
    const p = new Packer()
    p.struct(tag, fields.length)
    for (const f of fields) p.value(f)
    return Buffer.from(chunked(p.bytes()))
  }
  const m = (o: object): Map<string, unknown> => new Map(Object.entries(o))
  c.write(Buffer.concat([
    Buffer.from('6060b01700000006000000000000000000000000', 'hex'), message(MSG.HELLO, m({ user_agent: 'x/1' })), message(MSG.LOGON, m({ scheme: 'basic', principal: 'neo4j', credentials: PASSWORD })),
    message(MSG.RUN, "UNWIND range(1, 3000000) AS i RETURN 'some text that takes up space in the answer ' + i AS s", new Map(), new Map()), message(MSG.PULL, m({ n: -1 })),
  ]))
  await new Promise((r) => setTimeout(r, 1500))
  // All rows together have about 200 MB.
  assert.ok(process.memoryUsage().rss - before < 100 << 20)
  assert.deepEqual((await db.query('RETURN 1 AS x')).rows, [{ x: 1 }])
  c.destroy()
})

test('admin commands see the connections', async (t) => {
  const s = await serve(t)
  const db = await connect(s.boltUrl, { auth, userAgent: 'app/1' })
  t.after(() => db.close())
  const list = (await db.query('CALL dbms.listConnections() YIELD connectionId, connector, username, userAgent')).rows as { connectionId: string; connector: string; username: string; userAgent: string }[]
  assert.deepEqual(list.map((r) => [r.connector, r.username, r.userAgent]), [['bolt', 'neo4j', 'app/1']])
  assert.deepEqual((await db.query('SHOW DATABASES YIELD name, address, currentStatus ORDER BY name')).rows, [{ name: 'neo4j', address: new URL(s.boltUrl.replace('bolt', 'http')).host, currentStatus: 'online' }, { name: 'system', address: new URL(s.boltUrl.replace('bolt', 'http')).host, currentStatus: 'online' }])
  const other = await connect(s.boltUrl, { auth })
  const tx = await other.begin()
  await tx.query('CREATE (:Locked)')
  const { rows } = await db.query<{ id: string }>("SHOW TRANSACTIONS YIELD transactionId AS id, connectionId WHERE connectionId <> $own RETURN id", { own: list[0]!.connectionId })
  await db.query('TERMINATE TRANSACTIONS $id', { id: rows[0]!.id })
  await fails(tx.query('RETURN 1'), 'Neo.ClientError.Transaction.Terminated')
  await other.close()
})
