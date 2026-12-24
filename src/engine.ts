import { randomBytes } from 'node:crypto'
import { Neo4jError, withQueryContext } from './errors.ts'
import type { Command } from './cypher/ast.ts'
import type { Procedure } from './cypher/calls.ts'
import { schemaCommand } from './cypher/commands.ts'
import { type AdminServices, type DatabaseServices, Exec, type Notification, type Row, type RowSource, timedOut, YIELD } from './cypher/exec.ts'
import type { Plan } from './cypher/operators.ts'
import { parse } from './cypher/parser.ts'
import { planQuery, type QueryPlan } from './cypher/planner.ts'
import { BUILT_IN } from './cypher/procedures.ts'
import { positionOf } from './cypher/scope.ts'
import { warningsFor } from './cypher/warnings.ts'
import type { RowSink } from './readers/format.ts'
import { roomForGraph, TooLarge } from './memory.ts'
import { ReaderPool, type RemoteRun, ReaderLost } from './readers/pool.ts'
import { Graph, lookupIndexes } from './store/graph.ts'
import { Transaction, WriteCounters } from './store/transaction.ts'
import { VectorIndex } from './store/vector.ts'

/** Where committed changes are kept. */
export interface Storage {
  /** Makes a transaction durable. The graph changes only after this resolves. Returns what was written. */
  write(tx: Transaction): Promise<Buffer[]>
  /** Called after a transaction was applied. */
  applied(tx: Transaction): void
  close(): Promise<void>
}

export interface EngineOptions {
  name?: string
  /** Identifies the database in element ids. */
  id?: string
  graph?: Graph
  storage?: Storage | null
  created?: Date
  /** Largest number of cached query plans. */
  planCacheSize?: number
  openText?: (url: string) => AsyncIterable<string>
  /** Threads for statements that only read. Default 0. */
  readers?: number | 'auto'
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

export type CompiledStatement =
  | { k: 'query'; mode: 'run' | 'explain' | 'profile'; plan: QueryPlan }
  | { k: 'command'; mode: 'run' | 'explain' | 'profile'; command: Command }

export interface RunOptions {
  /** Runs inside this transaction. Without it the statement gets its own, committed at the end. */
  tx?: Transaction
  user?: string
  origin?: Origin
  metadata?: Map<string, unknown>
  /** Milliseconds after which the statement is stopped. */
  timeout?: number | undefined
  /** Used when the statement does not set a time. */
  defaultTimeout?: number | undefined
  readOnly?: boolean
  statementTime?: Date
  transactionTime?: Date
}

/** Who started a transaction, as shown by SHOW TRANSACTIONS. */
export interface Origin {
  user?: string
  connectionId?: string
  clientAddress?: string
  protocol?: string
}

/** One entry of SHOW TRANSACTIONS. */
export interface RunningTransaction {
  readonly id: string
  readonly startedAt: Date
  readonly origin: Origin
  readonly metadata: Map<string, unknown>
  /** Statement that runs now, or ran last. */
  readonly statement: Execution | null
  terminate(error?: Neo4jError): void
}

/** Handles commands that are about users rather than the graph. */
export type AdminCommand = Exclude<Command, { k: 'createIndex' | 'dropIndex' | 'createConstraint' | 'dropConstraint' }>

/** One graph with everything needed to run Cypher on it. */
const listed = (names: readonly string[]): string => names.map((n) => `$\`${n}\``).join(names.length > 2 ? ', ' : ' and ')

export class Engine implements DatabaseServices {
  readonly name: string
  readonly id: string
  readonly created: Date
  readonly graph: Graph
  readonly procedures = new Map<string, Procedure>(BUILT_IN)
  admin: AdminServices
  /** Runs user management commands; not available without a server. */
  adminCommand: ((command: AdminCommand, ctx: Exec, text: string) => Promise<number>) | null = null
  readonly #storage: Storage | null
  readonly #plans = new Map<string, CompiledStatement>()
  readonly #planCacheSize: number
  readonly #openText: ((url: string) => AsyncIterable<string>) | null
  readonly running = new Set<Execution>()
  readonly transactions = new Map<string, RunningTransaction>()
  #lastTransaction = 0
  /** Set once writing is no longer safe. */
  failure: Neo4jError | null = null
  #building: ReturnType<typeof setImmediate> | null = null
  #closed = false
  #commits = new Set<Promise<unknown>>()
  readonly readers: ReaderPool | null
  /** Statements that have used more than one turn of the main thread. */
  readonly #long = new Set<Execution>()

  constructor(options: EngineOptions = {}) {
    this.name = options.name ?? 'neo4j'
    this.id = options.id ?? randomUuid()
    this.created = options.created ?? new Date()
    this.graph = options.graph ?? new Graph()
    if (!options.graph) for (const d of lookupIndexes()) this.graph.addIndex(d)
    this.#storage = options.storage ?? null
    this.#planCacheSize = options.planCacheSize ?? 1000
    this.#openText = options.openText ?? null
    this.admin = {
      databases: () => [{ name: this.name, type: 'standard', aliases: [], access: 'read-write', address: '', role: 'primary', writer: true, requestedStatus: 'online', currentStatus: 'online', statusMessage: '', default: true, home: true, constituents: [] }],
      users: () => [],
      transactions: () => [...this.transactions.values()].map((t) => this.#describe(t)),
      terminate: (id) => {
        const t = this.transactions.get(id)
        t?.terminate()
        return { id, username: t ? (t.origin.user ?? 'neo4j') : null, message: t ? 'Transaction terminated.' : 'Transaction not found.' }
      },
      settings: () => [],
      connections: () => [],
      killConnection: () => null,
      address: () => '',
    }
    this.#buildIndexes()
    const { readers = 0, log = () => {} } = options
    this.readers = readers === 0 ? null : new ReaderPool(this.graph, this.name, this.id, { readers, log })
    if (readers !== 'auto') this.readers?.start()
  }

  /** Notes that a statement takes long. Returns `true` when a reader thread can take it over. */
  long(e: Execution): boolean {
    if (this.readers === null) return false
    if (this.readers.ready) return true
    this.#long.add(e)
    // One statement at a time has the main thread for itself.
    if (e.movable && [...this.#long].some((x) => x !== e && x.busy)) this.readers.start()
    return false
  }
  ended(e: Execution): void {
    this.running.delete(e)
    this.#long.delete(e)
  }

  /** Lists a transaction until the returned function is called. */
  register(t: Omit<RunningTransaction, 'id'>): { id: string; end: () => void } {
    const id = `${this.name}-transaction-${++this.#lastTransaction}`
    this.transactions.set(id, Object.defineProperty(t, 'id', { value: id }) as RunningTransaction)
    return { id, end: () => void this.transactions.delete(id) }
  }
  #describe(t: RunningTransaction): Record<string, unknown> {
    const s = t.statement
    const running = s !== null && !s.finished
    return {
      database: this.name, transactionId: t.id, currentQueryId: running ? `query-${s.id}` : '', connectionId: t.origin.connectionId ?? '', clientAddress: t.origin.clientAddress ?? '', username: t.origin.user ?? 'neo4j',
      currentQuery: running ? s.shownText : '', startTime: t.startedAt, queryStart: s?.startedAt, status: s?.ctx.abort ? 'Terminated' : s?.waitingForLock ? 'Blocked' : 'Running', metaData: new Map(t.metadata),
      parameters: running && s.shownText === s.text ? new Map(s.ctx.params) : new Map(), protocol: t.origin.protocol ?? 'embedded', activeLockCount: s?.ctx.tx.lockKeys.length ?? 0,
    }
  }

  openText(url: string): AsyncIterable<string> {
    if (!this.#openText) throw new Neo4jError('Neo.ClientError.Statement.ExternalResourceFailed', 'LOAD CSV is turned off. Set `importDir` or `allowCsvFromUrls` to use it.', { gqlStatus: '22N43' })
    return this.#openText(url)
  }

  // ---------------------------------------------------------------- transactions
  begin(): Transaction {
    if (this.#closed) throw new Neo4jError('Neo.TransientError.General.DatabaseUnavailable', 'The database is closed.', { gqlStatus: '08N09' })
    return new Transaction(this.graph)
  }
  /** Makes the changes durable and visible. Rolls back when that is not possible. */
  async commit(tx: Transaction): Promise<void> {
    if (tx.state !== 'open') throw new Neo4jError('Neo.ClientError.Transaction.TransactionNotFound', 'The transaction has already ended.', { gqlStatus: '25N08' })
    if (!tx.hasChanges && tx.schema.length === 0) {
      tx.rollback()
      return
    }
    let changes: Buffer[] | null = null
    try {
      if (this.failure) throw this.failure
      const { counters: c } = tx
      if (c.nodesCreated + c.relationshipsCreated > c.nodesDeleted + c.relationshipsDeleted) roomForGraph(c.nodesCreated, c.relationshipsCreated)
      tx.validate()
      tx.state = 'committing'
      if (this.#storage) {
        const write = this.#storage.write(tx)
        this.#commits.add(write)
        try {
          changes = await write
        } finally {
          this.#commits.delete(write)
        }
      }
      // Nothing may happen between this and `apply`, or a copy that starts then would miss the changes.
      if (this.readers?.active) changes ??= await this.readers.encode(tx)
    } catch (e) {
      tx.state = 'open'
      tx.rollback()
      throw e
    }
    tx.apply()
    this.graph.lastTxId++
    if (this.readers?.active) this.readers.publish(changes!)
    this.#storage?.applied(tx)
    this.#buildIndexes()
  }

  /** Goes on with the indexes after the graph was changed from outside. */
  catchUp(): void {
    this.#buildIndexes()
  }
  /** Fills new indexes and links new vectors in short steps between other work. */
  #buildIndexes(): void {
    if (this.#building !== null || this.#closed) return
    const more = this.#indexWork(20)
    if (more) {
      const again = (): void => {
        this.#building = this.#indexWork(6) && !this.#closed ? setImmediate(again) : null
      }
      this.#building = setImmediate(again)
    }
  }
  #indexWork(ms: number): boolean {
    const end = performance.now() + ms
    for (const index of this.graph.indexes.values()) {
      if (index.failure !== null) continue
      if (index.filled !== Infinity) {
        try {
          if (!this.graph.fillIndex(index, Math.max(end - performance.now(), 1))) return true
        } catch (e) {
          index.failure = e instanceof Error ? e.message : String(e)
        }
      }
      if (index.data instanceof VectorIndex && index.data.work(Math.max(end - performance.now(), 1))) return true
    }
    return false
  }
  /** Resolves when all indexes are ready. */
  async indexesReady(): Promise<void> {
    while (this.#building !== null) await new Promise((r) => setImmediate(r))
  }

  // ---------------------------------------------------------------- statements
  compile(text: string): CompiledStatement {
    const cached = this.#plans.get(text)
    if (cached && this.#fresh(cached)) {
      this.#plans.delete(text)
      this.#plans.set(text, cached)
      return cached
    }
    let out: CompiledStatement
    try {
      const s = parse(text)
      out = s.k === 'query' ? { k: 'query', mode: s.mode, plan: planQuery(this.graph, text, s.query, this.procedures, this.name) } : { k: 'command', mode: s.mode, command: s.command }
    } catch (e) {
      if (e instanceof RangeError && /call stack/i.test(e.message)) throw new Neo4jError('Neo.ClientError.Statement.SyntaxError', 'The query is nested too deeply', { gqlStatus: '42001', compileTime: true })
      throw e instanceof Neo4jError ? locate(e, text) : e
    }
    // Commands may hold a password, and are quick to parse.
    if (out.k === 'command') return out
    this.#plans.set(text, out)
    if (this.#plans.size > this.#planCacheSize) this.#plans.delete(this.#plans.keys().next().value!)
    return out
  }
  #fresh(s: CompiledStatement): boolean {
    if (s.k !== 'query') return true
    if (s.plan.schemaVersion !== this.graph.schemaVersion) return false
    if (s.plan.estimatedFor < 0) return true
    const now = this.graph.nodes.size + this.graph.rels.size
    return Math.max(now, s.plan.estimatedFor) <= 4 * Math.min(now, s.plan.estimatedFor) + 256
  }
  /** Drops cached plans, for example after procedures changed. */
  clearPlans(): number {
    const n = this.#plans.size
    this.#plans.clear()
    return n
  }

  run(text: string, params: ReadonlyMap<string, unknown>, options: RunOptions = {}): Execution {
    const compiled = this.compile(text)
    if (compiled.k === 'query' && compiled.mode !== 'explain') {
      const missing = [...compiled.plan.params].filter((p) => !params.has(p))
      if (missing.length > 0) {
        throw new Neo4jError('Neo.ClientError.Statement.ParameterMissing', `Expected parameter(s): ${missing.join(', ')}`, {
          gqlStatus: '42001', compileTime: true, detail: 'MissingParameter',
          gqlCause: { gqlStatus: '42N81', description: `error: syntax error or access rule violation - missing request parameter. Expected ${listed(missing)}, but got ${params.size === 0 ? 'nothing' : listed([...params.keys()])}.` },
        })
      }
    }
    return new Execution(this, text, compiled, params, options)
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    if (this.#building !== null) clearImmediate(this.#building)
    const closing = new Neo4jError('Neo.TransientError.General.DatabaseUnavailable', 'The database is closing.', { gqlStatus: '08N09' })
    for (const t of [...this.transactions.values()]) t.terminate(closing)
    for (const e of [...this.running]) e.abort(closing)
    await Promise.allSettled([...this.#commits])
    await this.readers?.close()
    await this.#storage?.close()
  }
}

function randomUuid(): string {
  const b = randomBytes(16)
  b[6] = (b[6]! & 0x0f) | 0x40
  b[8] = (b[8]! & 0x3f) | 0x80
  const h = b.toString('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/** Fills in line and column, and shows the place in the query. */
function locate(e: Neo4jError, text: string): Neo4jError {
  if (!e.position) return e
  const position = positionOf(text, Math.min(e.position.offset, text.length))
  return withQueryContext(
    new Neo4jError(e.code, e.message, {
      gqlStatus: e.gqlStatus, description: e.gqlStatusDescription, position, compileTime: true, ...(e.gqlCause ? { gqlCause: e.gqlCause } : {}), ...(e.detail ? { detail: e.detail } : {}),
    }),
    text,
  )
}

const terminated = (): Neo4jError =>
  new Neo4jError('Neo.ClientError.Transaction.Terminated', 'The transaction has been terminated. Retry your operation in a new transaction, and you should see a successful result. Explicitly terminated by the user.', { gqlStatus: '25N05' })

/** A transaction of several statements. After an error only {@link rollback} is left. */
export class OpenTransaction implements RunningTransaction {
  readonly id: string
  readonly engine: Engine
  readonly tx: Transaction
  readonly startedAt = new Date()
  readonly origin: Origin
  readonly metadata: Map<string, unknown>
  statement: Execution | null = null
  /** Why the transaction cannot go on. */
  failure: Neo4jError | null = null
  ended = false
  readonly #deadline: number
  readonly #asked: boolean
  readonly #timer: ReturnType<typeof setTimeout> | null
  readonly #open = new Set<Execution>()
  readonly #end: () => void

  constructor(engine: Engine, options: { origin?: Origin; metadata?: Map<string, unknown>; timeout?: number | undefined; defaultTimeout?: number | undefined; readOnly?: boolean } = {}) {
    this.engine = engine
    this.tx = engine.begin()
    this.tx.readOnly = options.readOnly ?? false
    this.origin = options.origin ?? {}
    this.metadata = options.metadata ?? new Map()
    const timeout = options.timeout ?? options.defaultTimeout
    this.#asked = options.timeout !== undefined
    this.#deadline = timeout !== undefined && timeout > 0 ? Date.now() + timeout : Infinity
    // Locks of a transaction that nobody continues are given back at the deadline.
    this.#timer = this.#deadline === Infinity ? null : setTimeout(() => this.terminate(timedOut(this.#asked)), Math.min(timeout!, 2 ** 31 - 1))
    const { id, end } = engine.register(this)
    this.id = id
    this.#end = end
  }
  #check(): void {
    if (this.failure) throw this.failure
    if (this.ended) throw new Neo4jError('Neo.ClientError.Transaction.TransactionNotFound', 'The transaction has already ended.', { gqlStatus: '25N08' })
  }
  run(text: string, params: ReadonlyMap<string, unknown>): Execution {
    this.#check()
    try {
      const e = this.engine.run(text, params, { tx: this.tx, origin: this.origin, metadata: this.metadata, transactionTime: this.startedAt })
      e.ctx.deadline = this.#deadline
      e.ctx.timeoutAsked = this.#asked
      this.statement = e
      this.#open.add(e)
      e.onEnd = (error) => {
        this.#open.delete(e)
        if (error !== null) this.#fail(error)
      }
      return e
    } catch (e) {
      this.#fail(e)
      throw e
    }
  }
  /** Ends the transaction with an error that happened around it. */
  fail(e: unknown): void {
    this.#fail(e)
  }
  /** A failed statement may have done half its work, so the whole transaction is undone. */
  #fail(e: unknown): void {
    if (this.ended || this.failure) return
    this.failure = e instanceof Neo4jError ? e : new Neo4jError('Neo.DatabaseError.General.UnknownError', e instanceof Error ? e.message : String(e), { cause: e })
    this.#undo()
  }
  #undo(): void {
    if (this.#timer) clearTimeout(this.#timer)
    for (const s of this.#open) s.cancel()
    this.tx.rollback()
    this.#end()
  }
  async commit(): Promise<void> {
    this.#check()
    // Statements that were not read to the end still have work to do.
    for (const s of [...this.#open]) await s.discard()
    this.#check()
    this.ended = true
    if (this.#timer) clearTimeout(this.#timer)
    try {
      await this.engine.commit(this.tx)
    } finally {
      this.#end()
    }
  }
  rollback(): void {
    if (this.ended) return
    this.ended = true
    if (!this.failure) this.#undo()
  }
  terminate(error: Neo4jError = terminated()): void {
    if (this.ended || this.failure) return
    const busy = [...this.#open].filter((s) => s.busy)
    if (busy.length === 0) this.#fail(error)
    else for (const s of busy) s.abort(error)
  }
}

let statementId = 0
/** A statement that takes longer than this is worth the way to another thread. */
export const HEAVY_MS = 8
const REFUSE_MS = 5 * 60_000

/** One statement on its way through the engine. */
export class Execution {
  readonly engine: Engine
  readonly text: string
  readonly compiled: CompiledStatement
  readonly ctx: Exec
  readonly columns: readonly string[]
  readonly kind: 'r' | 'rw' | 'w' | 's'
  readonly started = performance.now()
  readonly startedAt = new Date()
  readonly id = ++statementId
  /** Counters of this statement alone. */
  counters = new WriteCounters()
  finished = false
  /** Called once at the end, with the error if there was one. */
  onEnd: ((error: unknown) => void) | null = null
  readonly #own: boolean
  readonly #before: WriteCounters
  #source: RowSource | null = null
  #output: readonly number[] = []
  #peeked: Row | null = null
  #stopWaiting: (() => void) | null = null
  #busy = false
  #unregister: (() => void) | null = null
  /** Set while a reader thread computes the rows. */
  #remote: RemoteRun | null = null
  /** Whether rows have been computed here, so that the statement has to stay. */
  #settled = false
  #busySince = 0
  /** Time it took on this thread. */
  busyMs = 0

  constructor(engine: Engine, text: string, compiled: CompiledStatement, params: ReadonlyMap<string, unknown>, options: RunOptions) {
    this.engine = engine
    this.text = text
    this.compiled = compiled
    this.#own = options.tx === undefined
    const tx = options.tx ?? engine.begin()
    if (options.readOnly) tx.readOnly = true
    this.#before = { ...tx.counters }
    this.ctx = new Exec({
      tx, db: engine, params, user: options.user ?? options.origin?.user ?? 'neo4j', implicit: this.#own, ...(options.metadata ? { txMetadata: options.metadata } : {}), ...(options.transactionTime ? { transactionTime: options.transactionTime } : {}), ...(options.statementTime ? { statementTime: options.statementTime } : {}),
    })
    const timeout = options.timeout ?? options.defaultTimeout
    if (timeout !== undefined && timeout > 0) this.ctx.deadline = Date.now() + timeout
    this.ctx.timeoutAsked = options.timeout !== undefined
    if (compiled.k === 'query') {
      const { plan } = compiled
      this.columns = plan.columns
      this.kind = plan.kind
      this.#output = plan.output
      if (compiled.mode === 'profile') this.ctx.profile = new Map()
      this.ctx.notifications.push(...warningsFor(plan.warnings, engine.graph, text, engine.name))
      if (plan.ownTransactions && !this.#own) {
        throw new Neo4jError('Neo.DatabaseError.Transaction.TransactionStartFailed', "A query with 'CALL { ... } IN TRANSACTIONS' can only be executed in an implicit transaction, but tried to execute in an explicit transaction.", { gqlStatus: '25N17' })
      }
      if (compiled.mode !== 'explain') this.#open(plan)
    } else {
      this.columns = []
      this.kind = 's'
      if (compiled.mode !== 'explain') this.#source = this.#command(compiled.command)
    }
    engine.running.add(this)
    if (this.#own) {
      this.#unregister = engine.register({
        startedAt: this.startedAt, origin: options.origin ?? { user: this.ctx.user }, metadata: this.ctx.txMetadata, statement: this,
        terminate: (error) => (error ? this.abort(error) : this.cancel()),
      }).end
    }
  }
  /** `true` while another transaction holds a lock that this statement needs. */
  get waitingForLock(): boolean {
    return this.#stopWaiting !== null
  }
  /** The text without passwords. */
  get shownText(): string {
    const { compiled, text } = this
    if (compiled.k !== 'command' || !('password' in compiled.command || compiled.command.k === 'alterCurrentUser')) return text
    return text.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/gs, "'******'")
  }
  #command(c: Command): RowSource {
    const { ctx, engine, text } = this
    if (c.k === 'createIndex' || c.k === 'dropIndex' || c.k === 'createConstraint' || c.k === 'dropConstraint') {
      const step = schemaCommand(c, ctx, text)
      return {
        next: () => {
          try {
            return step() ? null : YIELD
          } catch (e) {
            if (!(e instanceof Error) && typeof e === 'object' && e !== null && 'ready' in e) {
              ctx.wait = (e as { ready: Promise<void> }).ready
              ctx.lockWait = true
              return YIELD
            }
            throw e
          }
        },
      }
    }
    if (c.k === 'unsupportedAdmin' || !engine.adminCommand) {
      throw new Neo4jError('Neo.ClientError.Statement.UnsupportedAdministrationCommand', `Unsupported administration command: ${text.trim()}`, { gqlStatus: '51N27' })
    }
    let started = false
    let error: unknown = null
    return {
      next: () => {
        if (error) throw error
        if (started) return null
        started = true
        ctx.wait = engine.adminCommand!(c, ctx, text).then(
          (n) => void (ctx.tx.counters.systemUpdates += n),
          (e: unknown) => void (error = e),
        )
        return YIELD
      },
    }
  }
  get plan(): Plan | null {
    return this.compiled.k === 'query' ? this.compiled.plan.plan : null
  }
  get notifications(): readonly Notification[] {
    return this.ctx.notifications
  }

  /**
   * Computes up to `limit` rows and hands their values to `emit`. Resolves to `true` when there are more.
   * At the end the statement's own transaction is committed. When `emit` returns `false`, stops early; call again to go on.
   * With a `sink` the rows may come from another thread. They then go there, and not to `emit`.
   */
  async pull(limit: number, emit: (values: unknown[], ctx: Exec) => unknown, sink?: RowSink): Promise<boolean> {
    if (this.finished) return false
    if (this.#busy) throw new Neo4jError('Neo.ClientError.Request.Invalid', 'This statement is already being read.', { gqlStatus: '08N06' })
    this.#busy = true
    const { ctx } = this
    const output = this.#output
    let count = 0
    this.#busySince = performance.now()
    try {
      const plan = this.compiled.k === 'query' ? this.compiled.plan : null
      if (plan !== null && this.#remote === null && !this.#settled && plan.heavy && sink && this.movable) {
        if (this.engine.readers?.ready) this.#move(sink)
        else if (plan.refusedUntil > Date.now()) throw new TooLarge()
      }
      if (this.#remote !== null) {
        const more = await this.#pullRemote(limit, sink)
        if (more !== null) return more
      }
      this.#settled ||= !sink
      ctx.startSlice()
      for (;;) {
        let row = this.#peeked
        if (row !== null) this.#peeked = null
        else row = this.#source === null ? null : this.#source.next()
        if (row === null) break
        if (row === YIELD) {
          if (ctx.wait === null && this.engine.long(this) && !this.#settled && this.movable) {
            plan!.heavy = true
            this.#move(sink!)
            const more = await this.#pullRemote(limit, sink)
            if (more !== null) return more
            ctx.startSlice()
            continue
          }
          await this.#pause()
          continue
        }
        this.#settled = true
        if (count >= limit) {
          this.#peeked = row
          return true
        }
        const values = new Array<unknown>(output.length)
        for (let i = 0; i < output.length; i++) values[i] = row[output[i]!]
        const go = emit(values, ctx)
        count++
        if (go === false) return true
        if (ctx.tick()) await this.#pause()
      }
      await this.#finish()
      return false
    } catch (e) {
      const error = this.#explainError(e)
      this.#fail(error)
      throw error
    } finally {
      this.#busy = false
      if (this.#remote === null) {
        this.busyMs += performance.now() - this.#busySince
        if (this.finished && this.movable) (this.compiled as { plan: QueryPlan }).plan.heavy = this.busyMs > HEAVY_MS
      }
    }
  }
  /** Whether another thread could run this: it only reads, and nothing it reads is known here alone. */
  get movable(): boolean {
    const { compiled, ctx } = this
    return compiled.k === 'query' && compiled.mode === 'run' && this.kind === 'r' && !compiled.plan.local && !ctx.tx.hasChanges && (this.#own || ctx.tx.readOnly)
  }
  #open(plan: QueryPlan): void {
    this.#source = plan.plan.open(this.ctx, new Array<unknown>(plan.slots).fill(null))
  }
  #move(sink: RowSink): void {
    this.#source?.close?.()
    this.#source = null
    this.#remote = this.engine.readers!.run(this.text, this.ctx, sink.format)
  }
  /** `null` when the thread was lost before it returned rows: the statement then starts again on this one. */
  async #pullRemote(limit: number, sink: RowSink | undefined): Promise<boolean | null> {
    const { plan } = this.compiled as { plan: QueryPlan }
    try {
      const { more, heavy, notifications } = await this.#remote!.pull(limit, (data, rows) => {
        this.#settled = true
        // The rows may be kept here.
        this.ctx.memory.check(performance.now())
        return sink?.write(data, rows)
      })
      if (more) return true
      plan.heavy = heavy
      // The notes about the text were made here as well.
      this.ctx.notifications.push(...notifications.slice(this.ctx.notifications.length))
    } catch (e) {
      if (e instanceof TooLarge) plan.refusedUntil = Date.now() + REFUSE_MS
      if (!(e instanceof ReaderLost) || this.#settled) throw e
      this.#remote = null
      this.#settled = true
      this.#open(plan)
      return null
    }
    await this.#finish()
    return false
  }
  async #pause(): Promise<void> {
    this.busyMs += performance.now() - this.#busySince
    try {
      await this.#paused()
    } finally {
      this.#busySince = performance.now()
    }
  }
  async #paused(): Promise<void> {
    const { ctx } = this
    const { wait } = ctx
    ctx.wait = null
    if (wait === null) await new Promise<void>((r) => setImmediate(r))
    else if (!ctx.lockWait) await wait
    else {
      ctx.lockWait = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const given = new Promise<void>((r) => {
        this.#stopWaiting = r
        if (ctx.deadline !== Infinity) timer = setTimeout(r, Math.max(ctx.deadline - Date.now() + 1, 0))
      })
      try {
        await Promise.race([wait, given])
      } finally {
        this.#stopWaiting = null
        if (timer) clearTimeout(timer)
      }
    }
    if (ctx.abort) throw ctx.abort
    ctx.startSlice()
    if (Date.now() > ctx.deadline) ctx.checkNow()
  }
  #explainError(e: unknown): unknown {
    if (e instanceof RangeError && /call stack/i.test(e.message)) return new Neo4jError('Neo.TransientError.General.StackOverFlowError', 'The query is nested too deeply to run.', { cause: e })
    if (e instanceof RangeError && /Invalid (array|string) length|Array buffer allocation/i.test(e.message)) return new Neo4jError('Neo.TransientError.General.OutOfMemoryError', `The query needs more memory than one value can use: ${e.message}`, { cause: e })
    return e
  }
  async #finish(): Promise<void> {
    const { ctx } = this
    const { tx } = ctx
    if (this.#own) {
      const explain = this.compiled.mode === 'explain'
      if (explain) tx.rollback()
      else await this.engine.commit(tx)
    }
    for (const k of Object.keys(this.counters) as (keyof WriteCounters)[]) {
      this.counters[k] = tx.counters[k] - this.#before[k] + ctx.extraCounters.reduce((n, c) => n + c[k], 0)
    }
    this.#end()
  }
  #end(error: unknown = null): void {
    if (this.finished) return
    this.finished = true
    this.#source = null
    this.#peeked = null
    this.engine.ended(this)
    this.#remote?.close()
    this.#unregister?.()
    this.onEnd?.(error)
  }
  get busy(): boolean {
    return this.#busy
  }
  #fail(error: unknown = null): void {
    if (this.finished) return
    this.#source?.close?.()
    if (this.#own && this.ctx.tx.state !== 'committing') this.ctx.tx.rollback()
    this.#end(error)
  }
  /** Ends early. The statement's own transaction is rolled back when it has written nothing, else completed. */
  async discard(): Promise<void> {
    if (this.finished) return
    if (this.kind === 'r') {
      this.#fail()
      return
    }
    await this.pull(Infinity, () => {})
  }
  /** Stops the statement and undoes what its own transaction did. */
  cancel(): void {
    if (this.#busy) this.abort(terminated())
    else this.#fail()
  }
  abort(error: Neo4jError): void {
    this.ctx.abort = error
    if (this.#busy && this.#remote !== null) this.#remote.abort(error)
    else if (this.#stopWaiting) this.#stopWaiting()
    else if (!this.#busy) this.#fail(error)
  }
}
