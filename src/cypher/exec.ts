import { Neo4jError } from '../errors.ts'
import { MemoryWatch } from '../memory.ts'
import type { Graph } from '../store/graph.ts'
import type { Procedure } from './calls.ts'
import type { Transaction, WriteCounters } from '../store/transaction.ts'

/** Values by slot. A row belongs to whoever receives it from `next()`. */
export type Row = unknown[]
/** Returned instead of a row when the statement should let other work run. Call `next()` again to go on. */
export const YIELD: Row = Object.freeze(['yield']) as unknown as Row

export type Fn = (row: Row, ctx: Exec) => unknown

export interface RowSource {
  next(): Row | null
  /** Frees what is held when the statement ends early. */
  close?(): void
}

export interface Notification {
  code: string
  title: string
  description: string
  severity: 'WARNING' | 'INFORMATION'
  category: string
  gqlStatus: string
  statusDescription: string
  position?: { offset: number; line: number; column: number }
}

/** What procedures and commands need from the database around the engine. */
export interface DatabaseServices {
  readonly name: string
  readonly id: string
  readonly created: Date
  readonly graph: Graph
  readonly procedures: ReadonlyMap<string, Procedure>
  /** Forgets compiled queries and returns how many there were. */
  clearPlans(): number
  /** Starts a transaction for CALL { ... } IN TRANSACTIONS. */
  begin(): Transaction
  commit(tx: Transaction): Promise<void>
  /** Reads a file or web address for LOAD CSV. */
  openText(url: string): AsyncIterable<string>
  /** Server-side lists for SHOW commands and dbms procedures. */
  readonly admin: AdminServices
}
export interface AdminServices {
  databases(): Record<string, unknown>[]
  users(): Record<string, unknown>[]
  transactions(): Record<string, unknown>[]
  terminate(id: string, user: string): { id: string; username: string | null; message: string }
  settings(): { name: string; value: string; description: string }[]
  connections(): Record<string, unknown>[]
  /** User of the connection that was closed, or `null` when there is none. */
  killConnection(id: string): string | null
  address(): string
}

const SLICE_MS = 8
const BUDGET = 512
const WATCH_MS = 40

/** `asked`: whether the statement set the time itself, or the database has a limit for all. */
export function timedOut(asked: boolean): Neo4jError {
  const terminated = 'The transaction has been terminated. Retry your operation in a new transaction, and you should see a successful result.'
  const reason = `The transaction has not completed within ${asked ? 'the timeout specified at its start by the client' : 'the specified timeout (dbms.transaction.timeout)'}. You may want to retry with a longer timeout.`
  return new Neo4jError(`Neo.ClientError.Transaction.TransactionTimedOut${asked ? 'ClientConfiguration' : ''}`, `${terminated} ${reason}`, {
    gqlStatus: '25N14', description: `error: invalid transaction state - transaction termination client error. ${terminated} Reason: ${reason}`,
  })
}

/** State of one running statement. */
export class Exec {
  tx: Transaction
  readonly db: DatabaseServices
  readonly params: ReadonlyMap<string, unknown>
  readonly user: string
  /** Time of the statement and of its transaction. */
  readonly statementTime: Date
  readonly transactionTime: Date
  readonly txMetadata: Map<string, unknown>
  /** `true` outside an explicit transaction. */
  readonly implicit: boolean
  /** Settles when the statement can go on after a {@link YIELD}; `null` when it can go on at once. */
  wait: Promise<unknown> | null = null
  /** `true` when {@link wait} is for a lock, which can be given up. */
  lockWait = false
  /** Set to stop the statement at the next check. */
  abort: Neo4jError | null = null
  /** On a reader thread: becomes 1 when the main thread no longer wants the result. */
  stop: Int32Array | null = null
  /** Epoch milliseconds after which the statement fails. */
  deadline = Infinity
  /** Where the current row of LOAD CSV comes from. */
  csv: { file: string; line: number } | null = null
  /** Whether the statement asked for the time limit itself. */
  timeoutAsked = false
  /** Above zero while an expression is being computed, which cannot be paused. */
  atomic = 0
  profile: Map<object, { rows: number; hits: number }> | null = null
  notifications: Notification[] = []
  /** Counters of transactions committed inside the statement. */
  extraCounters: WriteCounters[] = []
  readonly memory = new MemoryWatch()
  #budget = BUDGET
  #sliceEnd = 0
  /** When the statement is long enough for its memory to matter. */
  #watchFrom = 0

  constructor(options: {
    tx: Transaction
    db: DatabaseServices
    params: ReadonlyMap<string, unknown>
    user: string
    implicit: boolean
    statementTime?: Date
    transactionTime?: Date
    txMetadata?: Map<string, unknown>
  }) {
    this.tx = options.tx
    this.db = options.db
    this.params = options.params
    this.user = options.user
    this.implicit = options.implicit
    this.statementTime = options.statementTime ?? new Date()
    this.transactionTime = options.transactionTime ?? this.statementTime
    this.txMetadata = options.txMetadata ?? new Map()
  }

  startSlice(): void {
    const now = performance.now()
    if (this.#watchFrom === 0) this.#watchFrom = now + WATCH_MS
    this.#sliceEnd = now + SLICE_MS
    this.memory.enter()
    this.#budget = BUDGET
  }
  /** Counts one step of work. `true` asks the operator to return {@link YIELD}. */
  tick(): boolean {
    return --this.#budget <= 0 && this.#check()
  }
  /** Throws when the statement has to stop. */
  checkNow(): void {
    this.#check()
  }
  #check(): boolean {
    this.#budget = BUDGET
    if (this.abort) throw this.abort
    if (this.stop !== null && Atomics.load(this.stop, 0) !== 0) throw new Neo4jError('Neo.ClientError.Transaction.Terminated', 'The statement is no longer needed.', { gqlStatus: '25N05' })
    const now = performance.now()
    if (this.deadline !== Infinity && Date.now() > this.deadline) {
      throw timedOut(this.timeoutAsked)
    }
    if (now > this.#watchFrom) {
      const pause = this.memory.check(now)
      if (pause > 0 && this.atomic === 0) {
        this.wait = new Promise((r) => setTimeout(r, pause))
        return true
      }
    }
    return this.atomic === 0 && now > this.#sliceEnd
  }
}
