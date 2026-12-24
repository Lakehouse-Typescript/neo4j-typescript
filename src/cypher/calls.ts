import { Neo4jError, typeError } from '../errors.ts'
import type { Transaction } from '../store/transaction.ts'
import { Float, isInt } from '../values/int.ts'
import { type Exec, type Fn, type Row, type RowSource, YIELD } from './exec.ts'
import { ANY, describe, NUM, T } from './functions.ts'
import { Plan, rowCount } from './operators.ts'

export interface ProcedureField {
  name: string
  /** Type as written in a signature, such as `STRING` or `LIST<ANY>`. */
  type: string
  /** Value used when the argument is left out. */
  default?: unknown
}
export interface Procedure {
  name: string
  description: string
  mode: 'READ' | 'WRITE' | 'SCHEMA' | 'DBMS'
  args: readonly ProcedureField[]
  /** `null` for a procedure that returns nothing. */
  yields: readonly ProcedureField[] | null
  /** How many of the columns SHOW returns without YIELD. */
  brief?: number
  /** Returns rows in the order of `yields`. A `null` entry lets other work run. */
  run: (args: unknown[], ctx: Exec) => Iterable<readonly unknown[] | null>
}

const MASKS: Record<string, number> = {
  STRING: T.STR, INTEGER: T.INT, FLOAT: NUM, NUMBER: NUM, BOOLEAN: T.BOOL, MAP: T.MAP, NODE: T.NODE, RELATIONSHIP: T.REL, PATH: T.PATH, DATE: T.DATE, DURATION: T.DUR, POINT: T.POINT,
  'LOCAL TIME': T.LTIME, 'ZONED TIME': T.TIME, 'LOCAL DATETIME': T.LDT, 'ZONED DATETIME': T.DT,
}
/** Static type for a type name in a signature. */
export function maskOf(type: string): number {
  const name = type.replace(/\?$/, '').trim()
  return /^LIST/.test(name) ? T.LIST : (MASKS[name] ?? ANY)
}
export function signatureOf(p: Procedure): string {
  const show = (f: ProcedureField): string => `${f.name}${'default' in f ? ` = ${JSON.stringify(f.default) ?? 'null'}` : ''} :: ${f.type}`
  return `${p.name}(${p.args.map(show).join(', ')})${p.yields ? ` :: (${p.yields.map(show).join(', ')})` : ''}`
}

export class ProcedureCall extends Plan {
  readonly name = 'ProcedureCall'
  readonly child: Plan
  readonly procedure: Procedure
  readonly args: readonly Fn[]
  /** Column of the procedure and the slot it goes to. */
  readonly out: readonly { column: number; slot: number }[]
  /** Keeps the input row when nothing is returned. */
  readonly optional: boolean
  constructor(child: Plan, procedure: Procedure, args: readonly Fn[], out: readonly { column: number; slot: number }[], optional: boolean) {
    super([child], true, procedure.mode === 'WRITE' || procedure.mode === 'SCHEMA')
    this.child = child
    this.procedure = procedure
    this.args = args
    this.out = out
    this.optional = optional
  }
  start(ctx: Exec, arg: Row): RowSource {
    const { procedure, args, out, optional } = this
    const input = this.child.open(ctx, arg)
    const masks = procedure.args.map((a) => maskOf(a.type))
    let row: Row | null = null
    let results: Iterator<readonly unknown[] | null> | null = null
    let found = false
    return {
      next() {
        for (;;) {
          if (ctx.tick()) return YIELD
          if (results === null) {
            const r = input.next()
            if (r === null || r === YIELD) return r
            row = r
            const values = args.map((f, i) => {
              const v = f(r, ctx)
              const field = procedure.args[i]!
              if (isInt(v) && /^FLOAT/.test(field.type)) return new Float(Number(v))
              if (v !== null && i < masks.length && (masks[i]! & typeBit(v)) === 0) throw typeError(`Type mismatch: expected ${field.type} for argument \`${field.name}\` of \`${procedure.name}\`, but was ${describe(v)}`)
              return v
            })
            for (let i = values.length; i < procedure.args.length; i++) values.push(procedure.args[i]!.default ?? null)
            results = procedure.run(values, ctx)[Symbol.iterator]()
            found = false
          }
          const x = results.next()
          if (x.done) {
            results = null
            if (procedure.yields === null || (optional && !found)) return row
            continue
          }
          if (x.value === null) return YIELD
          if (procedure.yields === null) continue
          found = true
          const o = row!.slice()
          for (const { column, slot } of out) o[slot] = x.value[column] ?? null
          return o
        }
      },
      close: () => {
        results?.return?.()
        input.close?.()
      },
    }
  }
}
const BITS: Record<string, number> = { STRING: T.STR, INTEGER: T.INT, FLOAT: T.FLOAT, BOOLEAN: T.BOOL, MAP: T.MAP, NODE: T.NODE, RELATIONSHIP: T.REL, PATH: T.PATH }
function typeBit(v: unknown): number {
  const name = describe(v)
  return name.startsWith('LIST') ? T.LIST : (BITS[name] ?? ANY)
}

/** `CALL { ... } IN TRANSACTIONS`: commits after every batch of rows. */
export class InTransactions extends Plan {
  readonly name = 'TransactionApply'
  readonly child: Plan
  readonly inner: Plan
  readonly o: { size: Fn; onError: 'fail' | 'continue' | 'break'; report: number | null; returns: boolean; slots: readonly number[] }
  constructor(child: Plan, inner: Plan, o: InTransactions['o']) {
    super([child, inner], true, true)
    this.child = child
    this.inner = inner
    this.o = o
  }
  start(ctx: Exec, arg: Row): RowSource {
    const { inner, o } = this
    if (!ctx.implicit) {
      throw new Neo4jError('Neo.DatabaseError.Transaction.TransactionStartFailed', "A query with 'CALL { ... } IN TRANSACTIONS' can only be executed in an implicit transaction, but tried to execute in an explicit transaction.", { gqlStatus: '25N17' })
    }
    const size = Math.max(rowCount(o.size(arg, ctx)), 1)
    const input = this.child.open(ctx, arg)
    // Reads everything first when the input could be affected by the commits.
    const lazy = this.child.graphFree
    const outer = ctx.tx
    let rows: Row[] = []
    let full = false
    let ready: Row[] = []
    let at = 0
    let tx: Transaction | null = null
    let batch: Row[] = []
    let done: Row[] = []
    let i = 0
    let open: RowSource | null = null
    let stopped = false
    let commit: { error: unknown } | null = null

    const status = (started: boolean, committed: boolean, id: string | null, error: string | null): Map<string, unknown> =>
      new Map<string, unknown>([['started', started], ['committed', committed], ['transactionId', id], ['errorMessage', error]])
    const finish = (committed: boolean, error: unknown): void => {
      const message = error === null ? null : error instanceof Error ? error.message : String(error)
      const id = `${ctx.db.name}-transaction-${ctx.tx.graph.lastTxId}`
      if (!committed) {
        done = batch.map((r) => {
          const out = r.slice()
          for (const s of o.slots) out[s] = null
          return out
        })
      }
      if (o.report !== null) for (const r of done) r[o.report] = status(true, committed, id, message)
      ready = done
      done = []
      at = 0
      tx = null
      if (!committed && o.onError === 'break') stopped = true
    }
    const fail = (e: unknown): void => {
      tx!.rollback()
      open = null
      if (o.onError === 'fail' || (e instanceof Neo4jError && e === ctx.abort)) throw e
      finish(false, e)
    }
    const step = (): Row | null => {
      for (;;) {
        if (at < ready.length) return ready[at++]!
        if (commit !== null) {
          const { error } = commit
          commit = null
          if (error === null) {
            finish(true, null)
          } else fail(error)
          continue
        }
        if (tx === null) {
          while (!full && (lazy ? rows.length < size : true)) {
            ctx.tx = outer
            const r = input.next()
            if (r === YIELD) return r
            if (r === null) full = true
            else rows.push(r)
            if (ctx.tick()) return YIELD
          }
          if (rows.length === 0) return null
          batch = rows.splice(0, size)
          if (stopped) {
            ready = batch.map((r) => {
              const out = r.slice()
              if (o.report !== null) out[o.report] = status(false, false, null, null)
              return out
            })
            at = 0
            continue
          }
          tx = ctx.db.begin()
          i = 0
          done = []
        }
        ctx.tx = tx
        try {
          while (i < batch.length || open !== null) {
            open ??= inner.open(ctx, batch[i++]!)
            const r = open.next()
            if (r === YIELD) return r
            if (r === null) {
              open = null
              if (!o.returns) done.push(batch[i - 1]!)
            } else if (o.returns) done.push(r)
            if (ctx.tick()) return YIELD
          }
        } catch (e) {
          fail(e)
          continue
        }
        const result: { error: unknown } = { error: null }
        const { counters } = tx
        ctx.wait = ctx.db.commit(tx).then(
          () => void ctx.extraCounters.push(counters),
          (e: unknown) => void (result.error = e ?? new Error('commit failed')),
        )
        commit = result
        return YIELD
      }
    }
    return {
      next() {
        try {
          return step()
        } finally {
          ctx.tx = outer
        }
      },
      close() {
        tx?.rollback()
        input.close?.()
      },
    }
  }
}

/** Splits CSV text into fields as it arrives. */
export class CsvParser {
  readonly #separator: string
  #field = ''
  #row: (string | null)[] = []
  #quoted = false
  #wasQuoted = false
  #escaped = false
  #pendingQuote = false
  #skipLf = false
  #any = false
  constructor(separator: string) {
    this.#separator = separator
  }
  #end(): void {
    this.#row.push(this.#field === '' && !this.#wasQuoted ? null : this.#field)
    this.#field = ''
    this.#wasQuoted = false
  }
  push(text: string): (string | null)[][] {
    const rows: (string | null)[][] = []
    const line = (): void => {
      this.#end()
      if (this.#any) rows.push(this.#row)
      this.#row = []
      this.#any = false
    }
    for (let i = 0; i < text.length; i++) {
      const c = text[i]!
      if (this.#skipLf) {
        this.#skipLf = false
        if (c === '\n') continue
      }
      if (this.#quoted) {
        if (this.#pendingQuote) {
          this.#pendingQuote = false
          if (c === '"') {
            this.#field += '"'
            continue
          }
          this.#quoted = false
        } else if (this.#escaped) {
          this.#escaped = false
          this.#field += c
          continue
        } else if (c === '\\') {
          this.#escaped = true
          continue
        } else if (c === '"') {
          this.#pendingQuote = true
          continue
        } else {
          this.#field += c
          continue
        }
      }
      if (c === '"' && this.#field === '') {
        this.#quoted = this.#wasQuoted = this.#any = true
      } else if (c === this.#separator) {
        this.#any = true
        this.#end()
      } else if (c === '\n' || c === '\r') {
        this.#skipLf = c === '\r'
        line()
      } else {
        this.#any = true
        this.#field += c
      }
    }
    return rows
  }
  /** The last row, when the text does not end with a line break. */
  finish(): (string | null)[] | null {
    if (this.#quoted && !this.#pendingQuote) throw new Neo4jError('Neo.ClientError.Statement.ExternalResourceFailed', 'The CSV file ends inside a quoted field.')
    if (!this.#any) return null
    this.#end()
    return this.#row
  }
}

export class LoadCsv extends Plan {
  readonly name = 'LoadCSV'
  readonly child: Plan
  readonly url: Fn
  readonly slot: number
  readonly headers: boolean
  readonly separator: string
  constructor(child: Plan, url: Fn, slot: number, headers: boolean, separator: string) {
    super([child], false)
    this.child = child
    this.url = url
    this.slot = slot
    this.headers = headers
    this.separator = separator
  }
  start(ctx: Exec, arg: Row): RowSource {
    const { url, slot, headers, separator } = this
    const input = this.child.open(ctx, arg)
    let row: Row | null = null
    let chunks: AsyncIterator<string> | null = null
    let parser = new CsvParser(separator)
    let names: (string | null)[] | null = null
    let queue: (string | null)[][] = []
    let at = 0
    let failure: Error | null = null
    let ended = false
    let file = ''
    let line = 0
    const read = (): void => {
      ctx.wait = chunks!.next().then(
        (x) => {
          if (x.done) ended = true
          else {
            queue = parser.push(x.value)
            at = 0
          }
        },
        (e: unknown) => {
          failure = e instanceof Neo4jError ? e : new Neo4jError('Neo.ClientError.Statement.ExternalResourceFailed', `Couldn't load the external resource: ${e instanceof Error ? e.message : String(e)}`, { gqlStatus: '22N43' })
        },
      )
    }
    return {
      next() {
        for (;;) {
          if (failure) throw failure
          if (at < queue.length) {
            const fields = queue[at++]!
            line++
            if (headers && names === null) {
              names = fields
              continue
            }
            const out = row!.slice()
            out[slot] = names ? new Map(names.flatMap((n, i) => (n === null ? [] : [[n, fields[i] ?? null] as const]))) : fields
            ctx.csv = { file, line }
            return out
          }
          if (ctx.tick()) return YIELD
          if (chunks !== null) {
            if (!ended) {
              read()
              return YIELD
            }
            const last = parser.finish()
            chunks = null
            queue = last ? [last] : []
            at = 0
            parser = new CsvParser(separator)
            continue
          }
          const r = input.next()
          if (r === null || r === YIELD) return r
          row = r
          names = null
          ended = false
          const u = url(r, ctx)
          if (typeof u !== 'string') throw typeError(`Type mismatch: expected a URL as String but was ${describe(u)}`)
          chunks = ctx.db.openText(u)[Symbol.asyncIterator]()
          file = u.replace(/^file:/i, '')
          line = 0
        }
      },
      close() {
        void chunks?.return?.()
        input.close?.()
      },
    }
  }
}
