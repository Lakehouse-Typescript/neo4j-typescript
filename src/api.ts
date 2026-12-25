import { Neo4jError } from './errors.ts'
import type { Notification } from './cypher/exec.ts'
import type { WriteCounters } from './store/transaction.ts'
import { setKey, toParams } from './values/js.ts'

export type { Notification } from './cypher/exec.ts'

/** What a statement changed. All zero for a statement that only reads. */
export type Counters = Readonly<Record<keyof WriteCounters, number>>

/** One step of the plan of a statement, from `EXPLAIN` or `PROFILE`. */
export interface PlanDescription {
  readonly operator: string
  readonly details: string
  readonly estimatedRows: number
  /** Rows the step returned. Only with `PROFILE`. */
  readonly rows?: number
  readonly children: readonly PlanDescription[]
}

export interface Summary {
  /** `r` reads, `w` writes, `rw` does both, `s` changes the schema or the users. */
  readonly kind: 'r' | 'w' | 'rw' | 's'
  readonly counters: Counters
  readonly notifications: readonly Notification[]
  readonly plan: PlanDescription | null
  readonly elapsedMs: number
}

export interface QueryResult<Row extends object = Record<string, unknown>> {
  readonly rows: Row[]
  readonly columns: readonly string[]
  readonly summary: Summary
}

export interface QueryOptions {
  /** Milliseconds after which the statement is stopped with `Neo.ClientError.Transaction.TransactionTimedOutClientConfiguration`. */
  timeout?: number
  /** Stops the statement. The promise rejects with the reason of the signal. */
  signal?: AbortSignal
  /** Refuses statements that write. In a cluster, this lets any member answer. Ignored inside a transaction. */
  readOnly?: boolean
}
export interface TransactionOptions extends QueryOptions {
  /** Shown by `SHOW TRANSACTIONS`. */
  metadata?: Record<string, unknown>
}
export interface RetryOptions extends TransactionOptions {
  /** How long to try again after errors that can go away, such as a deadlock. Default 30,000 ms. */
  maxRetryMs?: number
}

/** Rows of a statement, read as they are needed. */
export interface QueryStream<Row extends object = Record<string, unknown>> extends AsyncIterable<Row> {
  /** Settles when iteration completes or exits early. Query and cleanup errors reject it. */
  readonly summary: Promise<Summary>
}

/** Text that goes into a tagged query as it is. See {@link ident}. */
export class Fragment {
  readonly text: string
  constructor(text: string) {
    this.text = text
  }
}
/**
 * Puts a label, relationship type or property name into a tagged query. Names cannot be parameters in Cypher;
 * this quotes them, so any text is safe.
 *
 * @example await db.cypher`MATCH (n:${ident(label)}) RETURN count(n) AS n`
 */
export function ident(name: string): Fragment {
  return new Fragment(`\`${name.replaceAll('`', '``')}\``)
}

/** One running statement, without knowing where it runs. */
export interface Cursor {
  readonly columns: readonly string[]
  /** Reads up to `limit` rows. Resolves to `true` when there are more. */
  pull(limit: number, emit: (values: unknown[]) => void): Promise<boolean>
  /** Ends early. A statement that writes still completes. */
  discard(): Promise<void>
  /** Available after the last row. */
  summary(): Summary
}

/** Runs Cypher. The embedded database, the client and their transactions all have these methods. */
export abstract class Queryable {
  protected abstract open(text: string, params: Map<string, unknown>, options: QueryOptions): Promise<Cursor>

  /**
   * Runs a statement and returns all rows.
   *
   * Integers arrive as `number`, or as `bigint` when they are too large for one.
   *
   * @example
   * const { rows } = await db.query<{ name: string }>(
   *   'MATCH (p:Person) WHERE p.born > $year RETURN p.name AS name',
   *   { year: 1960 },
   * )
   */
  async query<Row extends object = Record<string, unknown>>(cypher: string, params?: object, options: QueryOptions = {}): Promise<QueryResult<Row>> {
    const cursor = await this.open(cypher, toParams(params), options)
    const rows: Row[] = []
    const make = rowMaker<Row>(cursor.columns)
    await cursor.pull(Infinity, (values) => void rows.push(make(values)))
    return { rows, columns: cursor.columns, summary: cursor.summary() }
  }

  /**
   * Runs a statement and returns its rows one at a time, for results that are too large to hold. Rows are computed
   * as they are read. Leaving the loop early ends the statement.
   *
   * @example for await (const { id } of db.stream<{ id: number }>('MATCH (n) RETURN n.id AS id')) console.log(id)
   */
  stream<Row extends object = Record<string, unknown>>(cypher: string, params?: object, options: QueryOptions = {}): QueryStream<Row> {
    let done!: (s: Summary) => void
    let failed!: (e: unknown) => void
    const summary = new Promise<Summary>((resolve, reject) => {
      done = resolve
      failed = reject
    })
    // Whoever reads the rows sees the error; nobody has to look at the summary.
    summary.catch(() => {})
    const start = async function* (this: Queryable): AsyncGenerator<Row, void, undefined> {
      let cursor: Cursor | null = null
      try {
        cursor = await this.open(cypher, toParams(params), options)
        const make = rowMaker<Row>(cursor.columns)
        let more = true
        let pullFailed = false
        try {
          while (more) {
            const batch: Row[] = []
            try {
              more = await cursor.pull(1000, (values) => void batch.push(make(values)))
            } catch (e) {
              // The rows before the error still count.
              pullFailed = true
              more = false
              try {
                yield* batch
              } finally {
                failed(e)
              }
              throw e
            }
            yield* batch
          }
        } finally {
          // A return during the final batch skips the code after yield*.
          if (more) await cursor.discard()
          if (!pullFailed) done(cursor.summary())
        }
      } catch (e) {
        failed(e)
        throw e
      }
    }
    const rows = start.call(this)
    return { summary, [Symbol.asyncIterator]: () => rows }
  }

  /**
   * Runs a tagged query and returns its rows. Values become parameters, never part of the text.
   *
   * @example const people = await db.cypher<{ name: string }>`MATCH (p:Person {born: ${1964}}) RETURN p.name AS name`
   */
  async cypher<Row extends object = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]): Promise<Row[]> {
    const params: Record<string, unknown> = {}
    let text = strings[0]!
    values.forEach((v, i) => {
      if (v instanceof Fragment) text += v.text
      else {
        params[`p${i + 1}`] = v
        text += `$p${i + 1}`
      }
      text += strings[i + 1]!
    })
    return (await this.query<Row>(text, params)).rows
  }
}

/** Several statements that take effect together. End it with `commit` or `rollback`. */
export abstract class Transaction extends Queryable implements AsyncDisposable {
  /** Makes the changes visible to everyone. */
  abstract commit(): Promise<void>
  /** Undoes everything. Does nothing when the transaction has ended. */
  abstract rollback(): Promise<void>
  /** Rolls back unless {@link commit} was called, so `await using tx = await db.begin()` cannot leave locks behind. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.rollback()
  }
}

/** A graph database: embedded in this process, or on a server. */
export abstract class Database extends Queryable implements AsyncDisposable {
  /** Starts a transaction. Prefer {@link transaction}, which commits and tries again by itself. */
  abstract begin(options?: TransactionOptions): Promise<Transaction>
  abstract close(): Promise<void>

  /**
   * Runs `work` in a transaction and commits it. Rolls back when `work` throws. After an error that can go away,
   * such as a deadlock, runs `work` again, so it should have no effects outside the database.
   *
   * @example
   * await db.transaction(async (tx) => {
   *   await tx.query('MATCH (a:Account {id: $id}) SET a.balance = a.balance - $n', { id: 1, n: 50 })
   *   await tx.query('MATCH (a:Account {id: $id}) SET a.balance = a.balance + $n', { id: 2, n: 50 })
   * })
   */
  async transaction<T>(work: (tx: Transaction) => Promise<T> | T, options: RetryOptions = {}): Promise<T> {
    const { maxRetryMs = 30_000, ...rest } = options
    const started = Date.now()
    for (let wait = 10; ; wait = Math.min(wait * 2, 2000)) {
      let tx: Transaction | null = null
      try {
        tx = await this.begin(rest)
        const result = await work(tx)
        await tx.commit()
        return result
      } catch (e) {
        await tx?.rollback().catch(() => {})
        options.signal?.throwIfAborted()
        if (!(e instanceof Neo4jError) || !e.retryable || Date.now() - started + wait > maxRetryMs) throw e
        await new Promise((r) => setTimeout(r, wait * (0.5 + Math.random())))
      }
    }
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }
}

function rowMaker<Row>(columns: readonly string[]): (values: unknown[]) => Row {
  if (columns.includes('__proto__')) {
    return (values) => {
      const row = {}
      columns.forEach((c, i) => setKey(row, c, values[i]))
      return row as Row
    }
  }
  return (values) => {
    const row: Record<string, unknown> = {}
    for (let i = 0; i < columns.length; i++) row[columns[i]!] = values[i]
    return row as Row
  }
}

export function aborted(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('This operation was aborted', 'AbortError')
}
