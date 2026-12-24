import type { Duplex } from 'node:stream'
import type { Notification } from '../cypher/exec.ts'
import type { Execution } from '../engine.ts'
import { type GqlCause, Neo4jError } from '../errors.ts'
import type { RowSink } from '../readers/format.ts'
import { asNeo4jError, type Connected, type Core, type CoreTransaction, COUNTERS, type RunRequest, SYSTEM } from '../server/core.ts'
import { planTree } from '../server/plans.ts'
import { mkFloat } from '../values/int.ts'
import { ChunkReader, MSG, PREAMBLE } from './messages.ts'
import { type Structure, Unpacker } from './packstream.ts'
import { MessageWriter } from './writer.ts'

/** Versions that are offered, newest first: major, highest minor, lowest minor. */
const VERSIONS = [[6, 0, 0], [5, 8, 6], [5, 4, 0], [4, 4, 0]] as const
const FLUSH_AT = 64 << 10
const SIGN_IN_MS = 30_000
/** Largest message before the client has signed in. */
const SMALL = 64 << 10
/** Messages waiting in line before the client is slowed down. */
const MAX_QUEUE = 1000

type State = 'NEGOTIATION' | 'AUTHENTICATION' | 'READY' | 'STREAMING' | 'TX_READY' | 'TX_STREAMING' | 'FAILED'
type Meta = Record<string, unknown>

interface Open {
  run: Execution
  rows: number
  database: string
  meta: NotificationFilter
}
interface NotificationFilter {
  severity: string | null
  disabled: ReadonlySet<string>
}

const protocolError = (message: string, cause?: GqlCause): Neo4jError =>
  new Neo4jError('Neo.ClientError.Request.Invalid', message, { gqlStatus: '08N06', description: 'error: connection exception - protocol error. General network protocol error.', ...(cause ? { gqlCause: cause } : {}) })

/** The server side of one Bolt connection. */
export class BoltConnection implements Connected {
  readonly id: string
  readonly connectTime = new Date()
  readonly connector = 'bolt'
  readonly clientAddress: string
  readonly serverAddress: string
  user = ''
  userAgent = ''
  readonly #core: Core
  readonly #socket: Duplex
  readonly #advertised: string
  #major = 0
  #minor = 0
  #state: State = 'NEGOTIATION'
  readonly #reader: ChunkReader
  #handshake: Buffer | null = Buffer.alloc(0)
  /** Waiting for the choice of a version from the manifest. */
  #choosing = false
  #queue: Structure[] = []
  /** RESET messages that have arrived and not been answered. */
  #resets = 0
  #busy = false
  #paused = false
  #closed = false
  #signInTimer: ReturnType<typeof setTimeout> | null
  #lastSent = Date.now()

  #out = new MessageWriter(0, true)
  /** Whether zoned date times count from the UTC epoch. */
  #utc = true

  #auto: Open | null = null
  #tx: CoreTransaction | null = null
  readonly #txRuns = new Map<number, Open>()
  #lastQid = -1
  #filter: NotificationFilter = { severity: null, disabled: new Set() }
  #txFilter = this.#filter

  constructor(core: Core, socket: Duplex, info: { clientAddress: string; serverAddress: string; advertised: string }) {
    this.#core = core
    this.#socket = socket
    this.id = core.connectionId('bolt')
    this.clientAddress = info.clientAddress
    this.serverAddress = info.serverAddress
    this.#advertised = info.advertised
    this.#reader = new ChunkReader((data) => this.#receive(data), SMALL)
    this.#signInTimer = setTimeout(() => this.close(), SIGN_IN_MS)
    core.connections.set(this.id, this)
    socket.on('data', (d: Buffer) => this.#data(d))
    socket.on('close', () => this.#end())
    // The client is gone; `close` follows and cleans up.
    socket.on('error', () => {})
    socket.on('end', () => this.close())
  }

  // ---------------------------------------------------------------- the wire
  #data(d: Buffer): void {
    if (this.#closed) return
    try {
      if (this.#handshake === null) {
        this.#reader.push(d)
        return
      }
      this.#handshake = Buffer.concat([this.#handshake, d])
      this.#greet()
    } catch (e) {
      if (e instanceof RangeError) this.#fatal(new Neo4jError('Neo.ClientError.Request.Invalid', e.message, { gqlStatus: '08N06' }))
      else this.#fatal(asNeo4jError(e, this.#core.log))
    }
  }
  #greet(): void {
    let buf = this.#handshake!
    if (!this.#choosing) {
      if (buf.length >= 4 && !buf.subarray(0, 4).equals(PREAMBLE)) {
        this.close()
        return
      }
      if (buf.length < 20) return
      const found = this.#choose(buf)
      buf = buf.subarray(20)
      if (found === 'manifest') {
        // Versions as offered to a client that wants to choose by itself, then an empty set of capabilities.
        this.#socket.write(Buffer.from([0, 0, 1, 0xff, VERSIONS.length, ...[...VERSIONS].reverse().flatMap(([major, high, low]) => [0, high - low, high, major]), 0]))
        this.#choosing = true
        this.#handshake = buf
      } else {
        this.#socket.write(Buffer.from([0, 0, this.#minor, this.#major]))
        if (!found) this.#socket.end()
        else this.#ready(buf)
        return
      }
    }
    // The chosen version, then a variable-length number of capabilities.
    let end = 4
    while (end < buf.length && buf[end]! >= 0x80) end++
    if (buf.length <= end) return
    const [minor, major] = [buf[2]!, buf[3]!]
    if (!VERSIONS.some(([m, high, low]) => m === major && minor <= high && minor >= low)) {
      this.close()
      return
    }
    this.#major = major
    this.#minor = minor
    this.#ready(buf.subarray(end + 1))
  }
  #choose(buf: Buffer): boolean | 'manifest' {
    for (let i = 4; i < 20; i += 4) {
      const [range, high, major] = [buf[i + 1]!, buf[i + 2]!, buf[i + 3]!]
      if (major === 0xff && high === 1) return 'manifest'
      for (let minor = high; minor >= 0 && minor >= high - range; minor--) {
        if (!VERSIONS.some(([m, h, l]) => m === major && minor <= h && minor >= l)) continue
        this.#major = major
        this.#minor = minor
        return true
      }
    }
    return false
  }
  #ready(rest: Buffer): void {
    this.#handshake = null
    this.#utc = this.#major >= 5
    this.#out = new MessageWriter(this.#major, this.#utc)
    if (rest.length > 0) this.#data(rest)
  }
  #atLeast(major: number, minor: number): boolean {
    return this.#major > major || (this.#major === major && this.#minor >= minor)
  }

  #receive(data: Buffer): void {
    if (this.#closed) return
    const m = new Unpacker(data).message()
    if (m.tag === MSG.GOODBYE) {
      this.close()
      return
    }
    if (m.tag === MSG.RESET) {
      this.#resets++
      // Whatever runs now or waits before the RESET is given up.
      this.#interrupt()
    }
    this.#queue.push(m)
    if (this.#queue.length > MAX_QUEUE && !this.#paused) {
      this.#paused = true
      this.#socket.pause()
    }
    if (!this.#busy) void this.#work()
  }
  async #work(): Promise<void> {
    this.#busy = true
    try {
      while (this.#queue.length > 0 && !this.#closed) {
        // Taking all at once keeps a long queue from being moved for each message.
        const batch = this.#queue
        this.#queue = []
        if (this.#paused) {
          this.#paused = false
          this.#socket.resume()
        }
        for (const m of batch) {
          if (this.#closed) return
          await this.#answer(m)
          if (this.#out.packer.pos >= FLUSH_AT) await this.#flush()
        }
        if (this.#queue.length === 0) await this.#flush()
      }
    } catch (e) {
      this.#fatal(asNeo4jError(e, this.#core.log))
    } finally {
      this.#busy = false
    }
  }

  // ---------------------------------------------------------------- writing
  #success(meta: Meta = {}): void {
    this.#out.begin(MSG.SUCCESS, 1)
    this.#meta(meta)
    this.#out.finish()
  }
  #meta(meta: Meta): void {
    const entries = Object.entries(meta).filter(([, v]) => v !== undefined)
    this.#out.packer.map(entries.length)
    for (const [k, v] of entries) {
      this.#out.packer.string(k)
      this.#plain(v)
    }
  }
  /** Like `Packer.value`, for plain objects. */
  #plain(v: unknown): void {
    if (Array.isArray(v)) {
      this.#out.packer.list(v.length)
      for (const x of v) this.#plain(x)
    } else if (typeof v === 'object' && v !== null && Object.getPrototypeOf(v) === Object.prototype) this.#meta(v as Meta)
    else this.#out.packer.value(v)
  }
  #ignored(): void {
    this.#out.begin(MSG.IGNORED, 0)
    this.#out.finish()
  }
  #failure(e: Neo4jError): void {
    const record = { _classification: e.classification, ...(e.position ? { _position: { ...e.position } } : {}) }
    const cause = (c: GqlCause | undefined): Meta | undefined => {
      if (!c) return undefined
      const at = c.description.indexOf('. ')
      return { gql_status: c.gqlStatus, message: c.message ?? (at < 0 ? c.gqlStatus : `${c.gqlStatus}: ${c.description.slice(at + 2)}`), description: c.description, diagnostic_record: record }
    }
    this.#out.begin(MSG.FAILURE, 1)
    this.#meta(this.#atLeast(5, 7)
      ? { neo4j_code: e.code, message: e.message, gql_status: e.gqlStatus, description: e.gqlStatusDescription, diagnostic_record: record, cause: cause(e.gqlCause) }
      : { code: e.code, message: e.message })
    this.#out.finish()
  }
  /** Sends what was written, and waits while the client is slower than this. */
  async #flush(): Promise<void> {
    if (this.#closed) return
    const data = this.#out.take(FLUSH_AT)
    if (data !== null) await this.#send(data)
  }
  async #send(data: Uint8Array): Promise<void> {
    if (this.#closed) return
    this.#lastSent = Date.now()
    if (this.#socket.write(data)) return
    await new Promise<void>((resolve) => {
      const done = (): void => {
        this.#socket.off('drain', done)
        this.#socket.off('close', done)
        resolve()
      }
      this.#socket.on('drain', done)
      this.#socket.on('close', done)
    })
  }
  /** Tells a client that waits for a long statement that the connection is alive. */
  keepAlive(): void {
    if (this.#busy && !this.#closed && this.#out.packer.pos === 0 && this.#atLeast(4, 1) && this.#state !== 'NEGOTIATION' && Date.now() - this.#lastSent > 30_000) {
      this.#lastSent = Date.now()
      this.#socket.write(Buffer.from([0, 0]))
    }
  }

  // ---------------------------------------------------------------- messages
  async #answer(m: Structure): Promise<void> {
    if (m.tag === MSG.RESET) {
      this.#resets--
      this.#undo()
      if (this.#resets > 0) this.#ignored()
      else {
        if (this.#state !== 'NEGOTIATION' && this.#state !== 'AUTHENTICATION') this.#state = 'READY'
        this.#success()
      }
      return
    }
    const signedIn = this.#state !== 'NEGOTIATION' && this.#state !== 'AUTHENTICATION'
    if (signedIn && (this.#state === 'FAILED' || this.#resets > 0)) {
      this.#ignored()
      return
    }
    try {
      await this.#handle(m)
    } catch (e) {
      const error = asNeo4jError(e, this.#core.log)
      this.#undo()
      if (!signedIn || e instanceof Fatal) {
        this.#fatal(e instanceof Fatal ? e.error : error)
        return
      }
      this.#state = 'FAILED'
      this.#failure(error)
    }
  }
  async #handle(m: Structure): Promise<void> {
    const state = this.#state
    const allow = (...states: State[]): void => {
      if (!states.includes(state)) throw this.#wrongState(m.tag)
    }
    switch (m.tag) {
      case MSG.HELLO: {
        allow('NEGOTIATION')
        const extra = map(m, 0, 'extra')
        const agent = extra.get('user_agent')
        if (typeof agent !== 'string') {
          throw protocolError('Illegal value for field "user_agent": Expected value to be non-null', { gqlStatus: '22N05', description: "error: data exception - input failed validation. Invalid input 'null' for field 'user_agent'." })
        }
        this.userAgent = agent.slice(0, 500)
        this.#filter = filterOf(extra, this.#filter)
        const own = !this.#atLeast(5, 1)
        if (own) await this.#signIn(extra)
        else this.#state = 'AUTHENTICATION'
        const patch = extra.get('patch_bolt')
        const utc = this.#major === 4 && this.#minor >= 3 && Array.isArray(patch) && patch.includes('utc')
        if (utc) {
          this.#utc = true
          this.#out = new MessageWriter(this.#major, true)
        }
        this.#success({
          server: `Neo4j/${this.#core.version}`, protocol_version: this.#major >= 6 ? `${this.#major}.${this.#minor}` : undefined, connection_id: this.id,
          hints: { 'connection.recv_timeout_seconds': 120, ...(this.#atLeast(5, 8) ? { 'ssr.enabled': true } : {}) }, ...(utc ? { patch_bolt: ['utc'] } : {}),
        })
        return
      }
      case MSG.LOGON:
        allow('AUTHENTICATION')
        await this.#signIn(map(m, 0, 'auth'))
        this.#success(this.#atLeast(5, 8) ? { advertised_address: this.#advertised } : {})
        return
      case MSG.LOGOFF:
        allow('READY')
        this.#state = 'AUTHENTICATION'
        this.user = ''
        this.#success()
        return
      case MSG.TELEMETRY:
        allow('READY')
        this.#success()
        return
      case MSG.RUN: {
        allow('READY', 'TX_READY', 'TX_STREAMING')
        const text = string(m, 0, 'statement'), params = map(m, 1, 'parameters')
        const extra = m.fields[2] === undefined ? new Map<string, unknown>() : map(m, 2, 'metadata')
        const startedAt = performance.now()
        if (this.#tx) {
          const run = this.#tx.run(text, params)
          const qid = ++this.#lastQid
          this.#txRuns.set(qid, { run, rows: 0, database: this.#tx.database, meta: this.#txFilter })
          this.#state = 'TX_STREAMING'
          this.#success({ t_first: Math.round(performance.now() - startedAt), fields: run.columns, qid })
          return
        }
        const request = this.#request(extra)
        const run = this.#core.run(text, params, request)
        this.#auto = { run, rows: 0, database: this.#core.resolve(request.database), meta: filterOf(extra, this.#filter) }
        this.#state = 'STREAMING'
        this.#success({ t_first: Math.round(performance.now() - startedAt), fields: run.columns, ...this.#databaseField(request) })
        return
      }
      case MSG.BEGIN: {
        allow('READY')
        const extra = map(m, 0, 'metadata')
        const request = this.#request(extra)
        this.#tx = this.#core.begin(request)
        this.#txFilter = filterOf(extra, this.#filter)
        this.#lastQid = -1
        this.#state = 'TX_READY'
        this.#success(this.#databaseField(request))
        return
      }
      case MSG.PULL:
      case MSG.DISCARD:
        allow('STREAMING', 'TX_STREAMING')
        await this.#pull(m)
        return
      case MSG.COMMIT:
        allow('TX_READY', 'TX_STREAMING')
        await this.#tx!.open.commit()
        this.#tx = null
        this.#txRuns.clear()
        this.#state = 'READY'
        this.#success({ bookmark: this.#core.bookmark() })
        return
      case MSG.ROLLBACK:
        allow('TX_READY', 'TX_STREAMING')
        this.#undo()
        this.#state = 'READY'
        this.#success()
        return
      case MSG.ROUTE: {
        allow('READY')
        const context = map(m, 0, 'routing'), extra = m.fields[2]
        const name = extra instanceof Map ? extra.get('db') : extra
        const db = typeof name === 'string' ? name : null
        let found: string
        try {
          found = this.#core.resolve(db)
        } catch {
          throw new Neo4jError('Neo.ClientError.Database.DatabaseNotFound', `Unable to get a routing table for database '${db}' because this database does not exist`, {
            gqlStatus: '22000', gqlCause: { gqlStatus: '22N51', description: `error: data exception - graph reference not found. A graph reference with the name \`${db}\` was not found. Verify that the spelling is correct.` },
          })
        }
        const address = context.get('address')
        const addresses = [typeof address === 'string' && address !== '' ? address : this.#advertised]
        this.#success({ rt: { servers: ['WRITE', 'READ', 'ROUTE'].map((role) => ({ addresses, role })), ttl: 300, db: found } })
        return
      }
    }
    throw new Fatal(new Neo4jError('Neo.ClientError.Request.InvalidFormat', `Unknown message 0x${m.tag.toString(16)}`, { gqlStatus: '08N06' }))
  }
  #wrongState(tag: number): Fatal {
    const name = Object.entries(MSG).find(([, t]) => t === tag)?.[0] ?? 'UNKNOWN'
    const text = `${name[0]}${name.slice(1).toLowerCase()}Message`
    const state = this.#state
    return new Fatal(protocolError(`Message of type ${text} cannot be handled by a session in the ${state} state.`, { gqlStatus: '08N10', description: `error: connection exception - invalid server state. Message ${text} cannot be handled by session in the '${state}' state.` }))
  }
  async #signIn(token: ReadonlyMap<string, unknown>): Promise<void> {
    this.user = await this.#core.signIn(token, this.clientAddress.replace(/:\d+$/, ''))
    this.#state = 'READY'
    this.#reader.limit = this.#core.maxMessageBytes
    if (this.#signInTimer) clearTimeout(this.#signInTimer)
    this.#signInTimer = null
  }
  /** From 5.8 on, drivers learn the name of their home database this way. */
  #databaseField(r: RunRequest): Meta {
    return this.#atLeast(5, 8) && r.database === null ? { db: this.#core.resolve(null) } : {}
  }
  #request(extra: ReadonlyMap<string, unknown>): RunRequest {
    const want = <T>(key: string, type: string, ok: (v: unknown) => boolean): T | null => {
      const v = extra.get(key) ?? null
      if (v !== null && !ok(v)) throw protocolError(`Illegal value for field "${key}": Expected ${type}`)
      return v as T | null
    }
    this.#core.checkBookmarks(want<unknown[]>('bookmarks', 'a list of strings', Array.isArray) ?? [])
    const timeout = want<number>('tx_timeout', 'a number', (v) => typeof v === 'number')
    if (timeout !== null && timeout < 0) throw protocolError('Illegal value for field "tx_timeout": Expected a positive number')
    const metadata = want<Map<string, unknown>>('tx_metadata', 'a map', (v) => v instanceof Map)
    const isText = (v: unknown): boolean => typeof v === 'string'
    return {
      user: this.user, origin: { user: this.user, connectionId: this.id, clientAddress: this.clientAddress, protocol: 'bolt' },
      database: want<string>('db', 'a string', isText), readOnly: want<string>('mode', 'a string', isText) === 'r', impersonate: want<string>('imp_user', 'a string', isText),
      ...(timeout === null ? {} : { timeout }), ...(metadata ? { metadata } : {}),
    }
  }

  async #pull(m: Structure): Promise<void> {
    const extra = m.fields[0] === undefined ? new Map<string, unknown>([['n', -1]]) : map(m, 0, 'metadata')
    const n = extra.get('n')
    if (typeof n !== 'number' || (n < 1 && n !== -1)) throw protocolError('Illegal value for field "n": Expected a positive number, or -1 for all')
    let open = this.#auto, qid = -1
    if (this.#tx) {
      const given = extra.get('qid')
      qid = typeof given === 'number' && given >= 0 ? given : this.#lastQid
      open = this.#txRuns.get(qid) ?? null
      if (!open) throw new Neo4jError('Neo.ClientError.Request.InvalidFormat', `No such statement: ${qid}`, { gqlStatus: '08N06', description: 'error: connection exception - protocol error. General network protocol error.' })
    }
    const { run } = open!
    const startedAt = performance.now()
    if (m.tag === MSG.DISCARD && n === -1) await run.discard()
    else {
      let left = n === -1 ? Infinity : n
      const send = m.tag === MSG.PULL
      const sink: RowSink = {
        format: { k: 'bolt', major: this.#major, utc: this.#utc },
        write: async (data, rows) => {
          left -= rows
          open!.rows += rows
          if (!send) return
          await this.#flush()
          await this.#send(data as Uint8Array)
        },
      }
      for (;;) {
        const more = await run.pull(left, (values, ctx) => {
          left--
          open!.rows++
          if (!send) return true
          this.#out.record(values, ctx)
          return this.#out.packer.pos < FLUSH_AT
        }, sink)
        if (!more) break
        await this.#flush()
        if (this.#closed) return
        if (left <= 0) {
          this.#success({ has_more: true })
          return
        }
      }
    }
    if (this.#tx) {
      this.#txRuns.delete(qid)
      if (this.#txRuns.size === 0) this.#state = 'TX_READY'
    } else {
      this.#auto = null
      this.#state = 'READY'
    }
    this.#success(this.#summary(open!, m.tag === MSG.DISCARD, Math.round(performance.now() - startedAt)))
  }
  #summary({ run, rows, database, meta }: Open, discarded: boolean, elapsed: number): Meta {
    const { counters } = run
    const stats: Meta = {}
    for (const [key, name] of COUNTERS) if (counters[key] > 0) stats[name] = counters[key]
    if (Object.keys(stats).length > 0) stats['contains-updates'] = true
    if (counters.systemUpdates > 0) {
      stats['system-updates'] = counters.systemUpdates
      stats['contains-system-updates'] = true
    }
    const shown = run.notifications.filter((x) => passes(x, meta))
    const position = (x: Notification): Meta => (x.position ? { ...x.position } : {})
    const { plan } = run
    const { mode } = run.compiled
    const statuses = (): Meta[] => {
      const own = run.columns.length === 0 || mode === 'explain' ? { gql_status: '00001', status_description: 'note: successful completion - omitted result' }
        : rows > 0 || (discarded && rows === 0) ? { gql_status: '00000', status_description: 'note: successful completion' } : { gql_status: '02000', status_description: 'note: no data' }
      const others = shown.map((x) => ({
        gql_status: x.gqlStatus, status_description: x.statusDescription, neo4j_code: x.code, title: x.title, description: x.description,
        diagnostic_record: { _classification: x.category, _severity: x.severity, ...(x.position ? { _position: position(x) } : {}) },
      }))
      // Missing data comes first, then warnings, then success, then information.
      const rank = (s: { gql_status: string }): number => ['02', '01', '00', '03'].indexOf(s.gql_status.slice(0, 2))
      return [own, ...others].sort((a, b) => rank(a) - rank(b))
    }
    return {
      type: database === SYSTEM ? 's' : run.kind, t_last: elapsed, db: database, stats: Object.keys(stats).length > 0 ? stats : undefined, bookmark: this.#tx ? undefined : this.#core.bookmark(),
      ...(mode !== 'run' && plan ? { [mode === 'explain' ? 'plan' : 'profile']: planTree(plan, run.ctx.profile, run.columns, (x) => mkFloat(x)) } : {}),
      ...(this.#atLeast(5, 6) ? { statuses: statuses() }
        : shown.length > 0 ? { notifications: shown.map((x) => ({ code: x.code, title: x.title, description: x.description, severity: x.severity, ...(this.#atLeast(5, 2) ? { category: x.category } : {}), ...(x.position ? { position: position(x) } : {}) })) } : {}),
    }
  }

  // ---------------------------------------------------------------- ending
  /** Stops what runs. The message that waits for it fails. */
  #interrupt(): void {
    this.#auto?.run.cancel()
    this.#tx?.open.terminate()
  }
  #undo(): void {
    this.#auto?.run.cancel()
    this.#auto = null
    this.#tx?.open.rollback()
    this.#tx = null
    this.#txRuns.clear()
  }
  #fatal(e: Neo4jError): void {
    if (this.#closed) return
    if (this.#major > 0) {
      this.#failure(e)
      this.#socket.write(this.#out.packer.bytes())
    }
    this.close()
  }
  close(): void {
    if (this.#closed) return
    this.#end()
    this.#socket.end()
    // A client that does not close its side must not keep the socket.
    const t = setTimeout(() => this.#socket.destroy(), 1000)
    this.#socket.on('close', () => clearTimeout(t))
  }
  #end(): void {
    if (this.#closed) return
    this.#closed = true
    if (this.#signInTimer) clearTimeout(this.#signInTimer)
    this.#core.connections.delete(this.id)
    this.#queue = []
    this.#undo()
  }
}

/** An error after which the connection is closed. */
class Fatal extends Error {
  readonly error: Neo4jError
  constructor(error: Neo4jError) {
    super(error.message)
    this.error = error
  }
}

function map(m: Structure, i: number, field: string): Map<string, unknown> {
  const v = m.fields[i]
  if (!(v instanceof Map)) throw new Fatal(protocolError(`Illegal value for field "${field}": Expected MAP`))
  return v as Map<string, unknown>
}
function string(m: Structure, i: number, field: string): string {
  const v = m.fields[i]
  if (typeof v !== 'string') throw new Fatal(protocolError(`Illegal value for field "${field}": Expected STRING`))
  return v
}

function filterOf(extra: ReadonlyMap<string, unknown>, base: NotificationFilter): NotificationFilter {
  const severity = extra.get('notifications_minimum_severity')
  const disabled = extra.get('notifications_disabled_classifications') ?? extra.get('notifications_disabled_categories')
  if (typeof severity !== 'string' && !Array.isArray(disabled)) return base
  return { severity: typeof severity === 'string' ? severity.toUpperCase() : base.severity, disabled: Array.isArray(disabled) ? new Set(disabled.map((d) => String(d).toUpperCase())) : base.disabled }
}
function passes(n: Notification, f: NotificationFilter): boolean {
  if (f.severity === 'OFF' || (f.severity === 'WARNING' && n.severity !== 'WARNING')) return false
  return !f.disabled.has(n.category)
}
