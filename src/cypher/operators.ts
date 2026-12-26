import { argumentError, Neo4jError, typeError } from '../errors.ts'
import { grow, room } from '../memory.ts'
import type { Graph } from '../store/graph.ts'
import { LockWait } from '../store/locks.ts'
import { NodeRecord, PathRecord, RelRecord, Shape, type LabelSet } from '../store/records.ts'
import type { Cursor } from '../store/table.ts'
import { RelCursor, type Transaction } from '../store/transaction.ts'
import { compareOrder, groupKey, groupKeyOf } from '../values/compare.ts'
import { debugValue, formatValue } from '../values/format.ts'
import { Float, iadd, isInt, type Int } from '../values/int.ts'
import type { AggregateCall, Aggregator } from './aggregates.ts'
import { Exec, YIELD, type Fn, type Row, type RowSource } from './exec.ts'
import { describe, propertiesOf, rangeBounds } from './functions.ts'
import { isStorable } from './types.ts'

/** One step of a query plan. Holds no state of a run, so a plan can be cached and shared. */
export abstract class Plan {
  abstract readonly name: string
  details = ''
  /** Expected number of rows. */
  rows = 1
  readonly children: readonly Plan[]
  /** `true` when this step itself reads or writes the graph. */
  readonly touches: boolean
  /** `true` when neither this step nor any below reads or writes the graph. */
  graphFree: boolean
  /** `true` when this step or one below writes. */
  writes: boolean

  constructor(children: readonly Plan[], touchesGraph: boolean, writes = false) {
    this.children = children
    this.touches = touchesGraph
    this.graphFree = !touchesGraph && children.every((c) => c.graphFree)
    this.writes = writes || children.some((c) => c.writes)
  }
  /** The steps that feed this one, without the empty row that every plan begins with. */
  get inputs(): readonly Plan[] {
    return this.children.filter((c) => c.name !== 'Argument')
  }
  /** Starts the step for one argument row, which belongs to the caller. */
  abstract start(ctx: Exec, arg: Row): RowSource
  open(ctx: Exec, arg: Row): RowSource {
    const s = this.start(ctx, arg)
    return ctx.profile ? new Profiled(s, ctx, this) : s
  }
  explain(details: string, rows?: number): this {
    this.details = details
    if (rows !== undefined) this.rows = rows
    return this
  }
}

class Profiled implements RowSource {
  readonly #inner: RowSource
  readonly #stats: { rows: number; hits: number }
  constructor(inner: RowSource, ctx: Exec, plan: Plan) {
    this.#inner = inner
    let s = ctx.profile!.get(plan)
    if (!s) ctx.profile!.set(plan, (s = { rows: 0, hits: 0 }))
    this.#stats = s
  }
  next(): Row | null {
    const r = this.#inner.next()
    if (r !== null && r !== YIELD) this.#stats.rows++
    return r
  }
  close(): void {
    this.#inner.close?.()
  }
}

// ---------------------------------------------------------------- leaves

export class Argument extends Plan {
  readonly name = 'Argument'
  constructor() {
    super([], false)
  }
  start(_: Exec, arg: Row): RowSource {
    let done = false
    return {
      next() {
        if (done) return null
        done = true
        return arg.slice()
      },
    }
  }
}

/** Runs a cursor for every input row and puts what it finds in a slot. */
export class Lookup<R extends NodeRecord | RelRecord> extends Plan {
  readonly name: string
  readonly child: Plan
  readonly slot: number
  /** Opens the cursor; `null` means nothing to find. */
  readonly find: (row: Row, ctx: Exec) => Cursor<R> | null
  /** Label of a plain label scan, or -1 for all nodes. Lets `count()` skip the scan. */
  countOnly: { label: string | null } | null = null
  /** Sets more slots, or rejects the record by returning `false`. */
  readonly bind: ((row: Row, r: R, ctx: Exec) => boolean) | null
  constructor(name: string, child: Plan, slot: number, find: (row: Row, ctx: Exec) => Cursor<R> | null, bind: ((row: Row, r: R, ctx: Exec) => boolean) | null = null) {
    super([child], true)
    this.name = name
    this.child = child
    this.slot = slot
    this.find = find
    this.bind = bind
  }
  start(ctx: Exec, arg: Row): RowSource {
    const { slot, find, bind } = this
    const input = this.child.open(ctx, arg)
    let row: Row | null = null
    let cursor: Cursor<R> | null = null
    return {
      next() {
        for (;;) {
          if (ctx.tick()) return YIELD
          if (cursor === null) {
            row = input.next()
            if (row === null || row === YIELD) return row
            cursor = find(row, ctx)
            continue
          }
          const r = cursor.next()
          if (r === null) {
            cursor = null
            continue
          }
          const out = row!.slice()
          out[slot] = r
          if (bind === null || bind(out, r, ctx)) return out
        }
      },
      close: () => input.close?.(),
    }
  }
}

/** Relationship type names, turned into ids once they exist. */
export class TypeFilter {
  readonly names: readonly string[] | null
  #ids: number[] | null = null
  constructor(names: readonly string[] | null) {
    this.names = names
  }
  ids(graph: Graph): readonly number[] | null {
    if (this.names === null) return null
    if (this.#ids && this.#ids.length === this.names.length) return this.#ids
    this.#ids = this.names.map((n) => graph.types.id(n)).filter((i) => i >= 0)
    return this.#ids
  }
}

export function asNode(v: unknown): NodeRecord | null {
  if (v === null || v instanceof NodeRecord) return v
  throw typeError(`Expected a Node, got: ${debugValue(v)}`)
}
export function asRel(v: unknown): RelRecord | null {
  if (v === null || v instanceof RelRecord) return v
  throw typeError(`Expected a Relationship, got: ${debugValue(v)}`)
}

/** `false` when a relationship is already used in one of the slots of the same MATCH. */
export function unused(row: Row, r: RelRecord, slots: readonly number[]): boolean {
  for (let i = 0; i < slots.length; i++) {
    const v = row[slots[i]!]
    if (v === r) return false
    if (Array.isArray(v) && v.includes(r)) return false
  }
  return true
}

export type Dir = 'out' | 'in' | 'both'

/** Follows one relationship from a node. */
export class Expand extends Plan {
  readonly name: string
  readonly child: Plan
  readonly from: number
  readonly rel: number
  readonly to: number
  readonly dir: Dir
  readonly types: TypeFilter
  /** `true` when the far node is known already. */
  readonly into: boolean
  readonly others: readonly number[]
  constructor(child: Plan, from: number, rel: number, to: number, dir: Dir, types: TypeFilter, into: boolean, others: readonly number[]) {
    super([child], true)
    this.name = into ? 'Expand(Into)' : 'Expand(All)'
    this.child = child
    this.from = from
    this.rel = rel
    this.to = to
    this.dir = dir
    this.types = types
    this.into = into
    this.others = others
  }
  start(ctx: Exec, arg: Row): RowSource {
    if (this.into) return this.#between(ctx, arg)
    const { from, rel, to, dir, others } = this
    const input = this.child.open(ctx, arg)
    const cursor = new RelCursor(ctx.tx)
    const types = this.types.ids(ctx.tx.graph)
    let row: Row | null = null
    return {
      next() {
        for (;;) {
          if (ctx.tick()) return YIELD
          if (row === null) {
            const r = input.next()
            if (r === null || r === YIELD) return r
            const start = asNode(r[from])
            if (start === null || (types !== null && types.length === 0)) continue
            cursor.open(start, dir, types)
            row = r
          }
          const r = cursor.next()
          if (r === null) {
            row = null
            continue
          }
          if (others.length > 0 && !unused(row, r, others)) continue
          const out = row.slice()
          out[rel] = r
          out[to] = cursor.other(r)
          return out
        }
      },
      close: () => input.close?.(),
    }
  }
  #between(ctx: Exec, arg: Row): RowSource {
    const { from, rel, to, dir, others } = this
    const input = this.child.open(ctx, arg)
    const types = this.types.ids(ctx.tx.graph)
    const finder = new Between(ctx, dir, types)
    let row: Row | null = null
    let found = NO_RELS
    let at = 0
    return {
      next() {
        for (;;) {
          if (ctx.tick()) return YIELD
          if (row === null) {
            const r = input.next()
            if (r === null || r === YIELD) return r
            const start = asNode(r[from]), end = asNode(r[to])
            if (start === null || end === null || (types !== null && types.length === 0)) continue
            found = finder.find(start, end)
            at = 0
            if (found.length === 0) continue
            row = r
          }
          if (at === found.length) {
            row = null
            continue
          }
          const r = found[at++]!
          if (others.length > 0 && !unused(row, r, others)) continue
          const out = row.slice()
          out[rel] = r
          return out
        }
      },
      close: () => input.close?.(),
    }
  }
}

const NO_RELS: readonly RelRecord[] = []
/**
 * Finds the relationships between two nodes, from the side that has fewer. When one node stays the same for several
 * rows, as after expanding from it, its relationships are read once and kept by the node at their other end.
 */
class Between {
  readonly #ctx: Exec
  readonly #dir: Dir
  readonly #back: Dir
  readonly #types: readonly number[] | null
  readonly #cursor: RelCursor
  readonly #start = new Side()
  readonly #end = new Side()
  #commits = -1

  constructor(ctx: Exec, dir: Dir, types: readonly number[] | null) {
    this.#ctx = ctx
    this.#dir = dir
    this.#back = dir === 'out' ? 'in' : dir === 'in' ? 'out' : 'both'
    this.#types = types
    this.#cursor = new RelCursor(ctx.tx)
  }
  find(start: NodeRecord, end: NodeRecord): readonly RelRecord[] {
    const { tx } = this.#ctx
    // What was read before is out of date after any change, committed or not.
    const keep = !tx.hasChanges
    if (!keep || tx.graph.commits !== this.#commits) {
      this.#commits = tx.graph.commits
      this.#start.node = this.#end.node = null
    }
    // Skipping a miss changes which side we cache next. With multiple types the two
    // sides can list them in different orders. The masks cover committed edges only.
    if (keep && (this.#types?.length === 1 || tx.graph.types.names.length === 1)) {
      const possible = (this.#dir !== 'in' && start.mayConnectTo(end)) || (this.#dir !== 'out' && end.mayConnectTo(start))
      if (!possible) return NO_RELS
    }
    const l = this.#find(start, end, keep)
    // In the same order whichever side was read.
    return l.length > 1 && this.#dir === 'both' ? [...l.filter((r) => r.start === start), ...l.filter((r) => r.start !== start)] : l
  }
  #find(start: NodeRecord, end: NodeRecord, keep: boolean): readonly RelRecord[] {
    const a = this.#start, b = this.#end
    a.turn(start)
    b.turn(end)
    if (a.known !== null) return a.known.get(end) ?? NO_RELS
    if (b.known !== null) return b.known.get(start) ?? NO_RELS
    const da = roughDegree(start, this.#dir), db = roughDegree(end, this.#back)
    const work = Math.min(da, db)
    // Reading all relationships of a node pays once as much has been spent on it.
    if (keep && a.spent >= da && a.spent > 0) return this.#read(a, start, this.#dir).get(end) ?? NO_RELS
    if (keep && b.spent >= db && b.spent > 0) return this.#read(b, end, this.#back).get(start) ?? NO_RELS
    a.spent += work
    b.spent += work
    const cursor = this.#cursor
    const [near, far] = db < da ? [end, start] : [start, end]
    cursor.open(near, db < da ? this.#back : this.#dir, this.#types, far)
    let out: RelRecord[] | null = null
    for (let r = cursor.next(); r !== null; r = cursor.next()) if (cursor.other(r) === far) (out ??= []).push(r)
    return out ?? NO_RELS
  }
  #read(side: Side, node: NodeRecord, dir: Dir): Map<NodeRecord, RelRecord[]> {
    const known = (side.known = new Map<NodeRecord, RelRecord[]>())
    const cursor = this.#cursor
    cursor.open(node, dir, this.#types)
    for (let r = cursor.next(); r !== null; r = cursor.next()) {
      const other = cursor.other(r)
      const l = known.get(other)
      if (l) l.push(r)
      else known.set(other, [r])
    }
    return known
  }
}
/** The node at one end of the last row. */
class Side {
  node: NodeRecord | null = null
  spent = 0
  known: Map<NodeRecord, RelRecord[]> | null = null
  turn(node: NodeRecord): void {
    if (node === this.node) return
    this.node = node
    this.spent = 0
    this.known = null
  }
}

export function roughDegree(n: NodeRecord, dir: Dir): number {
  let d = 0
  if (dir !== 'in' && n.outs !== null) for (const l of n.outs) d += l.live
  if (dir !== 'out' && n.ins !== null) for (const l of n.ins) d += l.live
  return d
}

// ---------------------------------------------------------------- row by row

export class Filter extends Plan {
  readonly name: string = 'Filter'
  readonly child: Plan
  readonly test: Fn
  constructor(child: Plan, test: Fn, readsGraph = true) {
    super([child], readsGraph)
    this.child = child
    this.test = test
  }
  start(ctx: Exec, arg: Row): RowSource {
    const input = this.child.open(ctx, arg)
    const { test } = this
    return {
      next() {
        for (;;) {
          const row = input.next()
          if (row === null || row === YIELD) return row
          if (test(row, ctx) === true) return row
          if (ctx.tick()) return YIELD
        }
      },
      close: () => input.close?.(),
    }
  }
}

export class Project extends Plan {
  readonly name: string = 'Projection'
  readonly child: Plan
  readonly items: readonly { slot: number; f: Fn }[]
  constructor(child: Plan, items: readonly { slot: number; f: Fn }[], readsGraph = false) {
    super([child], readsGraph)
    this.child = child
    this.items = items
  }
  start(ctx: Exec, arg: Row): RowSource {
    const input = this.child.open(ctx, arg)
    const { items } = this
    return {
      next() {
        const row = input.next()
        if (row === null || row === YIELD) return row
        for (let i = 0; i < items.length; i++) row[items[i]!.slot] = items[i]!.f(row, ctx)
        return row
      },
      close: () => input.close?.(),
    }
  }
}

export class Unwind extends Plan {
  readonly name = 'Unwind'
  readonly child: Plan
  readonly list: Fn
  readonly slot: number
  constructor(child: Plan, list: Fn, slot: number, readsGraph: boolean) {
    super([child], readsGraph)
    this.child = child
    this.list = list
    this.slot = slot
  }
  start(ctx: Exec, arg: Row): RowSource {
    const input = this.child.open(ctx, arg)
    const { list, slot } = this
    let row: Row | null = null
    let items: readonly unknown[] = []
    let i = 0
    return {
      next() {
        for (;;) {
          if (row !== null && i < items.length) {
            const out = row.slice()
            out[slot] = items[i++]
            return out
          }
          if (ctx.tick()) return YIELD
          const r = input.next()
          if (r === null || r === YIELD) return r
          const v = list(r, ctx)
          items = Array.isArray(v) ? v : v === null ? [] : [v]
          row = r
          i = 0
        }
      },
      close: () => input.close?.(),
    }
  }
}

/** `UNWIND range(a, b)` without building the list. */
export class UnwindRange extends Plan {
  readonly name = 'Unwind'
  readonly child: Plan
  readonly args: readonly Fn[]
  readonly slot: number
  constructor(child: Plan, args: readonly Fn[], slot: number, readsGraph: boolean) {
    super([child], readsGraph)
    this.child = child
    this.args = args
    this.slot = slot
  }
  start(ctx: Exec, arg: Row): RowSource {
    const input = this.child.open(ctx, arg)
    const { args, slot } = this
    let row: Row | null = null
    let at: Int = 0, to: Int = 0, step: Int = 1
    return {
      next() {
        for (;;) {
          if (ctx.tick()) return YIELD
          if (row !== null) {
            if (step > 0 ? at <= to : at >= to) {
              const out = row.slice()
              out[slot] = at
              if (at === to) row = null
              else at = iadd(at, step)
              return out
            }
            row = null
          }
          const r = input.next()
          if (r === null || r === YIELD) return r
          const bounds = rangeBounds(args.map((f) => f(r, ctx)))
          if (!bounds) continue
          at = bounds.from
          to = bounds.to
          step = bounds.step
          row = r
        }
      },
      close: () => input.close?.(),
    }
  }
}

export class Skip extends Plan {
  readonly name = 'Skip'
  readonly child: Plan
  readonly count: Fn
  constructor(child: Plan, count: Fn) {
    super([child], false)
    this.child = child
    this.count = count
  }
  start(ctx: Exec, arg: Row): RowSource {
    const input = this.child.open(ctx, arg)
    let left = rowCount(this.count(arg, ctx), 'SKIP: ')
    return {
      next() {
        for (;;) {
          const row = input.next()
          if (row === null || row === YIELD || left <= 0) return row
          left--
        }
      },
      close: () => input.close?.(),
    }
  }
}

/** Checks a number of rows given to SKIP, LIMIT or IN TRANSACTIONS. */
export function rowCount(v: unknown, clause = ''): number {
  const message = `${clause}Invalid input. '${formatValue(v)}' is not a valid value. Must be a non-negative integer.`
  if (!isInt(v)) throw argumentError(message, 'InvalidArgumentType')
  if (v < 0) throw argumentError(message, 'NegativeIntegerArgument')
  return Number(v)
}

export class Limit extends Plan {
  readonly name = 'Limit'
  readonly child: Plan
  readonly count: Fn
  constructor(child: Plan, count: Fn) {
    super([child], false)
    this.child = child
    this.count = count
  }
  start(ctx: Exec, arg: Row): RowSource {
    let left = rowCount(this.count(arg, ctx), 'LIMIT: ')
    const input = this.child.open(ctx, arg)
    // Writes happen for all rows, also for those that are not returned.
    const { writes } = this.child
    return {
      next() {
        if (left > 0) {
          const row = input.next()
          if (row !== null && row !== YIELD) left--
          return row
        }
        if (writes) {
          for (;;) {
            const row = input.next()
            if (row === null || row === YIELD) return row
            if (ctx.tick()) return YIELD
          }
        }
        input.close?.()
        return null
      },
      close: () => input.close?.(),
    }
  }
}

export class Distinct extends Plan {
  readonly name = 'Distinct'
  readonly child: Plan
  readonly slots: readonly number[]
  constructor(child: Plan, slots: readonly number[]) {
    super([child], false)
    this.child = child
    this.slots = slots
  }
  start(ctx: Exec, arg: Row): RowSource {
    const input = this.child.open(ctx, arg)
    const { slots } = this
    const seen = new Set<unknown>()
    const one = slots.length === 1 ? slots[0]! : -1
    return {
      next() {
        for (;;) {
          const row = input.next()
          if (row === null || row === YIELD) return row
          const k = one >= 0 ? groupKey(row[one]) : groupKeyOf(slots.map((s) => row[s]))
          if (!seen.has(k)) {
            grow(seen.size)
            seen.add(k)
            return row
          }
          if (ctx.tick()) return YIELD
        }
      },
      close: () => input.close?.(),
    }
  }
}

// ---------------------------------------------------------------- blocking

export class Aggregate extends Plan {
  readonly name = 'EagerAggregation'
  readonly child: Plan
  readonly keys: readonly { slot: number; f: Fn }[]
  readonly aggregates: readonly AggregateCall[]
  constructor(child: Plan, keys: readonly { slot: number; f: Fn }[], aggregates: readonly AggregateCall[]) {
    super([child], false)
    this.child = child
    this.keys = keys
    this.aggregates = aggregates
  }
  /** Counting all nodes or relationships, or all of one kind, only needs a number the graph keeps. */
  #known(ctx: Exec): number | null {
    const { child, aggregates } = this
    const { graph, hasChanges } = ctx.tx
    if (hasChanges || !(child instanceof Lookup || child instanceof RelLookup) || !child.countOnly || !(child.child instanceof Argument)) return null
    // Each scanned entity appears once, but several relationships can share an endpoint.
    const unique = child instanceof Lookup ? child.slot : child.rel
    for (const { counts, distinct } of aggregates) {
      if (counts === '*' || counts === unique) continue
      if (distinct || !(child instanceof RelLookup) || (counts !== child.from && counts !== child.to)) return null
    }
    if (child instanceof Lookup) {
      const { label } = child.countOnly as { label: string | null }
      return label === null ? graph.nodes.size : graph.labelCount(graph.labels.id(label))
    }
    const types = child.types?.ids(graph) ?? null
    return types === null ? graph.rels.size : [...new Set(types)].reduce((n, t) => n + graph.typeCount(t), 0)
  }
  start(ctx: Exec, arg: Row): RowSource {
    const { keys, aggregates, child } = this
    const known = keys.length === 0 ? this.#known(ctx) : null
    if (known !== null) {
      const out = arg.slice()
      for (const a of aggregates) out[a.slot] = known
      return listSource([out])
    }
    const input = child.open(ctx, arg)
    if (keys.length === 0 && aggregates.length === 1) return singleAggregate(aggregates[0]!, input, arg, ctx)
    const groups = new Map<unknown, { row: Row; state: Aggregator[] }>()
    let out: Iterator<{ row: Row; state: Aggregator[] }> | null = null
    let single: { row: Row; state: Aggregator[] } | null = null
    const create = (row: Row, values: unknown[]): { row: Row; state: Aggregator[] } => {
      void row
      const base = arg.slice()
      for (let i = 0; i < keys.length; i++) base[keys[i]!.slot] = values[i]
      return { row: base, state: aggregates.map((a) => a.make()) }
    }
    return {
      next() {
        while (out === null) {
          const row = input.next()
          if (row === YIELD) return row
          if (row === null) {
            if (keys.length === 0) out = [single ?? create(arg, [])][Symbol.iterator]()
            else out = groups.values()
            break
          }
          let g: { row: Row; state: Aggregator[] } | null | undefined
          if (keys.length === 0) g = single ??= create(row, [])
          else {
            let k: unknown, values: unknown[]
            if (keys.length === 1) {
              const v = keys[0]!.f(row, ctx)
              values = [v]
              k = groupKey(v)
            } else {
              values = keys.map((x) => x.f(row, ctx))
              k = groupKeyOf(values)
            }
            g = groups.get(k)
            if (!g) {
              grow(groups.size)
              groups.set(k, (g = create(row, values)))
            }
          }
          const { state } = g
          for (let i = 0; i < state.length; i++) state[i]!.add(aggregates[i]!.value(row, ctx), row, ctx)
          if (ctx.tick()) return YIELD
        }
        const r = out.next()
        if (r.done) return null
        const { row, state } = r.value
        for (let i = 0; i < state.length; i++) row[aggregates[i]!.slot] = state[i]!.result()
        return row
      },
      close: () => input.close?.(),
    }
  }
}

/**
 * A single aggregate without grouping produces one row even on empty input.
 * Keep the expression and accumulator directly, without a group table or a loop over columns.
 */
function singleAggregate(call: AggregateCall, input: RowSource, arg: Row, ctx: Exec): RowSource {
  const { slot, value } = call
  const state = call.make()
  let done = false
  return {
    next() {
      while (!done) {
        const row = input.next()
        if (row === YIELD) return row
        if (row === null) {
          done = true
          const out = arg.slice()
          out[slot] = state.result()
          return out
        }
        state.add(value(row, ctx), row, ctx)
        if (ctx.tick()) return YIELD
      }
      return null
    },
    close: () => input.close?.(),
  }
}

export function listSource(rows: Row[]): RowSource {
  let i = 0
  return { next: () => (i < rows.length ? rows[i++]! : null) }
}

export interface SortKey {
  f: Fn
  desc: boolean
}

export class Sort extends Plan {
  readonly name: string
  readonly child: Plan
  readonly keys: readonly SortKey[]
  /** Keeps only this many rows. */
  readonly top: Fn | null
  constructor(child: Plan, keys: readonly SortKey[], top: Fn | null) {
    super([child], false)
    this.name = top ? 'Top' : 'Sort'
    this.child = child
    this.keys = keys
    this.top = top
  }
  start(ctx: Exec, arg: Row): RowSource {
    const limit = this.top ? (this.top(arg, ctx) as number) : Infinity
    const input = this.child.open(ctx, arg)
    const { keys } = this
    type Item = { key: unknown; more: unknown[] | null; row: Row }
    const items: Item[] = []
    let sorted = false
    let i = 0
    // Array.sort is stable. A later row tied with the cutoff cannot enter the first limit rows.
    const compareKeys = (key: unknown, more: unknown[] | null, b: Item): number => {
      const c = compareOrder(key, b.key)
      if (c !== 0) return keys[0]!.desc ? -c : c
      for (let k = 1; k < keys.length; k++) {
        const d = compareOrder(more![k - 1], b.more![k - 1])
        if (d !== 0) return keys[k]!.desc ? -d : d
      }
      return 0
    }
    const compare = (a: Item, b: Item): number => compareKeys(a.key, a.more, b)
    // Trim in batches so ordered inputs benefit from the native sort's linear runs.
    let cap = Math.max(128, limit * 2)
    let rejected = false
    let worst: Item | null = null
    const trim = (): void => {
      // Sorting needs a copy and a half.
      if (items.length > 1 << 19) room(16 * items.length)
      items.sort(compare)
      if (items.length > limit) items.length = limit
    }
    const trimBatch = (): void => {
      trim()
      // On reverse-ordered input every row beats the cutoff. Skip that comparison for one batch.
      if (worst !== null && !rejected) {
        cap = Math.max(1024, cap)
        worst = null
      } else worst = items[limit - 1]!
      rejected = false
    }
    let more = keys.length > 1 ? new Array<unknown>(keys.length - 1) : null
    return {
      next() {
        while (!sorted) {
          const row = input.next()
          if (row === YIELD) return row
          if (row === null) {
            trim()
            sorted = true
            break
          }
          const key = keys[0]!.f(row, ctx)
          // Evaluate all keys in order, even when the first key already rules the row out.
          for (let k = 1; k < keys.length; k++) more![k - 1] = keys[k]!.f(row, ctx)
          if (limit > 0 && (worst === null || compareKeys(key, more, worst) < 0)) {
            const item = { key, more, row }
            // Only a retained row takes ownership of the secondary keys.
            if (more) more = new Array<unknown>(keys.length - 1)
            if (limit === 1) items[0] = worst = item
            else {
              items.push(item)
              if (items.length === cap) trimBatch()
            }
          } else rejected = true
          if (ctx.tick()) return YIELD
        }
        return i < items.length ? items[i++]!.row : null
      },
      close: () => input.close?.(),
    }
  }
}

// ---------------------------------------------------------------- nested plans

export class Apply extends Plan {
  readonly name: string = 'Apply'
  readonly child: Plan
  readonly inner: Plan
  constructor(child: Plan, inner: Plan) {
    super([child, inner], false)
    this.child = child
    this.inner = inner
  }
  start(ctx: Exec, arg: Row): RowSource {
    const input = this.child.open(ctx, arg)
    const { inner } = this
    let open: RowSource | null = null
    return {
      next() {
        for (;;) {
          if (open === null) {
            const row = input.next()
            if (row === null || row === YIELD) return row
            open = inner.open(ctx, row)
          }
          const r = open.next()
          if (r !== null) return r
          open = null
          if (ctx.tick()) return YIELD
        }
      },
      close: () => {
        open?.close?.()
        input.close?.()
      },
    }
  }
}

/** Keeps the outer row, with nulls, when the inner plan finds nothing. */
export class Optional extends Plan {
  readonly name = 'Optional'
  readonly child: Plan
  readonly inner: Plan
  readonly slots: readonly number[]
  constructor(child: Plan, inner: Plan, slots: readonly number[]) {
    super([child, inner], false)
    this.child = child
    this.inner = inner
    this.slots = slots
  }
  start(ctx: Exec, arg: Row): RowSource {
    const input = this.child.open(ctx, arg)
    const { inner, slots } = this
    let row: Row | null = null
    let open: RowSource | null = null
    let found = false
    return {
      next() {
        for (;;) {
          if (open === null) {
            row = input.next()
            if (row === null || row === YIELD) return row
            open = inner.open(ctx, row)
            found = false
          }
          const r = open.next()
          if (r === YIELD) return r
          if (r !== null) {
            found = true
            return r
          }
          open = null
          if (!found) {
            for (const s of slots) row![s] = null
            return row
          }
          if (ctx.tick()) return YIELD
        }
      },
      close: () => {
        open?.close?.()
        input.close?.()
      },
    }
  }
}

/** A subquery without RETURN: runs to its end, then passes the outer row on. */
export class ForEachRow extends Plan {
  readonly name = 'SubqueryForeach'
  readonly child: Plan
  readonly inner: Plan
  constructor(child: Plan, inner: Plan) {
    super([child, inner], false)
    this.child = child
    this.inner = inner
  }
  start(ctx: Exec, arg: Row): RowSource {
    const input = this.child.open(ctx, arg)
    const { inner } = this
    let row: Row | null = null
    let open: RowSource | null = null
    return {
      next() {
        for (;;) {
          if (open === null) {
            row = input.next()
            if (row === null || row === YIELD) return row
            open = inner.open(ctx, row)
          }
          for (;;) {
            const r = open.next()
            if (r === YIELD) return r
            if (r === null) break
            if (ctx.tick()) return YIELD
          }
          open = null
          return row
        }
      },
      close: () => {
        open?.close?.()
        input.close?.()
      },
    }
  }
}

export class Union extends Plan {
  readonly name = 'Union'
  readonly parts: readonly { plan: Plan; from: readonly number[] }[]
  readonly to: readonly number[]
  constructor(parts: readonly { plan: Plan; from: readonly number[] }[], to: readonly number[]) {
    super(parts.map((p) => p.plan), false)
    this.parts = parts
    this.to = to
  }
  start(ctx: Exec, arg: Row): RowSource {
    const { parts, to } = this
    let i = 0
    let open: RowSource | null = null
    return {
      next() {
        while (i < parts.length) {
          const { plan, from } = parts[i]!
          open ??= plan.open(ctx, arg)
          const row = open.next()
          if (row === YIELD) return row
          if (row !== null) {
            const values = from.map((s) => row[s])
            to.forEach((s, k) => (row[s] = values[k]))
            return row
          }
          open = null
          i++
        }
        return null
      },
      close: () => open?.close?.(),
    }
  }
}

/** Runs the first part whose condition holds, `WHEN ... THEN ... ELSE ...`. */
export class Conditional extends Plan {
  readonly name = 'ConditionalApply'
  readonly parts: readonly { when: Fn | null; plan: Plan; from: readonly number[] }[]
  readonly to: readonly number[]
  constructor(parts: readonly { when: Fn | null; plan: Plan; from: readonly number[] }[], to: readonly number[], reads: boolean) {
    super(parts.map((p) => p.plan), reads)
    this.parts = parts
    this.to = to
  }
  start(ctx: Exec, arg: Row): RowSource {
    const { parts, to } = this
    let open: RowSource | null = null, from: readonly number[] | null = null
    return {
      next() {
        if (from === null) {
          const part = parts.find((p) => p.when === null || p.when(arg, ctx) === true)
          from = part?.from ?? []
          open = part?.plan.open(ctx, arg) ?? null
        }
        const row = open === null ? null : open.next()
        if (row === null || row === YIELD) return row
        const values = from.map((s) => row[s])
        to.forEach((s, k) => (row[s] = values[k]))
        return row
      },
      close: () => open?.close?.(),
    }
  }
}

/** Reads all rows into a table, which every part of the query after it can read from the start. */
export class WithTable extends Plan {
  readonly name = 'Table'
  readonly child: Plan
  readonly inner: Plan
  /** Holds the table while the inner query runs. */
  readonly slot: number
  constructor(child: Plan, inner: Plan, slot: number) {
    super([child, inner], false)
    this.child = child
    this.inner = inner
    this.slot = slot
  }
  start(ctx: Exec, arg: Row): RowSource {
    const { inner, slot } = this
    const input = this.child.open(ctx, arg)
    const rows: Row[] = []
    let open: RowSource | null = null
    return {
      next() {
        while (open === null) {
          const row = input.next()
          if (row === YIELD) return row
          if (row === null) {
            const start = arg.slice()
            start[slot] = rows
            open = inner.open(ctx, start)
          } else rows.push(row)
        }
        return open.next()
      },
      close: () => (open ?? input).close?.(),
    }
  }
}
export class TableRows extends Plan {
  readonly name = 'TableRows'
  readonly slot: number
  constructor(slot: number) {
    super([], false)
    this.slot = slot
  }
  start(_: Exec, arg: Row): RowSource {
    const rows = arg[this.slot] as Row[]
    let i = 0
    return { next: () => (i < rows.length ? rows[i++]!.slice() : null) }
  }
}

/** Reads its whole input before passing anything on. */
export class Eager extends Plan {
  readonly name = 'Eager'
  readonly child: Plan
  constructor(child: Plan) {
    super([child], false)
    this.child = child
  }
  start(ctx: Exec, arg: Row): RowSource {
    const input = this.child.open(ctx, arg)
    const rows: Row[] = []
    let i = 0, full = false
    return {
      next() {
        while (!full) {
          const row = input.next()
          if (row === YIELD) return row
          if (row === null) full = true
          else rows.push(row)
          if (ctx.tick()) return YIELD
        }
        return i < rows.length ? rows[i++]! : null
      },
      close: () => input.close?.(),
    }
  }
}

// ---------------------------------------------------------------- writing

/** A single change. Takes its locks before it changes anything, so it can be run again after a wait. */
export type Change = (row: Row, ctx: Exec) => void

/**
 * Applies changes to every row. The whole input is read first and all changes are made before the first row
 * goes on, so a clause never sees its own effects.
 */
export class Write extends Plan {
  readonly name: string
  readonly child: Plan
  readonly changes: readonly Change[]
  /** Passes rows on as they come. Safe when nothing later in the query reads the graph. */
  streams = false
  constructor(name: string, child: Plan, changes: readonly Change[], readsGraph = true) {
    super([child], readsGraph, true)
    this.graphFree = false
    this.name = name
    this.child = child
    this.changes = changes
  }
  start(ctx: Exec, arg: Row): RowSource {
    const { changes } = this
    return writeSource(ctx, this.child.open(ctx, arg), this.streams, (row) => {
      let i = 0
      return () => {
        for (; i < changes.length; i++) changes[i]!(row, ctx)
        return [row]
      }
    })
  }
}

/** Runs `step` until it returns rows. It may throw {@link LockWait} and is then called again later. */
type Step = () => Row[] | null
export function writeSource(ctx: Exec, input: RowSource, streams: boolean, begin: (row: Row) => Step): RowSource {
  const rows: Row[] = []
  const done: Row[] = []
  let full = false
  let i = 0, o = 0
  let step: Step | null = null
  return {
    next() {
      while (!full && !streams) {
        const row = input.next()
        if (row === YIELD) return row
        if (row === null) full = true
        else rows.push(row)
        if (ctx.tick()) return YIELD
      }
      for (;;) {
        if (streams && o < done.length) {
          const r = done[o++]!
          if (o === done.length) done.length = o = 0
          return r
        }
        if (step === null) {
          let row: Row | null
          if (streams) {
            row = input.next()
            if (row === null || row === YIELD) return row
          } else {
            if (i >= rows.length) break
            row = rows[i]!
            rows[i++] = null as unknown as Row
          }
          step = begin(row)
        }
        try {
          const out = step()
          if (out === null) return YIELD
          step = null
          for (const r of out) done.push(r)
        } catch (e) {
          if (!(e instanceof LockWait)) throw e
          ctx.wait = e.ready
          ctx.lockWait = true
          return YIELD
        }
        if (ctx.tick()) return YIELD
      }
      return o < done.length ? done[o++]! : null
    },
    close: () => input.close?.(),
  }
}

/** Finds a pattern or creates it. */
export class Merge extends Plan {
  readonly name = 'Merge'
  readonly child: Plan
  readonly match: Plan
  readonly create: readonly Change[]
  readonly onMatch: readonly Change[]
  /** Slots of the nodes known before. Holding them keeps two transactions from creating the same relationship. */
  readonly anchors: readonly number[]
  /** Rejects values that can never match. */
  readonly check: Change
  constructor(child: Plan, match: Plan, o: { check: Change; create: readonly Change[]; onCreate: readonly Change[]; onMatch: readonly Change[]; anchors: readonly number[] }) {
    super([child, match], true, true)
    this.child = child
    this.match = match
    this.check = o.check
    this.create = [...o.create, ...o.onCreate]
    this.onMatch = o.onMatch
    this.anchors = o.anchors
  }
  start(ctx: Exec, arg: Row): RowSource {
    const { match, create, onMatch, anchors, check } = this
    const { graph } = ctx.tx
    return writeSource(ctx, this.child.open(ctx, arg), false, (row) => {
      let search: RowSource | null = null
      let found: Row[] = []
      let creating = false
      let r = 0, i = 0
      /** Number of commits when the search began. */
      let commits = -1
      return () => {
        for (;;) {
          if (!creating) {
            if (search === null && found.length === 0) {
              check(row, ctx)
              commits = graph.commits
              search = match.open(ctx, row)
            }
            while (search !== null) {
              const m = search.next()
              if (m === YIELD) return null
              if (m === null) search = null
              else found.push(m)
            }
            if (found.length > 0) {
              for (; r < found.length; r++, i = 0) for (; i < onMatch.length; i++) onMatch[i]!(found[r]!, ctx)
              return found
            }
            for (const a of anchors) {
              const n = row[a]
              if (n instanceof NodeRecord) ctx.tx.claim(n)
            }
            if (graph.commits !== commits) continue
            creating = true
            i = 0
          }
          try {
            for (; i < create.length; i++) create[i]!(row, ctx)
            return [row]
          } catch (e) {
            // Someone else holds the value. When they are done it may exist, so look again.
            if (e instanceof LockWait && i === 0) {
              creating = false
              found = []
            }
            throw e
          }
        }
      }
    })
  }
}

export class Foreach extends Plan {
  readonly name = 'Foreach'
  readonly child: Plan
  readonly list: Fn
  readonly slot: number
  readonly inner: Plan
  constructor(child: Plan, list: Fn, slot: number, inner: Plan) {
    super([child, inner], true, true)
    this.child = child
    this.list = list
    this.slot = slot
    this.inner = inner
  }
  start(ctx: Exec, arg: Row): RowSource {
    const { list, slot, inner } = this
    return writeSource(ctx, this.child.open(ctx, arg), false, (row) => {
      const v = list(row, ctx)
      if (v !== null && !Array.isArray(v)) throw typeError(`Type mismatch: expected List<T> but was ${describe(v)}`)
      const items = v === null ? [] : (v as unknown[])
      let i = 0
      let open: RowSource | null = null
      return () => {
        for (;;) {
          if (open === null) {
            if (i >= items.length) return [row]
            const r = row.slice()
            r[slot] = items[i++]
            open = inner.open(ctx, r)
          }
          const r = open.next()
          if (r === YIELD) return null
          if (r === null) open = null
        }
      }
    })
  }
}

/** Checks a value before it is stored, and gives lists of mixed numbers one type. */
export function storable(v: unknown): unknown {
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null) return v
  if (!isStorable(v)) {
    if (Array.isArray(v)) {
      const inner = v.find((x) => x === null || Array.isArray(x) || x instanceof Map || x instanceof NodeRecord || x instanceof RelRecord)
      if (inner !== undefined && inner !== null && !Array.isArray(inner)) return storable(inner)
      if (Array.isArray(inner)) throw typeError('Collections containing collections can not be stored in properties.', 'InvalidPropertyType')
      if (inner === null) throw typeError('Collections containing null values can not be stored in properties.', 'InvalidPropertyType')
      throw typeError('Neo4j only supports a subset of Cypher types for storage as singleton or array properties. Please refer to section cypher/syntax/values of the manual for more details.', 'InvalidPropertyType')
    }
    throw typeError(`Property values can only be of primitive types or arrays thereof. Encountered: ${debugValue(v)}.`, 'InvalidPropertyType')
  }
  if (Array.isArray(v) && v.some((x) => x instanceof Float || (typeof x === 'number' && !Number.isInteger(x)))) {
    return v.map((x) => (isInt(x) ? new Float(Number(x)) : x))
  }
  return v
}

/** Shape and values for the properties of a new entity. Nulls are left out. */
export function newProperties(entries: Iterable<readonly [string, unknown]>): { shape: Shape; values: unknown[] } {
  let shape = Shape.EMPTY
  const values: unknown[] = []
  for (const [k, v] of entries) {
    if (v === null) continue
    const at = shape.slot(k)
    if (at >= 0) {
      values[at] = storable(v)
      continue
    }
    shape = shape.with(k)
    values.push(storable(v))
  }
  return values.length === 0 ? NO_PROPERTIES : { shape, values: values.slice() }
}
/** Shared, which is safe because the values of a record are only ever replaced. */
export const NO_PROPERTIES: { shape: Shape; values: unknown[] } = { shape: Shape.EMPTY, values: [] }
export function propertyEntries(v: unknown, tx: Transaction): Map<string, unknown> {
  if (v instanceof Map) return v as Map<string, unknown>
  if (v instanceof NodeRecord || v instanceof RelRecord) return propertiesOf(tx, v)
  throw typeError(`Expected a map, node or relationship, but was ${describe(v)}`)
}

export type LabelsOf = (row: Row, ctx: Exec) => LabelSet

export function createNodeChange(slot: number, labels: LabelsOf, props: (row: Row, ctx: Exec) => { shape: Shape; values: unknown[] }): Change {
  return (row, ctx) => {
    const { shape, values } = props(row, ctx)
    row[slot] = ctx.tx.createNode(labels(row, ctx), shape, values)
  }
}
export function createRelChange(slot: number, type: (row: Row, ctx: Exec) => number, from: number, to: number, props: (row: Row, ctx: Exec) => { shape: Shape; values: unknown[] }, names: [string, string]): Change {
  return (row, ctx) => {
    const a = asNode(row[from]), b = asNode(row[to])
    if (a === null || b === null) {
      throw new Neo4jError('Neo.ClientError.Statement.ArgumentError', `Failed to create relationship \`${slotName(row, slot)}\`, node \`${a === null ? names[0] : names[1]}\` is missing. If you prefer to simply ignore rows where a relationship node is missing, set 'dbms.cypher.lenient_create_relationship = true' in neo4j.conf`, { gqlStatus: '22N51' })
    }
    const { shape, values } = props(row, ctx)
    row[slot] = ctx.tx.createRel(type(row, ctx), a, b, shape, values)
  }
}
const slotName = (_: Row, slot: number): string => `  UNNAMED${slot}`

/** What a write targets: a node or relationship, or `null` to skip. */
export function asEntity(v: unknown): NodeRecord | RelRecord | null {
  if (v === null || v instanceof NodeRecord || v instanceof RelRecord) return v
  throw typeError(`Expected a node or a relationship, but was ${describe(v)}`)
}

export function deleteChange(f: Fn, detach: boolean): Change {
  return (row, ctx) => {
    const v = f(row, ctx)
    if (v === null) return
    if (v instanceof NodeRecord) ctx.tx.deleteNode(v, detach)
    else if (v instanceof RelRecord) ctx.tx.deleteRel(v)
    else if (v instanceof PathRecord) {
      for (const r of v.rels) ctx.tx.deleteRel(r)
      for (const n of v.nodes) ctx.tx.deleteNode(n, detach)
    } else throw typeError(`Expected a Node, Relationship or Path, but got a ${describe(v)}`)
  }
}

// ---------------------------------------------------------------- relationship lookups

/** Finds relationships first and takes both nodes from them. */
export class RelLookup extends Plan {
  readonly name: string
  readonly child: Plan
  readonly rel: number
  readonly from: number
  readonly to: number
  readonly dir: Dir
  /** Which of the two nodes are known before. */
  readonly bound: readonly [boolean, boolean]
  readonly find: (row: Row, ctx: Exec) => Cursor<RelRecord> | null
  readonly others: readonly number[]
  readonly types: TypeFilter | null
  /** Types of a plain scan over all relationships. Lets `count()` skip the scan. */
  countOnly = false
  constructor(name: string, child: Plan, o: { rel: number; from: number; to: number; dir: Dir; bound: readonly [boolean, boolean]; find: (row: Row, ctx: Exec) => Cursor<RelRecord> | null; others: readonly number[]; types: TypeFilter | null }) {
    super([child], true)
    this.name = name
    this.child = child
    this.rel = o.rel
    this.from = o.from
    this.to = o.to
    this.dir = o.dir
    this.bound = o.bound
    this.find = o.find
    this.others = o.others
    this.types = o.types
  }
  start(ctx: Exec, arg: Row): RowSource {
    const { rel, from, to, dir, bound, find, others } = this
    const input = this.child.open(ctx, arg)
    const types = this.types?.ids(ctx.tx.graph) ?? null
    let row: Row | null = null
    let cursor: Cursor<RelRecord> | null = null
    let again: RelRecord | null = null
    const place = (r: RelRecord, a: NodeRecord, b: NodeRecord): Row | null => {
      if ((bound[0] && row![from] !== a) || (bound[1] && row![to] !== b) || (from === to && a !== b)) return null
      const out = row!.slice()
      out[rel] = r
      out[from] = a
      out[to] = b
      return out
    }
    return {
      next() {
        for (;;) {
          if (ctx.tick()) return YIELD
          if (again !== null) {
            const r = again
            again = null
            const out = place(r, r.end, r.start)
            if (out) return out
          }
          if (cursor === null) {
            row = input.next()
            if (row === null || row === YIELD) return row
            cursor = find(row, ctx)
            continue
          }
          const r = cursor.next()
          if (r === null) {
            cursor = null
            continue
          }
          if ((types !== null && !types.includes(r.type)) || (others.length > 0 && !unused(row!, r, others))) continue
          if (dir === 'both' && r.start !== r.end) again = r
          const out = dir === 'in' ? place(r, r.end, r.start) : place(r, r.start, r.end)
          if (out) return out
        }
      },
      close: () => input.close?.(),
    }
  }
}

/** Checks known relationships, one or a list, against a pattern, and fills in the nodes around them. */
export class KnownRels extends Plan {
  readonly name = 'ProjectEndpoints'
  readonly child: Plan
  readonly o: { rel: number; list: boolean; from: number; to: number; dir: Dir; bound: readonly [boolean, boolean]; types: TypeFilter; min: number; max: number; others: readonly number[] }
  constructor(child: Plan, o: KnownRels['o']) {
    super([child], true)
    this.child = child
    this.o = o
  }
  start(ctx: Exec, arg: Row): RowSource {
    const { rel, list, from, to, dir, bound, types, min, max, others } = this.o
    const input = this.child.open(ctx, arg)
    const ids = types.ids(ctx.tx.graph)
    const ready: Row[] = []
    const walk = (row: Row, rels: readonly RelRecord[], start: NodeRecord): void => {
      let at = start
      for (const r of rels) {
        if (dir !== 'in' && r.start === at) at = r.end
        else if (dir !== 'out' && r.end === at) at = r.start
        else return
      }
      if ((bound[0] && row[from] !== start) || (bound[1] && row[to] !== at) || (from === to && start !== at)) return
      const out = row.slice()
      out[from] = start
      out[to] = at
      ready.push(out)
    }
    return {
      next() {
        for (;;) {
          if (ready.length > 0) return ready.shift()!
          if (ctx.tick()) return YIELD
          const row = input.next()
          if (row === null || row === YIELD) return row
          const v = row[rel]
          if (v === null) continue
          const rels = list ? (v as unknown[]) : [v]
          if (!Array.isArray(rels)) throw typeError(`Type mismatch: expected List<Relationship> but was ${describe(v)}`)
          if (rels.some((r) => asRel(r) === null)) continue
          const known = rels as RelRecord[]
          if (known.length < min || known.length > max || (ids !== null && known.some((r) => !ids.includes(r.type)))) continue
          if (new Set(known).size < known.length || known.some((r) => !unused(row, r, others) || !ctx.tx.exists(r))) continue
          if (known.length === 0) {
            if (bound[0]) walk(row, known, row[from] as NodeRecord)
            else if (bound[1]) walk(row, known, row[to] as NodeRecord)
            continue
          }
          const first = known[0]!
          if (dir !== 'in') walk(row, known, first.start)
          if (dir !== 'out' && (dir === 'in' || first.start !== first.end)) walk(row, known, first.end)
        }
      },
      close: () => input.close?.(),
    }
  }
}

/** Joins on equal values: reads all candidates once into a table, then looks each row up. */
export class HashLookup extends Plan {
  readonly name = 'ValueHashJoin'
  readonly child: Plan
  readonly slot: number
  readonly scan: (ctx: Exec) => Cursor<NodeRecord> | null
  readonly key: string
  readonly probe: Fn
  /** Tables of running statements, for when the step runs once per row of another. */
  readonly #tables = new WeakMap<Exec, { commits: number; changes: number; table: Map<unknown, NodeRecord[]> }>()
  constructor(child: Plan, slot: number, scan: (ctx: Exec) => Cursor<NodeRecord> | null, key: string, probe: Fn) {
    super([child], true)
    this.child = child
    this.slot = slot
    this.scan = scan
    this.key = key
    this.probe = probe
  }
  start(ctx: Exec, arg: Row): RowSource {
    const { slot, scan, key, probe } = this
    const input = this.child.open(ctx, arg)
    const known = this.#tables.get(ctx)
    const usable = known !== undefined && known.commits === ctx.tx.graph.commits && known.changes === ctx.tx.changes
    const table = usable ? known.table : new Map<unknown, NodeRecord[]>()
    const { commits } = ctx.tx.graph, { changes } = ctx.tx
    let cursor = usable ? null : scan(ctx)
    let built = usable
    let row: Row | null = null
    let hits: NodeRecord[] = []
    let i = 0
    return {
      next: () => {
        while (!built) {
          const n = cursor === null ? null : cursor.next()
          if (n === null) {
            built = true
            cursor = null
            this.#tables.set(ctx, { commits, changes, table })
            break
          }
          const v = ctx.tx.prop(n, key)
          if (v !== null) {
            const k = groupKey(v)
            const list = table.get(k)
            if (list) list.push(n)
            else {
              grow(table.size)
              table.set(k, [n])
            }
          }
          if (ctx.tick()) return YIELD
        }
        for (;;) {
          if (row !== null && i < hits.length) {
            const out = row.slice()
            out[slot] = hits[i++]
            return out
          }
          if (ctx.tick()) return YIELD
          row = input.next()
          if (row === null || row === YIELD) return row
          const v = probe(row, ctx)
          hits = v === null ? [] : (table.get(groupKey(v)) ?? [])
          i = 0
        }
      },
      close: () => input.close?.(),
    }
  }
}
