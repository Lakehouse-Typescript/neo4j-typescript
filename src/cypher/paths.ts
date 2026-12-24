import { Neo4jError, typeError } from '../errors.ts'
import { NodeRecord, PathRecord, RelRecord } from '../store/records.ts'
import { RelCursor } from '../store/transaction.ts'
import { YIELD, type Exec, type Fn, type Row, type RowSource } from './exec.ts'
import { describe } from './functions.ts'
import { asNode, Plan, unused, type Dir, type TypeFilter } from './operators.ts'

/** Test on one relationship or node. The row gives access to variables bound so far. */
export type RelTest = (r: RelRecord, row: Row, ctx: Exec) => boolean
export type NodeTest = (n: NodeRecord, row: Row, ctx: Exec) => boolean

export const flip = (d: Dir): Dir => (d === 'out' ? 'in' : d === 'in' ? 'out' : 'both')

/** Relationships walked so far, newest first. */
class Trail {
  readonly rel: RelRecord
  readonly prev: Trail | null
  readonly length: number
  constructor(rel: RelRecord, prev: Trail | null) {
    this.rel = rel
    this.prev = prev
    this.length = prev === null ? 1 : prev.length + 1
  }
}
function onTrail(t: Trail | null, r: RelRecord): boolean {
  for (; t !== null; t = t.prev) if (t.rel === r) return true
  return false
}

/** `-[r:T*1..3]->`: every path of the given lengths, depth first. */
export class VarExpand extends Plan {
  readonly name: string
  readonly child: Plan
  readonly from: number
  readonly rel: number
  readonly to: number
  readonly dir: Dir
  readonly types: TypeFilter
  readonly min: number
  readonly max: number
  readonly into: boolean
  readonly others: readonly number[]
  readonly test: RelTest | null
  /** `true` when walked against the direction the pattern was written in. */
  readonly reversed: boolean
  constructor(child: Plan, o: { from: number; rel: number; to: number; dir: Dir; types: TypeFilter; min: number; max: number; into: boolean; others: readonly number[]; test: RelTest | null; reversed: boolean }) {
    super([child], true)
    this.name = `VarLengthExpand(${o.into ? 'Into' : 'All'})`
    this.child = child
    this.from = o.from
    this.rel = o.rel
    this.to = o.to
    this.dir = o.dir
    this.types = o.types
    this.min = o.min
    this.max = o.max
    this.into = o.into
    this.others = o.others
    this.test = o.test
    this.reversed = o.reversed
  }
  start(ctx: Exec, arg: Row): RowSource {
    const { from, rel, to, dir, min, max, into, others, test, reversed } = this
    const input = this.child.open(ctx, arg)
    const types = this.types.ids(ctx.tx.graph)
    const cursors: RelCursor[] = []
    const path: RelRecord[] = []
    let depth = -1
    let row: Row | null = null
    let target: NodeRecord | null = null
    let emitStart: NodeRecord | null = null
    const emit = (end: NodeRecord): Row => {
      const out = row!.slice()
      out[rel] = reversed ? path.toReversed() : path.slice()
      out[to] = end
      return out
    }
    return {
      next() {
        for (;;) {
          if (ctx.tick()) return YIELD
          if (row === null) {
            const r = input.next()
            if (r === null || r === YIELD) return r
            const start = asNode(r[from])
            if (start === null) continue
            target = into ? asNode(r[to]) : null
            if (into && target === null) continue
            row = r
            path.length = 0
            depth = -1
            if (max > 0 && (types === null || types.length > 0)) {
              depth = 0
              ;(cursors[0] ??= new RelCursor(ctx.tx)).open(start, dir, types)
            }
            emitStart = min === 0 && (!into || start === target) ? start : null
          }
          if (emitStart !== null) {
            const n = emitStart
            emitStart = null
            return emit(n)
          }
          if (depth < 0) {
            row = null
            continue
          }
          const c = cursors[depth]!
          const r = c.next()
          if (r === null) {
            depth--
            path.length = Math.max(depth, 0)
            continue
          }
          path.length = depth
          if (path.includes(r) || (others.length > 0 && !unused(row, r, others)) || (test !== null && !test(r, row, ctx))) continue
          path.push(r)
          const other = c.other(r)
          const length = depth + 1
          if (length < max) {
            depth++
            ;(cursors[depth] ??= new RelCursor(ctx.tx)).open(other, dir, types)
          }
          if (length >= min && (!into || other === target)) return emit(other)
        }
      },
      close: () => input.close?.(),
    }
  }
}

/** The distinct nodes a variable length pattern can reach. Visits each node once instead of walking every path. */
export class ReachExpand extends Plan {
  readonly name = 'VarLengthExpand(Pruning,BFS)'
  readonly child: Plan
  readonly from: number
  readonly to: number
  readonly dir: Dir
  readonly types: TypeFilter
  readonly min: 0 | 1
  readonly max: number
  readonly test: RelTest | null
  constructor(child: Plan, o: { from: number; to: number; dir: Dir; types: TypeFilter; min: 0 | 1; max: number; test: RelTest | null }) {
    super([child], true)
    this.child = child
    this.from = o.from
    this.to = o.to
    this.dir = o.dir
    this.types = o.types
    this.min = o.min
    this.max = o.max
    this.test = o.test
  }
  start(ctx: Exec, arg: Row): RowSource {
    const { from, to, dir, min, max, test } = this
    const input = this.child.open(ctx, arg)
    const types = this.types.ids(ctx.tx.graph)
    const cursor = new RelCursor(ctx.tx)
    let row: Row | null = null
    let start: NodeRecord | null = null
    let startDone = false
    let seen = new Set<NodeRecord>()
    let level: NodeRecord[] = [], next: NodeRecord[] = []
    let i = 0, depth = 0
    let open = false
    return {
      next() {
        for (;;) {
          if (ctx.tick()) return YIELD
          if (row === null) {
            const r = input.next()
            if (r === null || r === YIELD) return r
            start = asNode(r[from])
            if (start === null) continue
            row = r
            seen = new Set([start])
            level = types !== null && types.length === 0 ? [] : [start]
            next = []
            i = depth = 0
            open = false
            startDone = min === 0
            if (min === 0) {
              const out = row.slice()
              out[to] = start
              return out
            }
          }
          if (!open) {
            if (i >= level.length) {
              if (next.length === 0 || ++depth >= max) {
                row = null
                continue
              }
              level = next
              next = []
              i = 0
            }
            cursor.open(level[i++]!, dir, types)
            open = true
          }
          const r = cursor.next()
          if (r === null) {
            open = false
            continue
          }
          if (test !== null && !test(r, row, ctx)) continue
          const n = cursor.other(r)
          if (n === start) {
            // The start counts only if a path leads back without using a relationship twice.
            if (startDone || (dir === 'both' && r.start !== r.end && !cycles(ctx, start, r, dir, types, max, test, row))) continue
            startDone = true
          } else {
            if (seen.has(n)) continue
            seen.add(n)
            next.push(n)
          }
          const out = row.slice()
          out[to] = n
          return out
        }
      },
      close: () => input.close?.(),
    }
  }
}
/** Whether a trail leads from a node back to itself, ending with `last`. */
function cycles(ctx: Exec, start: NodeRecord, last: RelRecord, dir: Dir, types: readonly number[] | null, max: number, test: RelTest | null, row: Row): boolean {
  const goal = last.start === start ? last.end : last.start
  const seen = new Set([start])
  let level = [start]
  const c = new RelCursor(ctx.tx)
  for (let d = 0; d < max - 1 && level.length > 0; d++) {
    const next: NodeRecord[] = []
    for (const n of level) {
      c.open(n, dir, types)
      for (let r = c.next(); r !== null; r = c.next()) {
        if (r === last || (test !== null && !test(r, row, ctx))) continue
        const o = c.other(r)
        if (o === goal) return true
        if (!seen.has(o)) {
          seen.add(o)
          next.push(o)
        }
      }
    }
    level = next
  }
  return false
}

/** Builds a path from its first node and the relationships after it. `null` when a part is missing. */
export function pathOf(start: number, parts: readonly number[]): Fn {
  return (row) => {
    const first = row[start]
    if (!(first instanceof NodeRecord)) return null
    const rels: RelRecord[] = []
    for (const p of parts) {
      const v = row[p]
      if (v instanceof RelRecord) rels.push(v)
      else if (Array.isArray(v)) for (const r of v as RelRecord[]) rels.push(r)
      else return null
    }
    return pathFrom(first, rels)
  }
}
export function pathFrom(first: NodeRecord, rels: readonly RelRecord[]): PathRecord {
  const nodes = [first]
  let at = first
  for (const r of rels) nodes.push((at = r.start === at ? r.end : r.start))
  return new PathRecord(nodes, rels)
}

// ---------------------------------------------------------------- shortestPath()

export interface ShortestSpec {
  from: number
  to: number
  rel: number
  path: number
  dir: Dir
  types: TypeFilter
  min: 0 | 1
  max: number
  all: boolean
  test: RelTest | null
  /** Conditions on the whole path. */
  accept: Fn | null
}

/** Finds shortest paths between two known nodes. Runs in steps, so long searches can be paused. */
class ShortestSearch {
  readonly #spec: ShortestSpec
  readonly #ctx: Exec
  readonly #row: Row
  readonly #start: NodeRecord
  readonly #end: NodeRecord
  readonly #types: readonly number[] | null
  found: RelRecord[][] = []
  #run: Generator<void, void>

  constructor(spec: ShortestSpec, ctx: Exec, row: Row, start: NodeRecord, end: NodeRecord) {
    this.#spec = spec
    this.#ctx = ctx
    this.#row = row
    this.#start = start
    this.#end = end
    this.#types = spec.types.ids(ctx.tx.graph)
    this.#run = this.#search()
  }
  /** `true` when finished. */
  step(): boolean {
    return this.#run.next().done === true
  }
  *#search(): Generator<void, void> {
    const { accept, all, max } = this.#spec
    if (this.#types !== null && this.#types.length === 0) return
    if (max < 1) return
    if (all) yield* this.#levels()
    else yield* this.#meet()
    if (accept === null || this.found.length === 0) return
    const good = this.found.filter((p) => this.#accepts(p))
    this.found.length = 0
    if (good.length === 0) yield* this.#exhaustive()
    else this.found = good
  }
  #accepts(rels: RelRecord[]): boolean {
    const { path, rel, accept } = this.#spec
    const row = this.#row.slice()
    row[rel] = rels
    row[path] = pathFrom(this.#start, rels)
    return accept!(row, this.#ctx) === true
  }
  #usable(r: RelRecord): boolean {
    const { test } = this.#spec
    return test === null || test(r, this.#row, this.#ctx)
  }

  /** One shortest path: grows from both ends, always the smaller side. */
  *#meet(): Generator<void, void> {
    const { dir, max } = this.#spec
    const ctx = this.#ctx
    const c = new RelCursor(ctx.tx)
    const sides = [
      { via: new Map<NodeRecord, RelRecord | null>([[this.#start, null]]), dir },
      { via: new Map<NodeRecord, RelRecord | null>([[this.#end, null]]), dir: flip(dir) },
    ] as const
    let depth = 0
    const levels: NodeRecord[][] = [[this.#start], [this.#end]]
    while (levels[0]!.length > 0 && levels[1]!.length > 0 && depth < max) {
      const s = levels[0]!.length <= levels[1]!.length ? 0 : 1
      const { via, dir: d } = sides[s]!
      const other = sides[1 - s]!.via
      const next: NodeRecord[] = []
      for (const n of levels[s]!) {
        c.open(n, d, this.#types)
        for (let r = c.next(); r !== null; r = c.next()) {
          if (ctx.tick()) yield
          const o = c.other(r)
          if (via.has(o) || !this.#usable(r)) continue
          via.set(o, r)
          if (other.has(o)) {
            this.found.push(this.#join(o, sides[0].via, sides[1].via))
            return
          }
          next.push(o)
        }
      }
      levels[s] = next
      depth++
    }
  }
  #join(middle: NodeRecord, forward: Map<NodeRecord, RelRecord | null>, backward: Map<NodeRecord, RelRecord | null>): RelRecord[] {
    const rels: RelRecord[] = []
    for (let n = middle, r = forward.get(n)!; r; r = forward.get(n)!) {
      rels.push(r)
      n = r.start === n ? r.end : r.start
    }
    rels.reverse()
    for (let n = middle, r = backward.get(n)!; r; r = backward.get(n)!) {
      rels.push(r)
      n = r.start === n ? r.end : r.start
    }
    return rels
  }

  /** All shortest paths: distances from the start, then every way back from the end. */
  *#levels(): Generator<void, void> {
    const { dir, max } = this.#spec
    const ctx = this.#ctx
    const c = new RelCursor(ctx.tx)
    const into = new Map<NodeRecord, RelRecord[]>([[this.#start, []]])
    let level = [this.#start]
    for (let depth = 0; depth < max && level.length > 0 && !into.has(this.#end); depth++) {
      const next = new Map<NodeRecord, RelRecord[]>()
      for (const n of level) {
        c.open(n, dir, this.#types)
        for (let r = c.next(); r !== null; r = c.next()) {
          if (ctx.tick()) yield
          const o = c.other(r)
          if (into.has(o) || !this.#usable(r)) continue
          const list = next.get(o)
          if (list) list.push(r)
          else next.set(o, [r])
        }
      }
      for (const [n, rels] of next) into.set(n, rels)
      level = [...next.keys()]
    }
    if (!into.has(this.#end)) return
    const path: RelRecord[] = []
    const stack: { rels: RelRecord[]; i: number; node: NodeRecord }[] = [{ rels: into.get(this.#end)!, i: 0, node: this.#end }]
    while (stack.length > 0) {
      if (ctx.tick()) yield
      const top = stack.at(-1)!
      if (top.i >= top.rels.length) {
        stack.pop()
        path.pop()
        continue
      }
      const r = top.rels[top.i++]!
      const n = r.start === top.node ? r.end : r.start
      path.push(r)
      if (n === this.#start) {
        this.found.push(path.toReversed())
        path.pop()
      } else stack.push({ rels: into.get(n)!, i: 0, node: n })
    }
  }

  /** The shortest path may fail the conditions while a longer one passes, so try all by length. */
  *#exhaustive(): Generator<void, void> {
    const { dir, max, all } = this.#spec
    const ctx = this.#ctx
    const c = new RelCursor(ctx.tx)
    let level: { node: NodeRecord; trail: Trail | null }[] = [{ node: this.#start, trail: null }]
    for (let depth = 0; depth < max && level.length > 0; depth++) {
      const next: { node: NodeRecord; trail: Trail | null }[] = []
      for (const { node, trail } of level) {
        c.open(node, dir, this.#types)
        for (let r = c.next(); r !== null; r = c.next()) {
          if (ctx.tick()) yield
          if (onTrail(trail, r) || !this.#usable(r)) continue
          const t = new Trail(r, trail)
          const o = c.other(r)
          if (o === this.#end) {
            const rels = relsOf(t)
            if (this.#accepts(rels)) {
              this.found.push(rels)
              if (!all) return
            }
          }
          next.push({ node: o, trail: t })
        }
      }
      if (this.found.length > 0) return
      level = next
    }
  }
}
function relsOf(t: Trail | null): RelRecord[] {
  const out: RelRecord[] = new Array(t === null ? 0 : t.length)
  for (; t !== null; t = t.prev) out[t.length - 1] = t.rel
  return out
}

/** Checks both ends and starts a search. Returns the finished result when no search is needed. */
function beginShortest(spec: ShortestSpec, ctx: Exec, row: Row): ShortestSearch | RelRecord[][] {
  const start = asNode(row[spec.from]), end = asNode(row[spec.to])
  if (start === null || end === null) return []
  if (start === end) {
    if (spec.min === 0) return [[]]
    throw new Neo4jError('Neo.DatabaseError.Statement.ExecutionFailed', 'The shortest path algorithm does not work when the start and end nodes are the same. This can happen if you perform a shortestPath search after a cartesian product that might have the same start and end nodes for some of the rows passed to shortestPath. If you would rather not experience this exception, and can accept the possibility of missing results for those rows, disable this in the Neo4j configuration by setting `dbms.cypher.forbid_shortestpath_common_nodes` to false. If you cannot accept missing results, and really want the shortestPath between two common nodes, then re-write the query using a standard Cypher variable length pattern expression followed by ordering by path length and limiting to one result.', { gqlStatus: '51N23' })
  }
  return new ShortestSearch(spec, ctx, row, start, end)
}

export class ShortestPath extends Plan {
  readonly name = 'ShortestPath'
  readonly child: Plan
  readonly spec: ShortestSpec
  constructor(child: Plan, spec: ShortestSpec) {
    super([child], true)
    this.child = child
    this.spec = spec
  }
  start(ctx: Exec, arg: Row): RowSource {
    const { spec } = this
    const input = this.child.open(ctx, arg)
    let row: Row | null = null
    let search: ShortestSearch | null = null
    let found: RelRecord[][] = []
    let i = 0
    return {
      next() {
        for (;;) {
          if (search !== null) {
            if (!search.step()) return YIELD
            found = search.found
            i = 0
            search = null
          }
          if (row !== null && i < found.length) {
            const rels = found[i++]!
            const out = row.slice()
            out[spec.rel] = rels
            out[spec.path] = pathFrom(row[spec.from] as NodeRecord, rels)
            return out
          }
          if (ctx.tick()) return YIELD
          const r = input.next()
          if (r === null || r === YIELD) return r
          row = r
          found = []
          const s = beginShortest(spec, ctx, r)
          if (Array.isArray(s)) {
            found = s
            i = 0
          } else search = s
        }
      },
      close: () => input.close?.(),
    }
  }
}
/** `shortestPath()` as an expression: a path or `null`, a list for `allShortestPaths()`. */
export function shortestFn(spec: ShortestSpec): Fn {
  return (row, ctx) => {
    if (row[spec.from] === null || row[spec.to] === null) return spec.all ? [] : null
    const s = beginShortest(spec, ctx, row)
    let found: RelRecord[][]
    if (Array.isArray(s)) found = s
    else {
      ctx.atomic++
      try {
        while (!s.step());
      } finally {
        ctx.atomic--
      }
      found = s.found
    }
    const paths = found.map((rels) => pathFrom(row[spec.from] as NodeRecord, rels))
    return spec.all ? paths : (paths[0] ?? null)
  }
}

// ---------------------------------------------------------------- quantified patterns

/** Step of a compiled path pattern. Steps run in order, except for repeats. */
export type PathStep =
  /** Checks the current node and binds it. */
  | { k: 'node'; slot: number; bound: boolean; test: Fn | null; inGroup: boolean }
  /** Moves along a relationship. */
  | { k: 'rel'; slot: number; dir: Dir; types: TypeFilter; test: Fn | null; inGroup: boolean }
  /** Start of a repeated part; `end` is the index of its `close`. */
  | { k: 'open'; min: number; max: number; end: number }
  /** End of a repeated part, with a condition on one repetition. */
  | { k: 'close'; start: number; test: Fn | null }

export interface PathProgram {
  steps: PathStep[]
  from: number
  /** Slot of the last node. */
  to: number
  /** `true` when the last node is known before the search. */
  into: boolean
  others: readonly number[]
  /** All relationships in the order walked, as a list. */
  rels: number
  /** Inner slot of a repeated variable and the slot of its list. */
  groups: readonly { slot: number; list: number }[]
  /** `true` when walked from the end of the written pattern to its start. */
  reversed: boolean
  /** `true` when a path may use a relationship more than once. */
  repeatable: boolean
  selector: { k: 'any' | 'shortest' | 'allShortest' | 'shortestGroups'; count: Fn } | null
  /** Condition on the whole path, checked during the search. */
  accept: Fn | null
}

/** A value bound along the way, newest first. */
class Binding {
  readonly slot: number
  readonly value: unknown
  readonly prev: Binding | null
  constructor(slot: number, value: unknown, prev: Binding | null) {
    this.slot = slot
    this.value = value
    this.prev = prev
  }
}
interface State {
  /** Index of a `rel` step, or the number of steps when the pattern is complete. */
  pc: number
  /** Repetition of the group that `pc` is in, from 0. */
  round: number
  node: NodeRecord
  bindings: Binding | null
  /** Bindings before the current repetition. */
  before: Binding | null
  trail: Trail | null
}

class PathRun {
  readonly program: PathProgram
  readonly ctx: Exec
  readonly row: Row
  readonly target: NodeRecord | null
  readonly #scratch: Row
  readonly #cursor: RelCursor[] = []
  constructor(program: PathProgram, ctx: Exec, row: Row) {
    this.program = program
    this.ctx = ctx
    this.row = row
    this.target = program.into ? (row[program.to] as NodeRecord) : null
    this.#scratch = row.slice()
  }
  /** Row with everything bound along the way, for conditions. */
  #load(b: Binding | null): Row {
    const s = this.#scratch
    const seen: number[] = []
    for (; b !== null; b = b.prev) {
      if (seen.includes(b.slot)) continue
      seen.push(b.slot)
      s[b.slot] = b.value
    }
    return s
  }
  /** Runs all steps up to the next relationship or the end, along every branch. */
  settle(pc: number, round: number, node: NodeRecord, bindings: Binding | null, before: Binding | null, trail: Trail | null, out: State[]): void {
    const { steps } = this.program
    for (;;) {
      if (pc === steps.length) {
        out.push({ pc, round: 0, node, bindings, before, trail })
        return
      }
      const s = steps[pc]!
      if (s.k === 'rel') {
        out.push({ pc, round, node, bindings, before, trail })
        return
      }
      if (s.k === 'node') {
        if (s.bound && this.row[s.slot] !== node) return
        if (s.slot >= 0) bindings = new Binding(s.slot, node, bindings)
        if (s.test !== null && s.test(this.#load(bindings), this.ctx) !== true) return
        pc++
      } else if (s.k === 'open') {
        if (s.min === 0) this.settle(s.end + 1, 0, node, bindings, before, trail, out)
        if (s.max === 0) return
        round = 0
        before = bindings
        pc++
      } else {
        if (s.test !== null && s.test(this.#load(bindings), this.ctx) !== true) return
        const open = steps[s.start] as Extract<PathStep, { k: 'open' }>
        const done = round + 1
        if (done >= open.min) this.settle(pc + 1, 0, node, bindings, before, trail, out)
        if (done >= open.max) return
        // The next repetition starts at the node where this one ended.
        round = done
        before = bindings
        pc = s.start + 1
      }
    }
  }
  cursor(depth: number, s: State): RelCursor {
    const step = this.program.steps[s.pc] as Extract<PathStep, { k: 'rel' }>
    const c = (this.#cursor[depth] ??= new RelCursor(this.ctx.tx))
    c.open(s.node, step.dir, step.types.ids(this.ctx.tx.graph))
    return c
  }
  /** Follows one relationship. `null` when it cannot be used. `reused` is set when it was walked before. */
  reused = false
  follow(s: State, r: RelRecord, to: NodeRecord, out: State[]): void {
    const { steps, others } = this.program
    const step = steps[s.pc] as Extract<PathStep, { k: 'rel' }>
    if (!this.program.repeatable && onTrail(s.trail, r)) {
      this.reused = true
      return
    }
    if (others.length > 0 && !unused(this.row, r, others)) return
    const bindings = step.slot >= 0 ? new Binding(step.slot, r, s.bindings) : s.bindings
    if (step.test !== null && step.test(this.#load(bindings), this.ctx) !== true) return
    this.settle(s.pc + 1, s.round, to, bindings, s.before, new Trail(r, s.trail), out)
  }
  /** Turns a complete state into a row; `null` when a condition on the whole path fails. */
  finish(s: State): Row | null {
    const { program } = this
    if (this.target !== null && s.node !== this.target) return null
    const out = this.row.slice()
    out[program.to] = s.node
    const lists = new Map<number, unknown[]>()
    for (const g of program.groups) {
      const l: unknown[] = []
      lists.set(g.slot, l)
      out[g.list] = l
    }
    const set = new Set<number>()
    for (let b = s.bindings; b !== null; b = b.prev) {
      const l = lists.get(b.slot)
      if (l) l.push(b.value)
      else if (!set.has(b.slot)) {
        set.add(b.slot)
        out[b.slot] = b.value
      }
    }
    const rels = relsOf(s.trail)
    if (program.reversed) rels.reverse()
    else for (const l of lists.values()) l.reverse()
    out[program.rels] = rels
    return program.accept !== null && program.accept(out, this.ctx) !== true ? null : out
  }
}

/** Matches one path pattern with repeated parts or a selector such as `SHORTEST 2`. */
export class PathSearch extends Plan {
  readonly name: string
  readonly child: Plan
  readonly program: PathProgram
  /** A shortest path never needs a relationship twice: one repeated relationship, at least 0 or 1 times. */
  readonly #plain: boolean
  constructor(child: Plan, program: PathProgram) {
    super([child], true)
    this.child = child
    this.program = program
    this.name = program.selector ? 'StatefulShortestPath' : `Repeat(${program.into ? 'Into' : 'Trail'})`
    const opens = program.steps.filter((s) => s.k === 'open')
    this.#plain = program.steps.filter((s) => s.k === 'rel').length === 1 && opens.every((s) => s.min <= 1)
  }
  start(ctx: Exec, arg: Row): RowSource {
    const { program } = this
    const input = this.child.open(ctx, arg)
    let run: Generator<Row, void> | null = null
    return {
      next: () => {
        for (;;) {
          if (run === null) {
            if (ctx.tick()) return YIELD
            const row = input.next()
            if (row === null || row === YIELD) return row
            const from = asNode(row[program.from])
            if (from === null || (program.into && asNode(row[program.to]) === null)) continue
            run = program.selector ? this.#select(ctx, row, from) : this.#walk(ctx, row, from)
          }
          const r = run.next()
          if (!r.done) return r.value
          run = null
        }
      },
      close: () => input.close?.(),
    }
  }

  /** Every match, depth first. */
  *#walk(ctx: Exec, row: Row, from: NodeRecord): Generator<Row, void> {
    const run = new PathRun(this.program, ctx, row)
    const end = this.program.steps.length
    const stack: { states: State[]; i: number; cursor: RelCursor | null }[] = []
    const first: State[] = []
    run.settle(0, 0, from, null, null, null, first)
    stack.push({ states: first, i: 0, cursor: null })
    while (stack.length > 0) {
      if (ctx.tick()) yield YIELD
      const top = stack.at(-1)!
      if (top.cursor === null) {
        if (top.i >= top.states.length) {
          stack.pop()
          continue
        }
        const s = top.states[top.i]!
        if (s.pc === end) {
          top.i++
          const out = run.finish(s)
          if (out) yield out
          continue
        }
        top.cursor = run.cursor(stack.length - 1, s)
      }
      const r = top.cursor.next()
      if (r === null) {
        top.cursor = null
        top.i++
        continue
      }
      const next: State[] = []
      run.follow(top.states[top.i]!, r, top.cursor.other(r), next)
      if (next.length > 0) stack.push({ states: next, i: 0, cursor: null })
    }
  }

  /** The best matches for each last node, breadth first. */
  *#select(ctx: Exec, row: Row, from: NodeRecord): Generator<Row, void> {
    const { k, count } = this.program.selector!
    const n = count(row, ctx) as number
    // Keeping only the first arrivals at each point is fast. If a relationship would have been used twice, a path
    // that was dropped might have worked, so search again and keep everything.
    const quick = new PathRun(this.program, ctx, row)
    const found: Row[] = []
    const dropped = yield* this.#breadth(ctx, quick, from, k, n, true, found)
    if (dropped && quick.reused && !(this.#plain && n === 1)) {
      found.length = 0
      yield* this.#breadth(ctx, new PathRun(this.program, ctx, row), from, k, n, false, found)
    }
    for (const r of found) yield r
  }
  *#breadth(ctx: Exec, run: PathRun, from: NodeRecord, k: string, n: number, prune: boolean, found: Row[]): Generator<Row, boolean> {
    const { steps, accept } = this.program
    const end = steps.length
    const groups = k === 'allShortest' || k === 'shortestGroups'
    /** Arrivals by step, repetition and node: how many, or the lengths seen when whole groups count. */
    const seen = new Map<NodeRecord, Map<number, { count: number; depth: number }>>()
    const results = new Map<NodeRecord, { count: number; depth: number }>()
    let dropped = false
    let level: State[] = []
    run.settle(0, 0, from, null, null, null, level)
    const take = (at: { count: number; depth: number } | undefined, depth: number): { ok: boolean; at: { count: number; depth: number } } => {
      if (!at) return { ok: true, at: { count: 1, depth } }
      if (groups) {
        if (at.depth === depth) return { ok: true, at }
        if (at.count >= n) return { ok: false, at }
        at.count++
        at.depth = depth
        return { ok: true, at }
      }
      if (at.count >= n) return { ok: false, at }
      at.count++
      return { ok: true, at }
    }
    const caps = steps.map((_, i) => {
      const open = steps.findLast((o, j): o is Extract<PathStep, { k: 'open' }> => o.k === 'open' && j < i && o.end > i)
      return open ? (open.max === Infinity ? open.min : Infinity) : 0
    })
    for (let depth = 0; level.length > 0; depth++) {
      const next: State[] = []
      for (const s of level) {
        if (ctx.tick()) yield YIELD
        if (s.pc === end) {
          if (run.target !== null && s.node !== run.target) continue
          const have = results.get(s.node)
          if (have && !(groups && have.depth === depth) && have.count >= n) continue
          const out = run.finish(s)
          if (out) {
            results.set(s.node, take(have, depth).at)
            found.push(out)
          }
          continue
        }
        if (prune && accept === null) {
          // Beyond the minimum, the number of repetitions no longer matters when there is no maximum.
          const key = s.pc + steps.length * Math.min(s.round, caps[s.pc]!)
          let m = seen.get(s.node)
          if (!m) seen.set(s.node, (m = new Map()))
          const t = take(m.get(key), depth)
          if (!t.ok) {
            dropped = true
            continue
          }
          m.set(key, t.at)
        }
        const c = run.cursor(0, s)
        for (let r = c.next(); r !== null; r = c.next()) {
          if (ctx.tick()) yield YIELD
          run.follow(s, r, c.other(r), next)
        }
      }
      if (run.target !== null) {
        // With one known end the search stops as soon as enough is found. All paths of one length are in one level.
        const have = results.get(run.target)
        if (have && have.count >= n) break
      }
      level = next
    }
    return dropped
  }
}

export function asRelList(v: unknown): RelRecord[] | null {
  if (v === null) return null
  if (Array.isArray(v) && v.every((r) => r instanceof RelRecord)) return v
  throw typeError(`Type mismatch: expected List<Relationship> but was ${describe(v)}`)
}
