import { availableParallelism } from 'node:os'
import { Worker } from 'node:worker_threads'
import { Packer } from '../bolt/packstream.ts'
import { type Exec, type Notification, timedOut } from '../cypher/exec.ts'
import { Neo4jError } from '../errors.ts'
import { most, TooLarge } from '../memory.ts'
import { ChangeEncoder, TokenWriter, writeSnapshot } from '../storage/changes.ts'
import type { Graph } from '../store/graph.ts'
import type { Transaction } from '../store/transaction.ts'
import type { RowFormat, RowSink } from './format.ts'
import { NO_ROOM, type Reply, type Request, type Statement, unflatten } from './messages.ts'
import { writeOrder } from './order.ts'

/** Pieces of the graph that may be under way to the slowest reader. */
const AHEAD = 8
/** Commits are sent together, at the latest after this time or when a statement needs them. */
const SEND_MS = 20
const SEND_BYTES = 1 << 20
/** Readers that were started because they were needed end after this time without work. */
const IDLE_MS = 5 * 60_000
/** Time until another try after there was not enough memory, or a reader failed. */
const RETRY_MS = 60_000

const source = new URL(import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.js', import.meta.url)

const closing = (): Neo4jError => new Neo4jError('Neo.TransientError.General.DatabaseUnavailable', 'The database is closing.', { gqlStatus: '08N09' })
/** The thread that ran the statement has failed. */
export class ReaderLost extends Neo4jError {
  constructor(cause: Error) {
    super('Neo.TransientError.General.DatabaseUnavailable', `The thread that ran the query failed: ${cause.message}`, { cause })
  }
}

/** A statement on a reader thread. */
export class RemoteRun {
  readonly #reader: Reader
  readonly #id: number
  readonly #ctx: Exec
  readonly #stop: Int32Array
  #inbox: Extract<Reply, { id: number }>[] = []
  #wake: (() => void) | null = null
  #error: Error | null = null
  #ended = false

  constructor(reader: Reader, id: number, ctx: Exec, stop: Int32Array) {
    this.#reader = reader
    this.#id = id
    this.#ctx = ctx
    this.#stop = stop
  }
  receive(m: Extract<Reply, { id: number }>): void {
    if (this.#ended) return
    this.#inbox.push(m)
    this.#wake?.()
  }
  /** Gives up on the statement at once, whatever the reader is doing. */
  abort(e: Error): void {
    if (this.#ended) return
    this.#error ??= e
    this.close()
    this.#wake?.()
  }
  /** Reads up to `limit` rows. */
  async pull(limit: number, write: RowSink['write']): Promise<{ more: boolean; heavy: boolean; notifications: Notification[] }> {
    const { deadline, timeoutAsked } = this.#ctx
    // The reader watches the time itself, unless it is stuck in one long step.
    const late = deadline === Infinity ? null : setTimeout(() => this.abort(timedOut(timeoutAsked)), Math.min(Math.max(deadline - Date.now(), 0) + 250, 2 ** 31 - 1))
    this.#reader.send({ k: 'pull', id: this.#id, limit })
    try {
      for (;;) {
        if (this.#error) throw this.#error
        const m = this.#inbox.shift()
        if (m === undefined) {
          await new Promise<void>((r) => (this.#wake = r))
          this.#wake = null
        } else if (m.k === 'rows') {
          await write(m.data, m.rows)
          this.#reader.send({ k: 'used', id: this.#id })
        } else if (m.k === 'page') {
          if (!m.more) this.#end()
          return m
        } else {
          this.#end()
          throw unflatten(m.error)
        }
      }
    } finally {
      if (late) clearTimeout(late)
    }
  }
  #end(): void {
    this.#ended = true
    this.#reader.remove(this.#id)
  }
  close(): void {
    if (this.#ended) return
    this.#end()
    Atomics.store(this.#stop, 0, 1)
    this.#reader.send({ k: 'close', id: this.#id })
  }
}

let lastRun = 0

class Reader {
  readonly #worker: Worker
  readonly #runs = new Map<number, RemoteRun>()
  /** Has the whole graph and can take statements. */
  ready = false
  /** Pieces of the graph that it has taken. */
  got = 0
  waiting: (() => void)[] = []
  failure: Error | null = null
  /** Called when the thread has ended without being asked to. */
  readonly #failed: (r: Reader, e: Error) => void

  constructor(name: string, id: string, failed: (r: Reader, e: Error) => void) {
    this.#failed = failed
    this.#worker = new Worker(source, { name: 'neo4j-typescript reader', workerData: { name, id }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: Math.round(most / 2 ** 20) } })
    this.#worker.on('message', (m: Reply) => this.#receive(m))
    this.#worker.on('error', (e) => this.#fail(e as Error))
    this.#worker.on('exit', () => this.#fail(new Error('The thread ended.')))
    // It does not keep the process alive.
    this.#worker.unref()
  }
  get load(): number {
    return this.#runs.size
  }
  send(m: Request): void {
    if (this.failure === null) this.#worker.postMessage(m)
  }
  #receive(m: Reply): void {
    if (m.k === 'got') this.got++
    else if (m.k === 'ready') this.ready = true
    else {
      this.#runs.get(m.id)?.receive(m)
      return
    }
    this.#wake()
  }
  #wake(): void {
    const all = this.waiting
    this.waiting = []
    for (const f of all) f()
  }
  /** Waits until something has arrived. */
  async wait(): Promise<void> {
    if (this.failure) throw this.failure
    this.#worker.ref()
    await new Promise<void>((r) => this.waiting.push(r))
    if (this.#runs.size === 0) this.#worker.unref()
    if (this.failure) throw this.failure
  }
  start(s: Statement, ctx: Exec): RemoteRun {
    const id = ++lastRun
    const run = new RemoteRun(this, id, ctx, s.stop)
    this.#runs.set(id, run)
    this.#worker.ref()
    this.send({ k: 'run', id, ...s })
    return run
  }
  remove(id: number): void {
    if (this.#runs.delete(id) && this.#runs.size === 0 && this.waiting.length === 0) this.#worker.unref()
  }
  #fail(e: Error): void {
    if (this.failure) return
    this.failure = e
    this.ready = false
    const memory = (e as NodeJS.ErrnoException).code === 'ERR_WORKER_OUT_OF_MEMORY'
    for (const r of [...this.#runs.values()]) r.abort(memory ? new TooLarge() : new ReaderLost(e))
    this.#wake()
    this.#failed(this, e)
  }
  async stop(): Promise<void> {
    this.failure ??= new Error('The reader was stopped.')
    this.ready = false
    for (const r of [...this.#runs.values()]) r.abort(closing())
    this.#wake()
    await this.#worker.terminate()
  }
}

export interface PoolOptions {
  /** Number of threads. `auto`: as many as there are cores and memory for, and only when statements wait for each other. */
  readers: number | 'auto'
  log: (level: 'info' | 'warn' | 'error', message: string) => void
}

/**
 * Threads that run statements which only read, each with its own copy of the graph. The main thread sends them every
 * commit before the next statement, so a statement sees what it would have seen there.
 */
export class ReaderPool {
  readonly #graph: Graph
  readonly #name: string
  readonly #id: string
  readonly #options: PoolOptions
  readonly #encoder: ChangeEncoder
  #readers: Reader[] = []
  #tokens: TokenWriter
  #starting: Promise<void> | null = null
  /** Commits that were not sent yet. */
  #pending: Buffer[] = []
  #pendingBytes = 0
  #timer: ReturnType<typeof setTimeout> | null = null
  #idle: ReturnType<typeof setInterval> | null = null
  #lastUse = 0
  #notBefore = 0
  #closed = false

  constructor(graph: Graph, name: string, id: string, options: PoolOptions) {
    this.#graph = graph
    this.#name = name
    this.#id = id
    this.#options = options
    this.#encoder = new ChangeEncoder(graph)
    this.#tokens = new TokenWriter(graph)
  }
  /** Whether there are copies that have to be told about commits. */
  get active(): boolean {
    return this.#readers.length > 0
  }
  /** Whether a statement could run on a reader now. */
  get ready(): boolean {
    return this.#readers.some((r) => r.ready)
  }
  /** Number of readers that can take statements. */
  get size(): number {
    return this.#readers.filter((r) => r.ready).length
  }

  // ---------------------------------------------------------------- commits
  /** The changes of a transaction in the form that {@link publish} takes. */
  encode(tx: Transaction): Promise<Buffer[]> {
    return this.#encoder.transaction(tx)
  }
  /** Passes on a transaction that has just been applied. */
  publish(changes: readonly Buffer[]): void {
    const names = this.#tokens.fresh()
    const parts = names ? [names, ...changes] : changes
    const size = parts.reduce((n, p) => n + p.length, 0)
    const head = Buffer.allocUnsafe(8)
    head.writeDoubleBE(size)
    this.#pending.push(head, ...parts)
    this.#pendingBytes += size + 8
    if (this.#pendingBytes >= SEND_BYTES) this.#send()
    else if (this.#timer === null) {
      this.#timer = setTimeout(() => this.#send(), SEND_MS)
      this.#timer.unref()
    }
  }
  #send(): void {
    if (this.#timer) clearTimeout(this.#timer)
    this.#timer = null
    if (this.#pending.length === 0) return
    const data = shared(this.#pending, this.#pendingBytes)
    this.#pending = []
    this.#pendingBytes = 0
    for (const r of this.#readers) r.send({ k: 'changes', data })
  }

  // ---------------------------------------------------------------- statements
  /** Starts a statement on the reader that has the least to do. */
  run(text: string, ctx: Exec, format: RowFormat): RemoteRun {
    let best: Reader | null = null
    for (const r of this.#readers) if (r.ready && (best === null || r.load < best.load)) best = r
    this.#send()
    this.#lastUse = Date.now()
    const params = new Packer(1024)
    params.value(ctx.params)
    return best!.start({
      text, params: new Uint8Array(params.bytes()), user: ctx.user, statementTime: ctx.statementTime, transactionTime: ctx.transactionTime, deadline: ctx.deadline, timeoutAsked: ctx.timeoutAsked,
      stop: new Int32Array(new SharedArrayBuffer(4)), format,
    }, ctx)
  }

  // ---------------------------------------------------------------- starting and stopping
  #count(): number {
    const { readers } = this.#options
    if (readers !== 'auto') return readers
    const cores = availableParallelism()
    if (cores < 2) return 0
    // Each reader needs as much memory as the graph does here. At least half of what is free stays free.
    const each = process.memoryUsage().heapUsed * 1.2 + (64 << 20)
    return Math.min(cores, 16, Math.floor(process.availableMemory() / 2 / each))
  }
  /** Starts the readers that are missing. Statements run on the main thread until they are ready. */
  start(): void {
    if (this.#starting !== null || this.#closed || Date.now() < this.#notBefore) return
    const count = this.#count() - this.#readers.length
    if (count <= 0) {
      if (this.#readers.length === 0 && this.#options.readers === 'auto') {
        this.#notBefore = Date.now() + RETRY_MS
        this.#options.log('info', 'Queries are not spread over several cores, because there is not enough free memory for copies of the graph.')
      }
      return
    }
    this.#starting = this.#start(count)
      .catch((e: unknown) => {
        if (this.#closed) return
        this.#notBefore = Date.now() + RETRY_MS
        this.#options.log('warn', `Reader threads could not be started, so queries stay on one core: ${(e as Error).message}`)
        if (this.#options.readers !== 'auto') setTimeout(() => this.start(), RETRY_MS + 1).unref()
      })
      .finally(() => {
        this.#starting = null
      })
  }
  /** Resolves when the readers that are being started are ready or have failed. */
  async started(): Promise<void> {
    await this.#starting
  }
  async #start(count: number): Promise<void> {
    const began = performance.now()
    // Changes from before this moment are in the graph already.
    this.#send()
    const failed = (r: Reader, e: Error): void => {
      this.#readers = this.#readers.filter((x) => x !== r)
      if (this.#closed) return
      this.#options.log('warn', `A reader thread ended: ${e.message}`)
      const full = e.message === NO_ROOM, wait = full ? RETRY_MS : 1000
      if (full) this.#notBefore = Date.now() + RETRY_MS
      if (this.#options.readers !== 'auto') setTimeout(() => this.start(), wait + 1).unref()
    }
    const group = Array.from({ length: count }, () => new Reader(this.#name, this.#id, failed))
    this.#readers.push(...group)
    const all = (m: Request): void => {
      for (const r of group) r.send(m)
    }
    try {
      const graph = this.#graph
      let sent = 0
      const write = async (payload: readonly Buffer[]): Promise<void> => {
        all({ k: 'graph', data: shared(payload, payload.reduce((n, p) => n + p.length, 0)) })
        sent++
        for (const r of group) while (sent - r.got > AHEAD) await r.wait()
      }
      await writeSnapshot(graph, this.#encoder, { format: 1, kind: 'snapshot', segment: 0, id: this.#id, name: this.#name, created: 0 }, write)
      this.#send()
      all({ k: 'complete' })
      const out = new Packer(64 << 10), cursor = graph.nodes.cursor()
      for (let done = false; !done; ) {
        const end = performance.now() + 5
        for (let i = 1; (i & 63) !== 0 || performance.now() < end; i++) {
          const n = cursor.next()
          if (n === null) {
            done = true
            break
          }
          writeOrder(out, n)
        }
        if (out.pos > 0) {
          // The order is of now, so the commits up to now have to come first.
          this.#send()
          all({ k: 'order', data: shared([out.bytes()], out.pos) })
          out.reset()
        }
        await new Promise((r) => setImmediate(r))
        if (this.#closed) throw closing()
      }
      all({ k: 'ready' })
      for (const r of group) while (!r.ready) await r.wait()
      this.#lastUse = Date.now()
      this.#options.log('info', `${count} reader threads started in ${Math.round(performance.now() - began)} ms`)
      if (this.#options.readers === 'auto' && this.#idle === null) {
        this.#idle = setInterval(() => {
          if (Date.now() - this.#lastUse > IDLE_MS && this.#readers.every((r) => r.load === 0)) void this.#stop()
        }, IDLE_MS / 5)
        this.#idle.unref()
      }
    } catch (e) {
      this.#readers = this.#readers.filter((r) => !group.includes(r))
      await Promise.all(group.map((r) => r.stop()))
      throw e
    }
  }
  async #stop(): Promise<void> {
    if (this.#idle) clearInterval(this.#idle)
    if (this.#timer) clearTimeout(this.#timer)
    this.#idle = this.#timer = null
    this.#pending = []
    this.#pendingBytes = 0
    const all = this.#readers
    this.#readers = []
    await Promise.all(all.map((r) => r.stop()))
  }
  async close(): Promise<void> {
    this.#closed = true
    await this.#stop()
    await this.#starting
  }
}

/** One copy that all threads can read. */
function shared(parts: readonly Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(new SharedArrayBuffer(size))
  let p = 0
  for (const x of parts) {
    out.set(x, p)
    p += x.length
  }
  return out
}
