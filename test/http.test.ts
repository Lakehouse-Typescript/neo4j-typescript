import assert from 'node:assert/strict'
import http from 'node:http'
import { test, type TestContext } from 'node:test'
import { connect } from '../src/client/index.ts'
import { type Server, type ServerOptions, startServer } from '../src/server.ts'
import { sleep } from './helpers.ts'

const BASIC = `Basic ${Buffer.from('neo4j:correct-horse').toString('base64')}`
async function serve(t: TestContext, options: ServerOptions = {}): Promise<Server> {
  const s = await startServer({ boltPort: 0, httpPort: 0, auth: { password: 'correct-horse' }, log: () => {}, ...options })
  t.after(() => s.close())
  return s
}
interface Reply { status: number; body: any; headers: http.IncomingHttpHeaders }
const call = (s: Server, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> => new Promise((resolve, reject) => {
  const data = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
  const r = http.request(`${s.httpUrl}${path}`, { method, headers: { Authorization: BASIC, ...(data === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(data)) }), ...headers } }, (res) => {
    let text = ''
    res.setEncoding('utf8').on('data', (d: string) => (text += d)).on('end', () => resolve({ status: res.statusCode!, body: text === '' ? null : JSON.parse(text), headers: res.headers })).on('error', reject)
  })
  r.on('error', reject)
  r.end(data)
})

test('Query API', async (t) => {
  const s = await serve(t)
  const q = (statement: string, more: object = {}, headers = {}): Promise<Reply> => call(s, 'POST', '/db/neo4j/query/v2', { statement, ...more }, headers)
  const one = await q('CREATE (a:P {name: $name, d: date("2020-01-02")})-[r:R]->(b) RETURN a, r, 9007199254740993 AS big, 2.0 AS f', { parameters: { name: 'Ada' }, includeCounters: true })
  assert.equal(one.status, 202)
  assert.deepEqual(one.body.data.fields, ['a', 'r', 'big', 'f'])
  assert.deepEqual([one.body.data.values[0][0].labels, one.body.data.values[0][0].properties, one.body.counters.nodesCreated], [['P'], { name: 'Ada', d: '2020-01-02' }, 2])
  const typed = await q('RETURN $x AS x, 1.0 AS f, duration("P1D") AS d', { parameters: { x: { $type: 'Integer', _value: '9007199254740993' } } }, { Accept: 'application/vnd.neo4j.query', 'Content-Type': 'application/vnd.neo4j.query' })
  assert.deepEqual(typed.body.data.values, [[{ $type: 'Integer', _value: '9007199254740993' }, { $type: 'Float', _value: '1.0' }, { $type: 'Duration', _value: 'P1D' }]])
  assert.deepEqual([(await q('NOPE')).status, (await q('NOPE')).body.errors[0].code], [400, 'Neo.ClientError.Statement.SyntaxError'])
  const late = await q('UNWIND [1, 0] AS x RETURN 1 / x AS y')
  assert.deepEqual([late.status, late.body.data.values, late.body.errors[0].code], [202, [[1]], 'Neo.ClientError.Statement.ArithmeticError'])
  assert.equal((await q('CREATE (:X)', { accessMode: 'READ' })).body.errors[0].code, 'Neo.ClientError.Statement.AccessMode')
  assert.equal((await q('RETURN 1', { nonsense: 1 })).status, 400)
  assert.equal((await call(s, 'POST', '/db/neo4j/query/v2', '{"statement": ')).status, 400)
  assert.equal((await call(s, 'POST', '/db/nope/query/v2', { statement: 'RETURN 1' })).status, 404)
  assert.equal((await call(s, 'GET', '/db/neo4j/query/v2')).status, 405)
  assert.equal((await call(s, 'GET', '/nope')).status, 404)
  assert.equal((await call(s, 'POST', '/db/neo4j/query/v2', { statement: 'RETURN 1' }, { Authorization: '' })).status, 401)
  assert.equal((await call(s, 'POST', '/db/neo4j/query/v2', { statement: 'RETURN 1' }, { Authorization: `Basic ${btoa('neo4j:wrong-one')}` })).status, 401)
  const big = await q('UNWIND range(1, 100000) AS i RETURN i')
  assert.equal(big.body.data.values.length, 100_000)
  const root = await call(s, 'GET', '/')
  assert.equal(root.body.bolt_direct, s.boltUrl)
})

test('Query API transactions', async (t) => {
  const s = await serve(t)
  const open = await call(s, 'POST', '/db/neo4j/query/v2/tx', { statement: 'CREATE (:T {n: 1})' })
  const { id } = open.body.transaction
  assert.match(open.body.transaction.expires, /^\d{4}-/)
  assert.deepEqual((await call(s, 'POST', '/db/neo4j/query/v2', { statement: 'MATCH (n:T) RETURN count(*) AS c' })).body.data.values, [[0]])
  assert.deepEqual((await call(s, 'POST', `/db/neo4j/query/v2/tx/${id}`, { statement: 'MATCH (n:T) RETURN count(*) AS c' })).body.data.values, [[1]])
  assert.equal((await call(s, 'POST', `/db/neo4j/query/v2/tx/${id}/commit`, {})).status, 202)
  assert.equal((await call(s, 'POST', `/db/neo4j/query/v2/tx/${id}`, { statement: 'RETURN 1' })).status, 404)
  assert.deepEqual((await call(s, 'POST', '/db/neo4j/query/v2', { statement: 'MATCH (n:T) RETURN count(*) AS c' })).body.data.values, [[1]])
  const second = (await call(s, 'POST', '/db/neo4j/query/v2/tx', { statement: 'CREATE (:T)' })).body.transaction.id
  assert.equal((await call(s, 'DELETE', `/db/neo4j/query/v2/tx/${second}`)).status, 200)
  const third = (await call(s, 'POST', '/db/neo4j/query/v2/tx')).body.transaction.id
  assert.equal((await call(s, 'POST', `/db/neo4j/query/v2/tx/${third}`, { statement: 'RETURN 1/0' })).body.errors[0].code, 'Neo.ClientError.Statement.ArithmeticError')
  assert.equal((await call(s, 'POST', `/db/neo4j/query/v2/tx/${third}`, { statement: 'RETURN 1' })).status, 404)
})

test('older transaction API', async (t) => {
  const s = await serve(t)
  const one = await call(s, 'POST', '/db/neo4j/tx/commit', { statements: [{ statement: 'CREATE (n:L {x: $x})-[:R]->() RETURN n', parameters: { x: [1] }, includeStats: true, resultDataContents: ['row', 'graph'] }, { statement: 'RETURN 1 AS a' }] })
  assert.deepEqual(one.body.errors, [])
  assert.deepEqual([one.body.results[0].data[0].row, one.body.results[0].stats.nodes_created, one.body.results[0].data[0].graph.nodes.length, one.body.results[1].data], [[{ x: [1] }], 2, 1, [{ row: [1], meta: [null] }]])
  // An error undoes the statements before it.
  const failed = await call(s, 'POST', '/db/neo4j/tx/commit', { statements: [{ statement: 'CREATE (:L)' }, { statement: 'NOPE' }] })
  assert.deepEqual([failed.status, failed.body.errors[0].code], [200, 'Neo.ClientError.Statement.SyntaxError'])
  const open = await call(s, 'POST', '/db/neo4j/tx', { statements: [{ statement: 'CREATE (:L)' }] })
  assert.equal(open.status, 201)
  const path = new URL(open.headers.location!).pathname
  assert.equal((await call(s, 'POST', `${path}/commit`)).status, 200)
  assert.deepEqual((await call(s, 'POST', '/db/neo4j/tx/commit', { statements: [{ statement: 'MATCH (n:L) RETURN count(*) AS c' }] })).body.results[0].data[0].row, [2])
  assert.equal((await call(s, 'POST', path, {})).status, 404)
})

test('a client that leaves stops its statement', async (t) => {
  const s = await serve(t)
  const r = http.request(`${s.httpUrl}/db/neo4j/query/v2`, { method: 'POST', headers: { Authorization: BASIC, 'Content-Type': 'application/json' } })
  r.on('error', () => {})
  r.end(JSON.stringify({ statement: 'UNWIND range(1, 100000000000) AS i WITH i WHERE i % 7 = 8 RETURN count(*)' }))
  const running = async (): Promise<number> => (await s.database.query<{ c: number }>('SHOW TRANSACTIONS YIELD transactionId RETURN count(*) AS c')).rows[0]!.c
  while ((await running()) < 2) await sleep(5)
  r.destroy()
  for (let i = 0; i < 200 && (await running()) > 1; i++) await sleep(5)
  assert.equal(await running(), 1)
})

test('without a password, pages of others are kept out', async (t) => {
  const s = await serve(t, { auth: false })
  const q = (headers: Record<string, string>): Promise<Reply> => call(s, 'POST', '/db/neo4j/query/v2', { statement: 'RETURN 1 AS x' }, { Authorization: '', ...headers })
  assert.equal((await q({})).status, 202)
  assert.equal((await q({ Origin: 'http://localhost:3000' })).status, 202)
  assert.equal((await q({ Origin: 'https://evil.example' })).status, 403)
  assert.equal((await q({ Host: 'evil.example' })).status, 403)
  assert.equal((await q({ 'Content-Type': 'text/plain' })).status, 415)
  const open = await serve(t, { auth: false, allowedOrigins: ['https://app.example'] })
  assert.equal((await call(open, 'POST', '/db/neo4j/query/v2', { statement: 'RETURN 1' }, { Authorization: '', Origin: 'https://app.example' })).headers['access-control-allow-origin'], 'https://app.example')
})

test('Bolt over WebSocket', async (t) => {
  const s = await serve(t)
  const db = await connect(s.boltUrl, { auth: { username: 'neo4j', password: 'correct-horse' } })
  t.after(() => db.close())
  const { Packer } = await import('../src/bolt/packstream.ts')
  const { chunked, MSG } = await import('../src/bolt/messages.ts')
  const message = (tag: number, ...fields: unknown[]): Uint8Array<ArrayBuffer> => {
    const p = new Packer()
    p.struct(tag, fields.length)
    for (const f of fields) p.value(f)
    return Uint8Array.from(chunked(p.bytes()))
  }
  const ws = new WebSocket(s.boltUrl.replace('bolt', 'ws'))
  ws.binaryType = 'arraybuffer'
  let got = Buffer.alloc(0)
  ws.onmessage = (e) => (got = Buffer.concat([got, Buffer.from(e.data as ArrayBuffer)]))
  await new Promise((r) => (ws.onopen = r))
  ws.send(Buffer.from('6060b01700000006000000000000000000000000', 'hex'))
  ws.send(message(MSG.HELLO, new Map([['user_agent', 'ws/1']])))
  ws.send(message(MSG.LOGON, new Map([['scheme', 'basic'], ['principal', 'neo4j'], ['credentials', 'correct-horse']])))
  // One frame with a large message, and messages that arrive in pieces.
  ws.send(message(MSG.RUN, 'RETURN size($s) AS n', new Map([['s', 'x'.repeat(200_000)]]), new Map()))
  for (const b of message(MSG.PULL, new Map([['n', -1]]))) ws.send(Uint8Array.of(b))
  for (let i = 0; i < 200 && !got.includes('t_last'); i++) await sleep(5)
  // 200000 as a 32 bit integer.
  assert.ok(got.includes(Buffer.from('b17191ca00030d40', 'hex')))
  const closed = new Promise<void>((r) => (ws.onclose = () => r()))
  ws.close()
  await closed
  for (let i = 0; i < 200 && s.connections > 1; i++) await sleep(5)
  assert.equal(s.connections, 1)
})
