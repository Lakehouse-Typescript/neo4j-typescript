import { createReadStream } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { createGunzip } from 'node:zlib'
import { aborted, type Cursor, Database, type PlanDescription, type QueryOptions, type Summary, Transaction, type TransactionOptions } from './api.ts'
import { readEntity } from './bolt/entities.ts'
import { Unpacker } from './bolt/packstream.ts'
import type { Procedure, ProcedureField } from './cypher/calls.ts'
import type { Exec } from './cypher/exec.ts'
import { elementIdOf } from './cypher/functions.ts'
import type { Plan } from './cypher/operators.ts'
import { Engine, type Execution, OpenTransaction } from './engine.ts'
import { Neo4jError } from './errors.ts'
import { FileStorage } from './storage/store.ts'
import { NodeRecord, PathRecord, RelRecord } from './store/records.ts'
import { fromEngine, Node, Path, type Properties, Relationship, setKey, toEngine, toParams } from './values/js.ts'

export interface DatabaseOptions {
  /** Directory for the data, created when needed. Without it the database lives in memory only. */
  path?: string
  /** Name of a new database. Default `neo4j`. */
  name?: string
  /**
   * Waits until a commit is on the disk before it is reported. Default `true`. With `false` a power cut can lose
   * the last second; a crash of the process alone loses nothing.
   */
  fsync?: boolean
  /** Size of the log at which a new snapshot is written in the background. Default 64 MB. */
  checkpointBytes?: number
  /** Milliseconds a statement or transaction may take unless it says otherwise. Default: no limit. */
  timeout?: number
  /** Directory that `LOAD CSV` may read with `file:///` addresses. Without it files cannot be read. */
  importDir?: string
  /** Lets `LOAD CSV` read `http` and `https` addresses. Default `false`. */
  allowCsvFromUrls?: boolean
  /**
   * Threads that run statements which only read, so that long ones use several cores. Each one keeps a copy of the
   * graph, so memory grows with their number. `'auto'` starts them when long statements overlap, as many as there are
   * cores and free memory for, and ends them when they have had nothing to do for a while. Default: 0 for
   * {@link openDatabase}, `'auto'` for a server.
   */
  readers?: number | 'auto'
  /** Your own procedures. See {@link defineProcedure}. */
  procedures?: readonly CustomProcedure[]
  /** Receives messages about recovery, snapshots and disk errors. Default: errors go to `console.error`. */
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

export interface CustomProcedure {
  name: string
  description?: string
  /** Arguments with their Cypher types, such as `{ since: 'DATE', limit: 'INTEGER' }`. */
  args?: Record<string, string>
  /** Columns with their Cypher types. */
  yields: Record<string, string>
  /** Returns the rows. Synchronous: it runs inside the statement. */
  run(args: Record<string, unknown>): Iterable<Record<string, unknown>>
}
/**
 * Describes a procedure that queries can `CALL`.
 *
 * @example
 * const db = await openDatabase({
 *   procedures: [defineProcedure({
 *     name: 'text.words', args: { text: 'STRING' }, yields: { word: 'STRING' },
 *     run: ({ text }) => String(text).split(' ').map((word) => ({ word })),
 *   })],
 * })
 * await db.query("CALL text.words('a b') YIELD word RETURN word")
 */
export function defineProcedure(p: CustomProcedure): CustomProcedure {
  return p
}
function procedureOf(p: CustomProcedure): Procedure {
  const list = (o: Record<string, string>): ProcedureField[] => Object.entries(o).map(([name, type]) => ({ name, type }))
  const args = list(p.args ?? {})
  const yields = list(p.yields)
  if (!/^[\p{L}_][\p{L}\p{N}_]*(\.[\p{L}_][\p{L}\p{N}_]*)*$/u.test(p.name)) throw new Neo4jError('Neo.ClientError.Statement.ArgumentError', `Procedure name ${JSON.stringify(p.name)} is not valid. Use a form such as my.name`, { gqlStatus: '22N11' })
  return {
    name: p.name, description: p.description ?? '', mode: 'READ', args, yields,
    *run(values, ctx) {
      const given: Properties = {}
      args.forEach((a, i) => setKey(given, a.name, toUser(values[i], ctx)))
      try {
        for (const row of p.run(given)) yield yields.map((y) => (row[y.name] === undefined ? null : toEngine(row[y.name], `${p.name}.${y.name}`)))
      } catch (e) {
        if (e instanceof Neo4jError) throw e
        throw new Neo4jError('Neo.ClientError.Procedure.ProcedureCallFailed', `Failed to invoke procedure \`${p.name}\`: Caused by: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`, { gqlStatus: '51N00', cause: e })
      }
    },
  }
}

// ---------------------------------------------------------------- results
function propsOf(rec: NodeRecord | RelRecord, ctx: Exec): Properties {
  const { shape, values } = ctx.tx.props(rec)
  const out: Properties = {}
  for (let i = 0; i < values.length; i++) setKey(out, shape.keys[i]!, fromEngine(values[i], (v) => entity(v, ctx)))
  return out
}
function entity(v: object, ctx: Exec): unknown {
  if (v instanceof NodeRecord) {
    // A node that this statement deleted is returned without its content, as in Neo4j.
    if (!ctx.tx.exists(v)) return new Node(elementIdOf(ctx, v), [], {})
    return new Node(elementIdOf(ctx, v), [...ctx.tx.labels(v).names], propsOf(v, ctx))
  }
  if (v instanceof RelRecord) return new Relationship(elementIdOf(ctx, v), ctx.tx.graph.types.names[v.type]!, elementIdOf(ctx, v.start), elementIdOf(ctx, v.end), ctx.tx.exists(v) ? propsOf(v, ctx) : {})
  if (v instanceof PathRecord) return new Path(v.nodes.map((n) => entity(n, ctx) as Node), v.rels.map((r) => entity(r, ctx) as Relationship))
  return v
}
const toUser = (v: unknown, ctx: Exec): unknown => fromEngine(v, (x) => entity(x, ctx))

function describePlan(plan: Plan, profile: Exec['profile']): PlanDescription {
  return {
    operator: plan.name, details: plan.details, estimatedRows: plan.rows, ...(profile ? { rows: profile.get(plan)?.rows ?? 0 } : {}),
    children: plan.inputs.map((c) => describePlan(c, profile)),
  }
}
/** The whole plan, with the step that hands out the columns on top. */
function describeRoot(plan: Plan, profile: Exec['profile'], columns: readonly string[]): PlanDescription {
  const inner = describePlan(plan, profile)
  return inner.operator === 'ProduceResults' ? inner : { ...inner, operator: 'ProduceResults', details: columns.join(', '), children: [inner] }
}

class EngineCursor implements Cursor {
  readonly #run: Execution
  readonly #signal: AbortSignal | undefined
  readonly #stop: () => void
  constructor(run: Execution, signal: AbortSignal | undefined) {
    this.#run = run
    this.#signal = signal
    this.#stop = () => run.abort(new Neo4jError('Neo.ClientError.Transaction.Terminated', 'The statement was stopped by its signal.', { gqlStatus: '25N05' }))
    signal?.addEventListener('abort', this.#stop, { once: true })
  }
  get columns(): readonly string[] {
    return this.#run.columns
  }
  async pull(limit: number, emit: (values: unknown[]) => void): Promise<boolean> {
    let more = false
    try {
      more = await this.#run.pull(limit, (values, ctx) => emit(values.map((v) => toUser(v, ctx))), {
        format: { k: 'values' },
        write: (data) => {
          const i = new Unpacker(Buffer.from((data as Uint8Array).buffer as ArrayBuffer, (data as Uint8Array).byteOffset, (data as Uint8Array).byteLength), { depth: Infinity })
          while (i.pos < i.end) emit((i.value() as unknown[]).map((v) => fromEngine(v, readEntity)))
        },
      })
      return more
    } catch (e) {
      if (this.#signal?.aborted) throw aborted(this.#signal)
      throw e
    } finally {
      if (!more) this.#signal?.removeEventListener('abort', this.#stop)
    }
  }
  async discard(): Promise<void> {
    this.#signal?.removeEventListener('abort', this.#stop)
    await this.#run.discard()
  }
  summary(): Summary {
    const { kind, counters, notifications, plan, compiled, ctx, started } = this.#run
    return {
      kind, counters: { ...counters }, notifications: [...notifications], elapsedMs: performance.now() - started,
      plan: compiled.mode === 'run' || !plan ? null : describeRoot(plan, ctx.profile, this.#run.columns),
    }
  }
}

class EmbeddedTransaction extends Transaction {
  readonly #open: OpenTransaction
  readonly #signal: AbortSignal | undefined
  readonly #stop: () => void
  /** Statements of one transaction run one after the other. */
  #last: Promise<unknown> = Promise.resolve()

  constructor(open: OpenTransaction, signal: AbortSignal | undefined) {
    super()
    this.#open = open
    this.#signal = signal
    this.#stop = () => open.terminate()
    signal?.addEventListener('abort', this.#stop, { once: true })
  }
  protected override async open(text: string, params: Map<string, unknown>, options: QueryOptions): Promise<Cursor> {
    options.signal?.throwIfAborted()
    this.#signal?.throwIfAborted()
    const run = this.#open.run(text, params)
    if (options.timeout !== undefined && Date.now() + options.timeout < run.ctx.deadline) {
      run.ctx.deadline = Date.now() + options.timeout
      run.ctx.timeoutAsked = true
    }
    const inner = new EngineCursor(run, options.signal)
    const signal = this.#signal
    return {
      columns: inner.columns,
      pull: (limit, emit) => {
        const mine = this.#last.then(() => inner.pull(limit, emit))
        this.#last = mine.catch(() => {})
        return mine.catch((e: unknown) => {
          throw signal?.aborted ? aborted(signal) : e
        })
      },
      discard: () => inner.discard(),
      summary: () => inner.summary(),
    }
  }
  async commit(): Promise<void> {
    this.#signal?.removeEventListener('abort', this.#stop)
    this.#signal?.throwIfAborted()
    await this.#last
    await this.#open.commit()
  }
  async rollback(): Promise<void> {
    this.#signal?.removeEventListener('abort', this.#stop)
    this.#open.rollback()
  }
}

/** A database that runs inside this process. Made by {@link openDatabase}. */
export class EmbeddedDatabase extends Database {
  /** @internal */
  readonly engine: Engine
  readonly #storage: FileStorage | null
  readonly #timeout: number | undefined

  /** @internal */
  constructor(engine: Engine, storage: FileStorage | null, timeout: number | undefined) {
    super()
    this.engine = engine
    this.#storage = storage
    this.#timeout = timeout
  }
  get name(): string {
    return this.engine.name
  }
  /** Directory of the data, or `null` for a database in memory. */
  get path(): string | null {
    return this.#storage?.dir ?? null
  }
  protected override async open(text: string, params: Map<string, unknown>, options: QueryOptions): Promise<Cursor> {
    options.signal?.throwIfAborted()
    return new EngineCursor(this.engine.run(text, params, { timeout: options.timeout, defaultTimeout: this.#timeout, readOnly: options.readOnly ?? false }), options.signal)
  }
  override async begin(options: TransactionOptions = {}): Promise<Transaction> {
    options.signal?.throwIfAborted()
    return new EmbeddedTransaction(
      new OpenTransaction(this.engine, { timeout: options.timeout, defaultTimeout: this.#timeout, readOnly: options.readOnly ?? false, ...(options.metadata ? { metadata: toParams(options.metadata) } : {}) }),
      options.signal,
    )
  }
  /** Writes a snapshot now, which makes the next start faster. Happens by itself as the log grows. */
  async checkpoint(): Promise<void> {
    await this.#storage?.checkpoint()
  }
  /** Copies the database to an empty directory while it is in use. Open the copy with {@link openDatabase}. */
  async backup(directory: string): Promise<void> {
    if (!this.#storage) throw new Neo4jError('Neo.ClientError.Statement.ArgumentError', 'A database in memory has no files to back up. Open it with a `path`.', { gqlStatus: '22N11' })
    await this.#storage.backup(directory)
  }
  /** Stops running statements, waits for commits that are being written, and closes the files. */
  override async close(): Promise<void> {
    await this.engine.close()
  }
}

/**
 * Opens a graph database inside this process, in memory or in a directory.
 *
 * @example
 * await using db = await openDatabase({ path: './data' })
 * await db.query('CREATE (:Person {name: $name})', { name: 'Ada' })
 * const { rows } = await db.query('MATCH (p:Person) RETURN p.name AS name')
 */
export async function openDatabase(options: DatabaseOptions = {}): Promise<EmbeddedDatabase> {
  const log = options.log ?? ((level: string, message: string) => void (level === 'error' && console.error(`neo4j-typescript: ${message}`)))
  const storage = options.path === undefined ? null : await FileStorage.open(options.path, {
    log, ...(options.name === undefined ? {} : { name: options.name }), ...(options.fsync === undefined ? {} : { fsync: options.fsync }), ...(options.checkpointBytes === undefined ? {} : { checkpointBytes: options.checkpointBytes }),
  })
  const engine = new Engine({
    openText: csvReader(options.importDir, options.allowCsvFromUrls ?? false), readers: checkedReaders(options.readers), log,
    ...(storage ? { storage, graph: storage.graph, id: storage.id, name: storage.name, created: storage.created } : options.name === undefined ? {} : { name: options.name }),
  })
  for (const p of options.procedures ?? []) {
    if (engine.procedures.has(p.name)) throw new Neo4jError('Neo.ClientError.Statement.ArgumentError', `There is already a procedure called ${p.name}`, { gqlStatus: '22N11' })
    engine.procedures.set(p.name, procedureOf(p))
  }
  return new EmbeddedDatabase(engine, storage, options.timeout)
}

function checkedReaders(n: number | 'auto' | undefined): number | 'auto' {
  if (n === undefined || n === 'auto') return n ?? 0
  if (!Number.isInteger(n) || n < 0 || n > 256) throw new Neo4jError('Neo.ClientError.Statement.ArgumentError', "`readers` has to be a whole number from 0 to 256, or 'auto'.", { gqlStatus: '22N11' })
  return n
}

/** Opens what LOAD CSV names, as far as the options allow. */
function csvReader(importDir: string | undefined, urls: boolean): (url: string) => AsyncIterable<string> {
  const fail = (url: string, why: string, cause?: unknown): Neo4jError => new Neo4jError('Neo.ClientError.Statement.ExternalResourceFailed', `Cannot load from URL '${url}': ${why}`, { gqlStatus: '22N43', cause })
  return async function* (address) {
    let url: URL
    try {
      url = new URL(address)
    } catch (e) {
      throw fail(address, 'Invalid URL', e)
    }
    let source: Readable
    if (url.protocol === 'file:') {
      if (importDir === undefined) throw fail(address, 'reading files is turned off. Set `importDir` to the directory that may be read.')
      const root = await realpath(resolve(importDir)).catch((e: unknown) => { throw fail(address, 'the import directory does not exist', e) })
      const path = await realpath(join(root, fileURLToPath(`file://${url.pathname}`))).catch((e: unknown) => { throw fail(address, `Couldn't load the external resource at: ${address}`, e) })
      const inside = relative(root, path)
      if (inside.startsWith('..') || isAbsolute(inside)) throw fail(address, 'the file is outside the import directory')
      source = createReadStream(path)
    } else if (url.protocol === 'http:' || url.protocol === 'https:') {
      if (!urls) throw fail(address, 'reading from the network is turned off. Set `allowCsvFromUrls` to allow it.')
      const r = await fetch(url).catch((e: unknown) => { throw fail(address, 'the request failed', e) })
      if (!r.ok || !r.body) throw fail(address, `the server answered ${r.status}`)
      source = Readable.fromWeb(r.body as import('node:stream/web').ReadableStream)
    } else throw fail(address, `${url.protocol.slice(0, -1)} addresses are not supported`)
    const text = url.pathname.endsWith('.gz') ? source.pipe(createGunzip()) : source
    source.on('error', (e) => text.destroy(e))
    const decoder = new TextDecoder()
    try {
      for await (const chunk of text) yield decoder.decode(chunk as Buffer, { stream: true })
      yield decoder.decode()
    } catch (e) {
      throw fail(address, (e as Error).message, e)
    } finally {
      source.destroy()
    }
  }
}
