/**
 * Connects to a server over Bolt: the one from `neo4j-typescript/server`, or Neo4j itself from version 4.3.
 *
 * @module
 */
import type { ConnectionOptions as TlsOptions } from 'node:tls'
import { aborted, type Cursor, type Counters, Database, type Notification, type PlanDescription, type QueryOptions, type Summary, Transaction, type TransactionOptions } from '../api.ts'
import { readEntity } from '../bolt/entities.ts'
import { MSG } from '../bolt/messages.ts'
import { Neo4jError } from '../errors.ts'
import { WriteCounters } from '../store/transaction.ts'
import { fromEngine, toEngine } from '../values/js.ts'
import { type Address, type Connection, type Meta, toMap, unavailable } from './connection.ts'
import { Pool } from './pool.ts'

export * from '../index.ts'

export interface ConnectOptions {
  /** Name and password. They can also stand in the address: `bolt://neo4j:password@localhost`. */
  auth?: { username: string; password: string }
  /** Database to use. Default: the home database of the user. */
  database?: string
  /** Most connections to one server at a time. Default 100. */
  maxConnections?: number
  /** Milliseconds to wait for a new connection. Default 30,000. */
  connectTimeout?: number
  /** Milliseconds to wait while all connections are in use. Default 60,000. */
  acquireTimeout?: number
  /** Milliseconds after which an unused connection is closed. Default 10 minutes. */
  idleTimeout?: number
  /** Certificates and other options for `+s` addresses, such as `ca`. */
  tls?: Pick<TlsOptions, 'ca' | 'cert' | 'key' | 'servername' | 'rejectUnauthorized'>
  /** Name of the application, shown in the lists of connections. */
  userAgent?: string
}

const FETCH = 1000
const DEFAULT_PORT = 7687

interface Lease {
  connection: Connection
  release(): Promise<void>
}
interface Route {
  expires: number
  read: Address[]
  write: Address[]
  route: Address[]
}

/** Pools and routing, shared by the clients for several databases. */
class Cluster {
  readonly seed: Address
  readonly routed: boolean
  readonly #make: (a: Address) => Pool
  readonly #pools = new Map<string, Pool>()
  readonly #routes = new Map<string, Route>()
  readonly #context: Map<string, unknown>
  readonly #sweeper: ReturnType<typeof setInterval>
  #turn = 0
  closed = false

  constructor(seed: Address, routed: boolean, context: Map<string, unknown>, make: (a: Address) => Pool) {
    this.seed = seed
    this.routed = routed
    this.#context = context
    this.#make = make
    this.#sweeper = setInterval(() => this.#pools.forEach((p) => p.sweep()), 30_000)
    this.#sweeper.unref()
  }
  pool(a: Address): Pool {
    const key = `${a.host}:${a.port}`
    let p = this.#pools.get(key)
    if (!p) this.#pools.set(key, (p = this.#make(a)))
    return p
  }
  async acquire(database: string | null, readOnly: boolean, bookmarks: readonly string[], signal?: AbortSignal): Promise<Lease> {
    if (this.closed) throw new Neo4jError('Neo.ClientError.Request.Invalid', 'The client is closed.', { gqlStatus: '08N01' })
    if (!this.routed) return await this.#lease(this.seed, signal)
    const route = await this.#route(database, bookmarks)
    const members = readOnly && route.read.length > 0 ? route.read : route.write
    let last: unknown = unavailable(readOnly ? 'No member of the cluster can read now.' : 'The cluster has no leader now, so it cannot write.')
    // Take turns; when one member is down, try the others.
    const first = this.#turn++
    for (let i = 0; i < members.length; i++) {
      try {
        return await this.#lease(members[(first + i) % members.length]!, signal)
      } catch (e) {
        if (!(e instanceof Neo4jError) || e.code !== 'ServiceUnavailable') throw e
        last = e
      }
    }
    this.forget(database)
    throw last
  }
  async #lease(a: Address, signal?: AbortSignal): Promise<Lease> {
    const pool = this.pool(a)
    const connection = await pool.acquire(signal)
    let done = false
    return {
      connection,
      release: async () => {
        if (done) return
        done = true
        await pool.release(connection)
      },
    }
  }
  /** Asks again who the leader is, after an answer that shows that it has changed. */
  forget(database: string | null): void {
    this.#routes.delete(database ?? '')
  }
  async #route(database: string | null, bookmarks: readonly string[]): Promise<Route> {
    const known = this.#routes.get(database ?? '')
    if (known && Date.now() < known.expires && known.write.length > 0) return known
    let last: unknown
    for (const a of [...(known?.route ?? []), this.seed]) {
      try {
        const lease = await this.#lease(a)
        try {
          const old = lease.connection.protocol === '4.3'
          const meta = await lease.connection.request(MSG.ROUTE, [this.#context, bookmarks, old ? database : toMap({ db: database ?? undefined })])
          const table = meta.get('rt') as Meta
          const route: Route = { expires: Date.now() + Number(table.get('ttl')) * 1000, read: [], write: [], route: [] }
          for (const s of table.get('servers') as Meta[]) {
            const role = String(s.get('role')).toLowerCase() as 'read' | 'write' | 'route'
            route[role]?.push(...(s.get('addresses') as string[]).map(addressOf))
          }
          this.#routes.set(database ?? '', route)
          return route
        } finally {
          void lease.release()
        }
      } catch (e) {
        if (e instanceof Neo4jError && e.classification === 'CLIENT_ERROR') throw e
        last = e
      }
    }
    throw last
  }
  close(): void {
    this.closed = true
    clearInterval(this.#sweeper)
    for (const p of this.#pools.values()) p.close()
  }
}
function addressOf(text: string): Address {
  const m = /^(.*?)(?::(\d+))?$/.exec(text)!
  const host = m[1]!.replace(/^\[|\]$/g, '')
  return { host, port: m[2] === undefined ? DEFAULT_PORT : Number(m[2]) }
}

// ---------------------------------------------------------------- values
const COUNTER_NAMES = Object.keys(new WriteCounters()).map((k) => [k as keyof Counters, k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)] as const)

function summaryOf(meta: Meta, database: string, startedAt: number): Summary {
  const stats = meta.get('stats') as Meta | undefined
  const counters = { ...new WriteCounters() }
  if (stats) for (const [key, name] of COUNTER_NAMES) counters[key] = Number(stats.get(name) ?? 0)
  const plan = (meta.get('profile') ?? meta.get('plan')) as Meta | undefined
  const statuses = meta.get('statuses') as Meta[] | undefined
  const notes = statuses ? statuses.filter((s) => s.has('neo4j_code')) : ((meta.get('notifications') as Meta[] | undefined) ?? [])
  return {
    kind: (meta.get('type') as Summary['kind'] | undefined) ?? 'r', counters, notifications: notes.map((n) => notificationOf(n, database)),
    plan: plan ? planOf(plan) : null, elapsedMs: performance.now() - startedAt,
  }
}
function notificationOf(n: Meta, _database: string): Notification {
  const record = n.get('diagnostic_record') as Meta | undefined
  const text = (v: unknown): string => (typeof v === 'string' ? v : '')
  const at = (record?.get('_position') ?? n.get('position')) as Meta | undefined
  return {
    code: text(n.get('neo4j_code') ?? n.get('code')), title: text(n.get('title')), description: text(n.get('description')),
    severity: text(record?.get('_severity') ?? n.get('severity')) === 'WARNING' ? 'WARNING' : 'INFORMATION', category: text(record?.get('_classification') ?? n.get('category')),
    gqlStatus: text(n.get('gql_status')), statusDescription: text(n.get('status_description')),
    ...(at?.has('offset') ? { position: { offset: Number(at.get('offset')), line: Number(at.get('line')), column: Number(at.get('column')) } } : {}),
  }
}
function planOf(p: Meta): PlanDescription {
  const args = p.get('args') as Meta | undefined
  const rows = p.get('rows')
  return {
    operator: String(p.get('operatorType')).replace(/@.*$/, ''), details: String(args?.get('Details') ?? ''), estimatedRows: Number(fromEngine(args?.get('EstimatedRows') ?? 0, (x) => x)),
    ...(rows === undefined ? {} : { rows: Number(rows) }), children: ((p.get('children') as Meta[] | undefined) ?? []).map(planOf),
  }
}

// ---------------------------------------------------------------- statements
class BoltCursor implements Cursor {
  readonly columns: readonly string[]
  readonly #connection: Connection
  readonly #qid: number
  readonly #end: (failed: boolean, meta: Meta | null) => Promise<void>
  readonly #startedAt: number
  /** Rows that have arrived before they were asked for. */
  #rows: unknown[][] = []
  #first = 0
  #emit: ((values: unknown[]) => void) | null = null
  #running: Promise<void>
  #more = true
  #error: unknown = null
  #last: Meta = new Map()

  constructor(connection: Connection, columns: readonly string[], qid: number, startedAt: number, first: Promise<Meta>, end: (failed: boolean, meta: Meta | null) => Promise<void>) {
    this.#connection = connection
    this.columns = columns
    this.#qid = qid
    this.#startedAt = startedAt
    this.#end = end
    this.#running = this.#follow(first)
  }
  /** Receives a row. */
  row(values: unknown[]): void {
    if (this.#emit) this.#emit(values.map((v) => fromEngine(v, readEntity)))
    else this.#rows.push(values)
  }
  #follow(answer: Promise<Meta>): Promise<void> {
    return answer.then(async (meta) => {
      if (meta.get('has_more') === true) return
      this.#more = false
      this.#last = meta
      await this.#end(false, meta)
    }, async (e: unknown) => {
      this.#more = false
      this.#error = e
      await this.#end(true, null)
    })
  }
  #request(tag: number, n: number): void {
    this.#running = this.#follow(this.#connection.request(tag, [toMap({ n, ...(this.#qid >= 0 ? { qid: this.#qid } : {}) })], (v) => this.row(v)))
  }
  async pull(limit: number, emit: (values: unknown[]) => void): Promise<boolean> {
    let count = 0
    const drain = (): void => {
      while (count < limit && this.#first < this.#rows.length) {
        const row = this.#rows[this.#first]!
        this.#rows[this.#first++] = null!
        emit(row.map((v) => fromEngine(v, readEntity)))
        count++
      }
      if (this.#first === this.#rows.length) {
        this.#rows = []
        this.#first = 0
      }
    }
    for (;;) {
      drain()
      if (count >= limit && (this.#rows.length > 0 || this.#more)) return true
      // Rows that arrive from here on need no stop in between.
      if (limit === Infinity) this.#emit = emit
      await this.#running
      drain()
      if (!this.#more && this.#rows.length === 0) {
        this.#emit = null
        if (this.#error !== null) throw this.#error
        return false
      }
      if (this.#more && this.#rows.length === 0) this.#request(MSG.PULL, limit === Infinity ? -1 : FETCH)
    }
  }
  async discard(): Promise<void> {
    this.#emit = () => {}
    this.#rows = []
    this.#first = 0
    await this.#running
    if (this.#more) {
      this.#request(MSG.DISCARD, -1)
      await this.#running
    }
    if (this.#error !== null) throw this.#error
  }
  summary(): Summary {
    return summaryOf(this.#last, '', this.#startedAt)
  }
}

/** Runs a statement and asks for its first rows at the same time. */
async function start(connection: Connection, text: string, params: Map<string, unknown>, extra: Map<string, unknown>, inTransaction: boolean, end: (failed: boolean, meta: Meta | null) => Promise<void>): Promise<BoltCursor> {
  const startedAt = performance.now()
  const run = connection.request(MSG.RUN, [text, params, extra])
  let cursor: BoltCursor | null = null
  const early: unknown[][] = []
  const first = connection.request(MSG.PULL, [toMap({ n: FETCH })], (v) => (cursor ? cursor.row(v) : void early.push(v)))
  first.catch(() => {})
  let meta: Meta
  try {
    meta = await run
  } catch (e) {
    await end(true, null)
    throw e
  }
  const qid = meta.get('qid')
  cursor = new BoltCursor(connection, meta.get('fields') as string[], inTransaction && typeof qid === 'number' ? qid : -1, startedAt, first, end)
  for (const v of early) cursor.row(v)
  return cursor
}

/** Stops the work of a connection when the signal says so. */
function watch(signal: AbortSignal | undefined, connection: Connection): () => void {
  if (!signal) return () => {}
  const stop = (): void => void connection.reset().catch(() => {})
  signal.addEventListener('abort', stop, { once: true })
  return () => signal.removeEventListener('abort', stop)
}
/** Shows the reason of the signal instead of the error that it caused. */
function guarded(cursor: Cursor, signal: AbortSignal | undefined): Cursor {
  if (!signal) return cursor
  return {
    columns: cursor.columns,
    pull: (limit, emit) => cursor.pull(limit, emit).catch((e: unknown) => {
      throw signal.aborted ? aborted(signal) : e
    }),
    discard: () => cursor.discard(),
    summary: () => cursor.summary(),
  }
}

class ClientTransaction extends Transaction {
  readonly #lease: Lease
  readonly #signal: AbortSignal | undefined
  readonly #unwatch: () => void
  readonly #committed: (bookmark: unknown) => void
  readonly #failed: (e: unknown) => void
  #state: 'open' | 'failed' | 'ended' = 'open'
  #error: unknown = null

  constructor(lease: Lease, signal: AbortSignal | undefined, committed: (bookmark: unknown) => void, failed: (e: unknown) => void) {
    super()
    this.#lease = lease
    this.#signal = signal
    this.#unwatch = watch(signal, lease.connection)
    this.#committed = committed
    this.#failed = failed
  }
  #check(): void {
    if (this.#state === 'failed') throw this.#error
    if (this.#state === 'ended') throw new Neo4jError('Neo.ClientError.Transaction.TransactionNotFound', 'The transaction has already ended.', { gqlStatus: '25N08' })
  }
  async #fail(e: unknown): Promise<void> {
    if (this.#state !== 'open') return
    this.#state = 'failed'
    this.#error = e
    this.#failed(e)
    this.#unwatch()
    // The server has rolled back; the connection is free after a reset.
    void this.#lease.release()
  }
  protected override async open(text: string, params: Map<string, unknown>, options: QueryOptions): Promise<Cursor> {
    options.signal?.throwIfAborted()
    this.#signal?.throwIfAborted()
    this.#check()
    const unwatch = watch(options.signal, this.#lease.connection)
    let timer: ReturnType<typeof setTimeout> | null = null
    if (options.timeout !== undefined) timer = setTimeout(() => void this.#lease.connection.reset().catch(() => {}), options.timeout)
    const signal = options.signal ?? this.#signal
    try {
      const cursor = await start(this.#lease.connection, text, params, new Map(), true, async (failed) => {
        unwatch()
        if (timer) clearTimeout(timer)
        if (failed) await this.#fail(new Neo4jError('Neo.ClientError.Transaction.TransactionNotFound', 'The transaction was rolled back because a statement failed.', { gqlStatus: '25N08' }))
      })
      return guarded(cursor, signal)
    } catch (e) {
      throw signal?.aborted ? aborted(signal) : e
    }
  }
  async commit(): Promise<void> {
    this.#signal?.throwIfAborted()
    this.#check()
    this.#state = 'ended'
    const { connection } = this.#lease
    try {
      const meta = await connection.request(MSG.COMMIT, [])
      this.#committed(meta.get('bookmark'))
    } catch (e) {
      this.#failed(e)
      if (e instanceof Neo4jError && e.code === 'ServiceUnavailable') {
        throw new Neo4jError('CommitUnknown', 'The connection was lost while the transaction was committed. It may have been committed or not.', { gqlStatus: '08007', cause: e })
      }
      throw e
    } finally {
      this.#unwatch()
      void this.#lease.release()
    }
  }
  async rollback(): Promise<void> {
    if (this.#state !== 'open') return
    this.#state = 'ended'
    this.#unwatch()
    try {
      if (!this.#lease.connection.closed) await this.#lease.connection.request(MSG.ROLLBACK, [])
    } catch {
      // Without a connection, or after an error, the server rolls back by itself.
    } finally {
      void this.#lease.release()
    }
  }
}

/** A connection to a server, made by {@link connect}. Has the same methods as an embedded database. */
export class Client extends Database {
  readonly #cluster: Cluster
  readonly #database: string | null
  /** What this client has written, so that every member of a cluster it reads from has it, too. */
  readonly #bookmarks: Set<string> = new Set()

  /** @internal */
  constructor(cluster: Cluster, database: string | null) {
    super()
    this.#cluster = cluster
    this.#database = database
  }
  /** Works with another database over the same connections. Closing either closes both. */
  database(name: string): Client {
    return new Client(this.#cluster, name)
  }
  #extra(options: TransactionOptions): Map<string, unknown> {
    return toMap({
      ...(this.#database === null ? {} : { db: this.#database }), ...(options.readOnly ? { mode: 'r' } : {}), ...(options.timeout === undefined ? {} : { tx_timeout: Math.ceil(options.timeout) }),
      ...(options.metadata ? { tx_metadata: toEngine(options.metadata, 'metadata') } : {}), ...(this.#bookmarks.size > 0 ? { bookmarks: [...this.#bookmarks] } : {}),
    })
  }
  #committed(sent: readonly string[]): (bookmark: unknown) => void {
    return (bookmark) => {
      if (!this.#cluster.routed || typeof bookmark !== 'string') return
      for (const b of sent) this.#bookmarks.delete(b)
      this.#bookmarks.add(bookmark)
    }
  }
  readonly #failed = (e: unknown): void => {
    if (e instanceof Neo4jError && ['ServiceUnavailable', 'Neo.ClientError.Cluster.NotALeader', 'Neo.ClientError.General.ForbiddenOnReadOnlyDatabase'].includes(e.code)) this.#cluster.forget(this.#database)
  }
  protected override async open(text: string, params: Map<string, unknown>, options: QueryOptions): Promise<Cursor> {
    const { signal } = options
    signal?.throwIfAborted()
    const sent = [...this.#bookmarks]
    const lease = await this.#cluster.acquire(this.#database, options.readOnly ?? false, sent, signal)
    const unwatch = watch(signal, lease.connection)
    const committed = this.#committed(sent)
    try {
      const cursor = await start(lease.connection, text, params, this.#extra(options), false, async (_, meta) => {
        unwatch()
        committed(meta?.get('bookmark'))
        await lease.release()
      })
      return guarded(cursor, signal)
    } catch (e) {
      this.#failed(e)
      throw signal?.aborted ? aborted(signal) : e
    }
  }
  override async begin(options: TransactionOptions = {}): Promise<Transaction> {
    const { signal } = options
    signal?.throwIfAborted()
    const sent = [...this.#bookmarks]
    const lease = await this.#cluster.acquire(this.#database, options.readOnly ?? false, sent, signal)
    try {
      await lease.connection.request(MSG.BEGIN, [this.#extra(options)])
    } catch (e) {
      this.#failed(e)
      void lease.release()
      throw e
    }
    return new ClientTransaction(lease, signal, this.#committed(sent), this.#failed)
  }
  /** Checks that the server can be reached, and tells which one it is. */
  async ping(): Promise<{ server: string; protocol: string; address: string }> {
    const lease = await this.#cluster.acquire(this.#database, true, [])
    try {
      await lease.connection.reset()
      const { address, server, protocol } = lease.connection
      return { server, protocol, address: `${address.host}:${address.port}` }
    } finally {
      void lease.release()
    }
  }
  /** Closes all connections. */
  override async close(): Promise<void> {
    this.#cluster.close()
  }
}

/**
 * Connects to a server and signs in.
 *
 * Addresses start with `bolt://`, or `neo4j://` to find the right member of a cluster. Add `+s` to encrypt with a
 * trusted certificate, or `+ssc` to accept any certificate.
 *
 * @example
 * await using db = await connect('neo4j+s://example.databases.neo4j.io', { auth: { username: 'neo4j', password } })
 * const { rows } = await db.query('MATCH (p:Person) RETURN p.name AS name LIMIT 10')
 */
export async function connect(url: string, options: ConnectOptions = {}): Promise<Client> {
  const bad = (why: string): Neo4jError => new Neo4jError('Neo.ClientError.General.InvalidArguments', `Cannot use the address ${JSON.stringify(url.replace(/\/\/[^/@]*@/, '//'))}: ${why}`)
  if (!URL.canParse(url)) throw bad('it is not a URL. Use a form such as bolt://localhost:7687')
  const u = new URL(url)
  const m = /^(bolt|neo4j)(\+s|\+ssc)?:$/.exec(u.protocol)
  if (!m) throw bad(u.protocol.startsWith('http') ? 'this client speaks Bolt, not HTTP. Use bolt:// with port 7687' : 'it has to start with bolt:// or neo4j://, with +s or +ssc for encryption')
  const [, scheme, security] = m
  const auth = options.auth ?? (u.username === '' ? null : { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) })
  const seed: Address = { host: u.hostname.replace(/^\[|\]$/g, ''), port: u.port === '' ? DEFAULT_PORT : Number(u.port) }
  if (seed.host === '') throw bad('it has no host')
  if (scheme === 'bolt' && u.search !== '') throw bad('only neo4j:// addresses can have parameters')
  const path = decodeURIComponent(u.pathname.replace(/^\//, ''))
  if (path !== '') throw bad(`it has a path. Name the database with the option database: ${JSON.stringify(path)}`)
  const settings = {
    auth, tls: security ? { rejectUnauthorized: security === '+s', ...options.tls } : null, userAgent: options.userAgent ?? 'neo4j-typescript/0.1',
    connectTimeoutMs: options.connectTimeout ?? 30_000, maxConnections: Math.max(options.maxConnections ?? 100, 1), acquireTimeoutMs: options.acquireTimeout ?? 60_000, idleMs: options.idleTimeout ?? 600_000,
  }
  const context = new Map<string, unknown>([...u.searchParams, ['address', `${u.hostname}:${seed.port}`]])
  const client = new Client(new Cluster(seed, scheme === 'neo4j', context, (a) => new Pool(a, settings)), options.database ?? null)
  try {
    await client.ping()
  } catch (e) {
    await client.close()
    throw e
  }
  return client
}
