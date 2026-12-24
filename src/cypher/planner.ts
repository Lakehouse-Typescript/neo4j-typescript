import { Neo4jError, syntaxError, typeError } from '../errors.ts'
import type { Graph } from '../store/graph.ts'
import { type LabelSet, NodeRecord, RelRecord, Shape } from '../store/records.ts'
import { RelCursor } from '../store/transaction.ts'
import { formatValue } from '../values/format.ts'
import { isInt } from '../values/int.ts'
import { aggregatorFactory } from './aggregates.ts'
import type { Branch, Clause, Expr, LabelExpr, NodePattern, PathPattern, PatternElement, Projection, Query, RelPattern, RemoveItem, ReturnItem, Search, SetItem, SingleQuery } from './ast.ts'
import { InTransactions, LoadCsv, maskOf, type Procedure, ProcedureCall } from './calls.ts'
import { type Exec, type Fn, type Row, YIELD } from './exec.ts'
import { type Compiled, ExprCompiler, mismatch, type SubqueryCompiler } from './expr.ts'
import { AGGREGATES, ANY, describe, FUNCTIONS, NUM, T } from './functions.ts'
import { failAt } from './lexer.ts'
import { MatchPlanner, simpleTypes } from './match.ts'
import {
  Aggregate, Apply, Argument, asEntity, type Change, Conditional, createNodeChange, createRelChange, deleteChange, Distinct, Eager, Filter, Foreach, ForEachRow, Limit, Merge, newProperties, NO_PROPERTIES, Optional, type Plan, Project,
  propertyEntries, rowCount, Skip, Sort, type SortKey, storable, TableRows, TypeFilter, Union, Unwind, UnwindRange, WithTable, Write,
} from './operators.ts'
import { flip, pathOf } from './paths.ts'
import { CompileContext, nameTaken, Scope, type Variable } from './scope.ts'
import { badFilter, IndexSearch } from './search.ts'
import { inspect, type Warnings } from './warnings.ts'
import { conjuncts, exprKey, findPart, hasAggregate, isAggregate, mapParts, namesIn } from './walk.ts'

export interface QueryPlan {
  plan: Plan
  columns: readonly string[]
  /** Slot of each column. */
  output: readonly number[]
  slots: number
  params: ReadonlySet<string>
  kind: 'r' | 'rw' | 'w'
  warnings: Warnings
  /** Commits on its own, so it cannot run in an explicit transaction. */
  ownTransactions: boolean
  /** Needs something that only the main thread has: procedures, files, or an index that is not copied. */
  local: boolean
  /** Took long the last time, so it is worth handing to a reader thread. */
  heavy: boolean
  /** Filled the memory of a reader thread. Until this time it may not run on the main thread, which it would take down. */
  refusedUntil: number
  /** Planned for this state of the graph. */
  schemaVersion: number
  estimatedFor: number
}

type PropItem = Extract<SetItem, { k: 'prop' | 'dynProp' }>
/** Neighbouring properties of one thing are set in one go, so `SET n.x = n.y, n.y = n.x` swaps them. */
function together(items: readonly SetItem[]): SetItem[][] {
  const runs: SetItem[][] = []
  let last: string | null = null
  for (const i of items) {
    const key = i.k === 'prop' || i.k === 'dynProp' ? exprKey(i.target) : null
    if (key !== null && key === last) runs.at(-1)!.push(i)
    else runs.push([i])
    last = key
  }
  return runs
}

export function planQuery(graph: Graph, text: string, query: Query, procedures: ReadonlyMap<string, Procedure>, database: string): QueryPlan {
  const cc = new CompileContext(graph, text)
  const planner = new Planner(cc, procedures, database)
  const { plan, columns } = planner.query(query, new Scope(), { mode: 'top', imports: null, pos: 0, union: false, taken: NO_NAMES })
  streamWrites(plan, false)
  return {
    plan,
    columns: columns?.map((c) => c.name) ?? [],
    output: columns?.map((c) => c.slot) ?? [],
    slots: cc.slots,
    params: cc.params,
    kind: plan.writes ? (columns && columns.length > 0 ? 'rw' : 'w') : 'r',
    warnings: inspect(query, cc, plan.writes),
    ownTransactions: planner.ownTransactions,
    local: planner.local,
    heavy: false,
    refusedUntil: 0,
    schemaVersion: graph.schemaVersion,
    estimatedFor: cc.estimated ? graph.nodes.size + graph.rels.size : -1,
  }
}

/** Lets writes pass rows on one by one where nothing could notice the difference. */
function streamWrites(plan: Plan, readsAbove: boolean): void {
  let below = readsAbove || plan.touches
  if (plan instanceof Write) {
    const child = plan.child
    streamWrites(child, readsAbove || plan.touches)
    plan.streams = !readsAbove && (child.graphFree || (child instanceof Write && child.streams))
    return
  }
  // These read everything below before they pass on their first row.
  if (plan instanceof Aggregate || plan instanceof Sort || plan instanceof Merge || plan instanceof Foreach) below = false
  if (plan.children.length > 1) below ||= plan.children.some((c) => !c.graphFree)
  for (const c of plan.children) streamWrites(c, below)
}

interface Column {
  name: string
  slot: number
  type: number
}
interface Flow {
  plan: Plan
  scope: Scope
  /** Variables from outside a subquery, which stay visible throughout. */
  fixed: ReadonlyMap<string, Variable>
}
type Mode = 'top' | 'call' | 'exists' | 'count' | 'collect'
/** Where a query stands. */
interface Place {
  mode: Mode
  /** Variables given to `CALL (a, b) { ... }`. */
  imports: readonly string[] | '*' | null
  /** Start of the expression that the query is in. */
  pos: number
  union: boolean
  /** Names of the enclosing query that a CALL may not return. */
  taken: ReadonlyMap<string, unknown>
  /** Set for a query that continues another: what stays visible throughout, unlike the other variables. */
  fixed?: ReadonlyMap<string, Variable>
  /** Slot of the table to start from, instead of one row. */
  table?: number
}
const NO_NAMES: ReadonlyMap<string, unknown> = new Map()
function sameColumns(a: readonly Column[] | null, b: readonly Column[] | null): boolean {
  return (a?.length ?? 0) === (b?.length ?? 0) && (a ?? []).every((c) => b!.some((x) => x.name === c.name))
}

/** Expressions that look for patterns in the graph. */
const SEARCHES = new Set(['pattern', 'patComp', 'shortest', 'subquery'])
/** Functions that read an entity. */
const READERS = new Set(['labels', 'properties', 'keys', 'exists', 'property_exists'])
const UPDATES = new Set(['create', 'merge', 'set', 'remove', 'delete', 'foreach'])
const CLAUSE_NAMES: Record<string, string> = { match: 'MATCH', unwind: 'UNWIND', with: 'WITH', return: 'RETURN', finish: 'FINISH', call: 'CALL', subquery: 'CALL', loadCsv: 'LOAD CSV', use: 'USE' }

class Planner implements SubqueryCompiler {
  readonly cc: CompileContext
  readonly ex: ExprCompiler
  readonly matcher: MatchPlanner
  readonly procedures: ReadonlyMap<string, Procedure>
  readonly database: string
  ownTransactions = false
  local = false
  /** Set for SHOW commands, whose columns keep the order in which they are listed. */
  #showing = false
  /** How often the part being planned is expected to run: once for each row around it. */
  #runs = 1
  #repeated<T>(runs: number, work: () => T): T {
    const before = this.#runs
    this.#runs = Math.max(before * runs, 1)
    try {
      return work()
    } finally {
      this.#runs = before
    }
  }

  constructor(cc: CompileContext, procedures: ReadonlyMap<string, Procedure>, database: string) {
    this.cc = cc
    this.procedures = procedures
    this.database = database
    this.ex = new ExprCompiler(cc)
    this.ex.subs = this
    this.matcher = new MatchPlanner(this.ex)
  }

  // ---------------------------------------------------------------- queries
  /** Plans a query whose first step takes the row from outside. */
  query(q: Query, outer: Scope, at: Place): { plan: Plan; columns: Column[] | null } {
    const parts = q.parts.map((p) => this.single(p, outer, q.parts.length > 1 ? { ...at, union: true } : at))
    if (parts.length === 1) return parts[0]!
    const wrong = parts.findIndex((p) => !sameColumns(p.columns, parts[0]!.columns))
    if (wrong >= 0) throw failAt(q.parts[wrong]!.unionPos ?? q.parts[wrong]!.pos, 'All sub queries in an UNION must have the same return column names', 'DifferentColumnsInUnion')
    const { columns, from } = this.merged(parts)
    const slots = columns.map((c) => c.slot)
    let plan: Plan = new Union(parts.map((p, i) => ({ plan: p.plan, from: from[i]! })), slots)
    if (!q.all) plan = new Distinct(plan, slots).explain(columns.map((c) => c.name).join(', '))
    return { plan, columns: parts[0]!.columns === null ? null : columns }
  }
  /** Columns that take the values of several queries, and the slots in which each of them has these. */
  merged(parts: readonly { columns: Column[] | null }[]): { columns: Column[]; from: number[][] } {
    const find = (p: { columns: Column[] | null }, name: string): Column => p.columns!.find((x) => x.name === name)!
    const columns = (parts[0]!.columns ?? []).map(({ name }) => ({ name, slot: this.cc.slot(), type: parts.reduce((t, p) => t | find(p, name).type, 0) }))
    return { columns, from: parts.map((p) => columns.map((c) => find(p, c.name).slot)) }
  }
  conditional(branches: readonly Branch[], outer: Scope, at: Place): { plan: Plan; columns: Column[] | null } {
    const { scope } = this.entry(outer, at, branches[0]!.pos)
    const parts = branches.map((b) => {
      const when = b.when ? this.ex.predicate(b.when, scope) : null
      const end = b.query.clauses.at(-1)
      const bare = end?.k === 'return' ? end.proj.items.find((i) => !i.aliased && i.expr.k !== 'var') : undefined
      if (bare) throw failAt(bare.pos, 'Expression in WHEN ... THEN ... must be aliased (use AS)', 'NoExpressionAlias')
      return { when, ...this.single(b.query, outer, { ...at, mode: at.mode === 'top' ? 'call' : at.mode, taken: at.mode === 'top' ? NO_NAMES : at.taken }) }
    })
    for (const [i, p] of parts.entries()) {
      const { query, pos } = branches[i]!
      if ((p.columns === null) !== (parts[0]!.columns === null)) throw failAt(query.pos, 'All conditional queries need to either return rows or update the graph.', 'InvalidClauseComposition')
      if (!sameColumns(p.columns, parts[0]!.columns)) throw failAt(pos, 'All conditional queries must have the same return column names. Use `AS` to ensure columns have the same name.', 'DifferentColumnsInUnion')
    }
    const { columns, from } = this.merged(parts)
    const plan = new Conditional(parts.map((p, i) => ({ when: p.when, plan: p.plan, from: from[i]! })), columns.map((c) => c.slot), branches.some((b) => b.when !== null && this.reads(b.when, null)))
    plan.explain(`${branches.length} branches`, Math.max(...parts.map((p) => p.plan.rows)))
    return { plan, columns: parts[0]!.columns === null ? null : columns }
  }
  /** What a query can see where it begins. */
  entry(outer: Scope, at: Place, pos: number): { scope: Scope; fixed: ReadonlyMap<string, Variable> } {
    if (at.fixed) return { scope: outer.copy(), fixed: at.fixed }
    if (at.mode === 'exists' || at.mode === 'count' || at.mode === 'collect' || at.imports === '*') return { scope: outer.copy(), fixed: outer.copy().vars }
    const scope = new Scope()
    for (const n of at.imports ?? []) scope.vars.set(n, outer.lookup(n, pos))
    return { scope, fixed: scope.copy().vars }
  }

  single(q: SingleQuery, outer: Scope, at: Place): { plan: Plan; columns: Column[] | null } {
    const { mode } = at
    if (q.branches) {
      const { table, ...place } = at
      const r = this.conditional(q.branches, outer, place)
      if (table !== undefined) r.plan = r.columns === null ? new ForEachRow(new TableRows(table), r.plan) : new Apply(new TableRows(table), r.plan)
      return r.columns === null && mode === 'top' ? { plan: new Discard(r.plan), columns: null } : r
    }
    let clauses = q.clauses
    let { scope, fixed } = this.entry(outer, at, q.pos)
    if (mode === 'call' && at.imports === null && !at.fixed) {
      const w = clauses[0]!
      if (w.k === 'with') {
        const { proj } = w
        const plain = !proj.distinct && proj.orderBy.length === 0 && !proj.skip && !proj.limit && !proj.groupBy && !w.where && !w.extend
        if (proj.star) {
          scope = outer.copy()
          clauses = plain && proj.items.length === 0 ? clauses.slice(1) : clauses
        } else {
          const outside = proj.items.filter((i) => [...namesIn(i.expr)].some((n) => outer.get(n)))
          if (outside.length > 0) {
            if (!plain || proj.items.some((i) => i.expr.k !== 'var' || i.expr.name !== i.name)) {
              throw failAt(w.pos, 'Importing WITH should consist only of simple references to outside variables. Aliasing or expressions are not supported.')
            }
            for (const i of proj.items) scope.vars.set(i.name, outer.lookup(i.name, i.pos))
            clauses = clauses.slice(1)
          }
        }
        if (clauses.length === 0) throw failAt(w.pos, 'Query cannot conclude with WITH (must be a RETURN clause, a FINISH clause, an update clause, a unit subquery call, or a procedure call with no YIELD).')
      }
    }
    // SHOW ... YIELD * ORDER BY ... LIMIT ... needs no RETURN.
    const end = clauses.at(-1), source = clauses.at(-2)
    if (end?.k === 'with' && source?.k === 'call' && source.proc.includes(':') && source.yields !== null) clauses = [...clauses.slice(0, -1), { k: 'return', proj: end.proj, pos: end.pos }]
    let flow: Flow = { plan: at.table === undefined ? new Argument() : new TableRows(at.table), scope, fixed }
    let columns: Column[] | null = null
    /** Refuses a clause that leaves rows which nothing uses. */
    const conclude = (last: Clause | undefined): void => {
      const open = last && (last.k === 'match' || last.k === 'unwind' || last.k === 'with' || last.k === 'loadCsv' || (last.k === 'call' && last.yields !== null && columns === null) || (last.k === 'subquery' && flow.scope.vars.size > 0 && this.returnsRows(last.query)))
      if (open) throw failAt(last.pos, `Query cannot conclude with ${CLAUSE_NAMES[last.k]} (must be a RETURN clause, a FINISH clause, an update clause, a unit subquery call, or a procedure call with no YIELD).`, 'InvalidClauseComposition')
    }
    for (let i = 0; i < clauses.length; i++) {
      const c = clauses[i]!
      if ((c.k === 'return' || c.k === 'finish') && i < clauses.length - 1 && clauses[i + 1]!.k !== 'once') throw failAt(c.pos, `${CLAUSE_NAMES[c.k]} can only be used at the end of the query.`, 'InvalidClauseComposition')
      if (UPDATES.has(c.k) && mode !== 'top' && mode !== 'call') {
        const what = { exists: 'An Exists', count: 'A Count', collect: 'A Collect' }[mode]
        throw failAt(at.pos, `${what} Expression cannot contain any updates`, 'InvalidClauseComposition')
      }
      if (c.k === 'use') {
        if (c.graph.toLowerCase() !== this.database.toLowerCase()) throw new Neo4jError('Neo.ClientError.Database.DatabaseNotFound', `Graph not found: ${c.graph}`, { gqlStatus: '22N51', compileTime: true, position: { offset: c.pos, line: 0, column: 0 } })
        continue
      }
      if (c.k === 'return') {
        const r = this.project(flow, c.proj, null, 'return', c.pos, false, mode === 'call')
        flow = r.flow
        columns = r.columns
        if (mode === 'call') {
          for (const col of columns) if (at.taken.has(col.name)) throw failAt(c.proj.items.find((x) => x.name === col.name)?.pos ?? c.pos, `Variable \`${col.name}\` already declared in outer scope`, 'VariableAlreadyBound')
        }
        if (mode === 'collect' && columns.length !== 1) throw failAt(c.pos, 'A Collect Expression must end with a single return column.', 'InvalidClauseComposition')
        continue
      }
      if (c.k === 'call') {
        const standalone = mode === 'top' && clauses.length === 1 && !at.union
        const r = this.callProcedure(flow, c, standalone, i === clauses.length - 1)
        flow = r.flow
        if (r.columns) columns = r.columns
        continue
      }
      if (c.k === 'next') {
        const last = i === clauses.length - 1
        // Each part of a UNION reads all rows, a condition decides for each row.
        const table = c.query.parts.length > 1 ? this.cc.slot() : undefined
        const r = this.query(c.query, flow.scope, {
          mode: mode === 'top' ? 'call' : mode === 'collect' && !last ? 'count' : mode, imports: '*', pos: at.pos, union: false, taken: mode === 'top' ? NO_NAMES : at.taken, fixed: flow.fixed,
          ...(table === undefined ? {} : { table }),
        })
        const next = new Scope(flow.fixed)
        for (const col of r.columns ?? []) next.vars.set(col.name, col)
        const { plan } = flow
        flow = {
          plan: table !== undefined ? new WithTable(plan, r.plan, table).explain('', r.plan.rows) : r.columns === null ? new ForEachRow(plan, r.plan).explain('', plan.rows) : plan instanceof Argument ? r.plan : new Apply(plan, r.plan).explain('', plan.rows * r.plan.rows),
          scope: next, fixed: flow.fixed,
        }
        if (last) columns = r.columns
        else if (r.columns === null) flow.plan = new Aggregate(flow.plan, [], [])
        continue
      }
      if (c.k === 'once') {
        conclude(clauses[i - 1])
        flow = { plan: new Aggregate(flow.plan, [], []), scope: new Scope(flow.fixed), fixed: flow.fixed }
        continue
      }
      flow = this.clause(flow, c, this.setOnly(clauses[i + 1], mode, i === clauses.length - 1))
    }
    if (mode === 'top' || mode === 'call') conclude(clauses.at(-1))
    if (mode === 'collect' && columns === null) throw failAt(q.pos, 'A Collect Expression must end with a single return column.', 'InvalidClauseComposition')
    let { plan } = flow
    // A query without RETURN runs for its effects only.
    if (columns === null && mode === 'top') plan = new Discard(plan)
    return { plan, columns }
  }
  returnsRows(q: Query): boolean {
    const part = q.parts[0]!, end = (part.branches?.[0]?.query ?? part).clauses.at(-1)
    return end?.k === 'return' || (end?.k === 'next' && this.returnsRows(end.query))
  }
  /** Whether the clause after a MATCH only cares which rows there are, not how many of each. */
  setOnly(next: Clause | undefined, mode: Mode, last: boolean): boolean {
    if (last) return mode === 'exists'
    if (!next || (next.k !== 'with' && next.k !== 'return') || next.proj.star) return false
    const { items, distinct } = next.proj
    const aggregates: Expr[] = []
    for (const i of items) findPart(i.expr, (e) => isAggregate(e) && (aggregates.push(e), false))
    if (aggregates.length === 0) return distinct
    return aggregates.every((a) => a.k === 'fn' && (a.distinct || ['min', 'max'].includes(a.name.toLowerCase())))
  }

  clause(flow: Flow, c: Clause, setOnly = false): Flow {
    const { plan, scope, fixed } = flow
    switch (c.k) {
      case 'match': {
        if (c.search) return this.search(flow, c, c.search, setOnly)
        if (!c.optional) return { ...this.matcher.plan(plan, scope, c.patterns, c.where, { hints: c.hints, repeatable: c.repeatable, setOnly, fixed, runs: this.#runs }), fixed }
        const inner = this.matcher.plan(new Argument(), scope, c.patterns, c.where, { hints: c.hints, repeatable: c.repeatable, setOnly, fixed, runs: plan.rows * this.#runs })
        for (const [name, v] of inner.scope.vars) if (!scope.get(name)) inner.scope.vars.set(name, { ...v, type: v.type | T.NULL })
        return { plan: new Optional(plan, inner.plan, []).explain('', Math.max(plan.rows * inner.plan.rows, plan.rows)), scope: inner.scope, fixed }
      }
      case 'unwind': {
        if (scope.get(c.name)) throw nameTaken(c.name, c.at, fixed)
        const next = scope.copy()
        const reads = this.reads(c.expr, plan)
        if (c.expr.k === 'fn' && c.expr.name.toLowerCase() === 'range' && (c.expr.args.length === 2 || c.expr.args.length === 3)) {
          this.ex.compile(c.expr, scope)
          const args = c.expr.args.map((a) => this.ex.compile(a, scope).f)
          const { slot } = this.cc.declare(next, c.name, T.INT)
          return { plan: new UnwindRange(plan, args, slot, reads).explain(`range AS ${c.name}`, plan.rows * 100), scope: next, fixed }
        }
        const list = this.ex.compile(c.expr, scope)
        // What a list written out holds is known.
        const type = c.expr.k === 'list' && c.expr.items.length > 0 ? c.expr.items.reduce((t, i) => t | this.ex.compile(i, scope).t, 0) : ANY
        const { slot } = this.cc.declare(next, c.name, type)
        return { plan: new Unwind(plan, list.f, slot, reads).explain(c.name, plan.rows * (c.expr.k === 'list' ? c.expr.items.length : 10)), scope: next, fixed }
      }
      case 'with': {
        const same = c.next ? c.proj.items.find((i) => fixed.has(i.name)) : undefined
        if (same) throw nameTaken(same.name, same.named ?? same.pos, fixed)
        const next = this.project(flow, c.proj, c.where, 'with', c.pos, c.extend ?? false, false).flow
        const bare = c.proj.items.find((i) => !i.aliased && i.expr.k !== 'var')
        if (bare) throw failAt(bare.pos, `Expression in ${c.next ? 'RETURN followed by NEXT' : 'WITH'} must be aliased (use AS)`, 'NoExpressionAlias')
        return next
      }
      case 'create': {
        const { changes, next, paths, reads, early } = this.create(c.patterns, scope, 'CREATE', plan)
        const from = early.length > 0 ? new Eager(new Project(plan, early, true).explain('', plan.rows)).explain('', plan.rows) : plan
        let p: Plan = new Write('Create', from, changes, reads).explain('', plan.rows)
        if (paths.length > 0) p = new Project(p, paths, true)
        return { plan: p, scope: next, fixed }
      }
      case 'merge': return this.merge(flow, c)
      case 'set': {
        let p = plan
        for (const items of this.independent(c.items, scope)) p = new Write('SetProperties', p, this.sets(items, scope), items.some((i) => i.k === 'labels' || this.reads(i.value, null))).explain('', plan.rows)
        return { plan: p, scope, fixed }
      }
      case 'remove': return { plan: new Write('RemoveProperties', plan, this.removes(c.items, scope)).explain('', plan.rows), scope, fixed }
      case 'delete': {
        const changes = c.exprs.map((e) => {
          if (e.k === 'labels') throw failAt(e.pos, "DELETE doesn't support removing labels from a node. Try REMOVE.", 'InvalidDelete')
          const x = this.ex.compile(e, scope)
          // Properties hold plain values, which cannot be deleted. A map or list may still hold a node.
          const plain = e.k === 'prop' && e.expr.k === 'var' && (scope.get(e.expr.name)!.type & ~(T.NODE | T.REL | T.NULL)) === 0
          if (plain || ((x.t & (T.NODE | T.REL | T.PATH)) === 0 && x.t !== T.NULL)) throw mismatch(T.NODE | T.PATH | T.REL, plain ? T.INT | T.STR | T.LIST : x.t, e.pos)
          return deleteChange(x.f, c.detach)
        })
        return { plan: new Write(c.detach ? 'DetachDelete' : 'Delete', plan, changes).explain('', plan.rows), scope, fixed }
      }
      case 'foreach': {
        const list = this.ex.typed(c.list, scope, T.LIST)
        const inner = scope.copy()
        const { slot } = this.cc.declare(inner, c.name)
        let f: Flow = { plan: new Argument(), scope: inner, fixed }
        for (const x of c.clauses) {
          if (!UPDATES.has(x.k) && x.k !== 'call') throw failAt(x.pos, `Invalid use of ${CLAUSE_NAMES[x.k] ?? x.k} inside FOREACH`, 'InvalidClauseComposition')
          f = x.k === 'call' ? this.callProcedure(f, x, false, false).flow : this.clause(f, x)
        }
        return { plan: new Foreach(plan, list, slot, f.plan).explain(c.name, plan.rows), scope, fixed }
      }
      case 'subquery': return this.callSubquery(flow, c)
      case 'loadCsv': {
        if (scope.get(c.name)) throw nameTaken(c.name, c.at, fixed)
        this.local = true
        const url = this.ex.typed(c.url, scope, T.STR)
        const next = scope.copy()
        const { slot } = this.cc.declare(next, c.name, c.headers ? T.MAP : T.LIST)
        return { plan: new LoadCsv(plan, url, slot, c.headers, c.separator).explain(c.name, plan.rows * 1000), scope: next, fixed }
      }
      case 'return': case 'finish': case 'call': case 'use': case 'next': case 'once': return flow
    }
  }

  /** `MATCH (d:Doc) SEARCH d IN (VECTOR INDEX ...)`: the index finds the candidates, then the pattern is checked. */
  search(flow: Flow, c: Extract<Clause, { k: 'match' }>, s: Search, setOnly: boolean): Flow {
    const { plan, fixed } = flow
    const outer = flow.scope, before = outer.get(s.name)
    if (s.score !== null && (outer.get(s.score) || s.score === s.name)) throw nameTaken(s.score, s.scorePos, fixed)
    const entity = c.patterns[0]!.elements.length === 1 ? 'NODE' : 'RELATIONSHIP'
    const slot = this.cc.slot(), type = entity === 'NODE' ? T.NODE : T.REL
    const found = { name: s.name, slot, type }
    const own = outer.copy()
    own.vars.set(s.name, found)
    const query = this.ex.compile(s.query, outer)
    const want = s.kind === 'VECTOR' ? T.VECTOR | T.LIST : T.STR
    if ((query.t & want) === 0 && query.t !== T.NULL) throw mismatch(want, query.t, s.query.pos)
    const filtered: string[] = []
    for (const x of conjuncts(s.where)) filtered.push(this.filterKey(x, s.name))
    this.local = true
    const p = new IndexSearch(c.optional ? new Argument() : plan, {
      kind: s.kind, entity, name: s.name, index: s.index, query: query.f, analyzer: s.analyzer ? this.ex.typed(s.analyzer, outer, T.STR) : null, where: s.where ? this.ex.predicate(s.where, own) : null,
      filtered, skip: s.skip ? this.constant(s.skip, 'SKIP') : null, limit: this.constant(s.limit, 'LIMIT'),
    }, slot, s.score === null ? null : this.cc.declare(own, s.score, T.FLOAT).slot).explain(`${s.kind} INDEX ${s.index}`, (c.optional ? 1 : plan.rows) * 10)
    let inner: Plan = p
    if (before) {
      own.vars.set(s.name, before)
      inner = new Filter(p, (row) => row[before.slot] === row[slot]).explain(`${s.name} = ${s.name}`, plan.rows)
    }
    const r = this.matcher.plan(inner, own, c.patterns, c.where, { hints: c.hints, repeatable: c.repeatable, setOnly, fixed, runs: this.#runs })
    if (!c.optional) return { ...r, fixed }
    for (const [name, v] of r.scope.vars) if (!outer.get(name)) r.scope.vars.set(name, { ...v, type: v.type | T.NULL })
    return { plan: new Optional(plan, r.plan, []).explain('', Math.max(plan.rows * r.plan.rows, plan.rows)), scope: r.scope, fixed }
  }
  /** The property that one condition of a filter is about. */
  filterKey(e: Expr, name: string): string {
    const key = (x: Expr): string | null => (x.k === 'prop' && x.expr.k === 'var' && x.expr.name === name ? x.key : null)
    const sides = e.k === 'bin' && ['=', '<', '<=', '>', '>='].includes(e.op) ? [e.l, e.r] : e.k === 'bin' && e.op === 'in' ? [e.l] : e.k === 'isNull' ? [e.expr] : []
    const keys = sides.map(key).filter((k) => k !== null)
    if (keys.length !== 1) {
      let from = e.pos
      findPart(e, (x) => ((from = Math.min(from, x.pos)), false))
      throw badFilter(this.cc.text.slice(from).split(/\s+(?:LIMIT|AND)\b/i)[0]!, from)
    }
    return keys[0]!
  }

  /** Whether computing the expression may look at the graph. */
  reads(e: Expr, below: Plan | null): boolean {
    return findPart(e, (x) => {
      switch (x.k) {
        case 'pattern': case 'patComp': case 'shortest': case 'subquery': case 'labels': return true
        // Without a graph below there are no nodes whose properties could be read.
        case 'prop': case 'index': case 'mapProj': return below === null || !below.graphFree
        case 'fn': return (below === null || !below.graphFree) && READERS.has(x.name.toLowerCase())
      }
      return false
    }) !== null
  }

  // ---------------------------------------------------------------- CALL
  callSubquery(flow: Flow, c: Extract<Clause, { k: 'subquery' }>): Flow {
    const { plan, scope, fixed } = flow
    const { plan: inner, columns } = this.#repeated(plan.rows, () => this.query(c.query, scope, { mode: 'call', imports: c.imports, pos: 0, union: false, taken: scope.vars }))
    const next = scope.copy()
    for (const col of columns ?? []) next.vars.set(col.name, { name: col.name, slot: col.slot, type: c.optional || c.transactions ? col.type | T.NULL : col.type })
    if (c.transactions) {
      this.ownTransactions = true
      const t = c.transactions
      const size = t.size ? this.constant(t.size, 'OF ... ROWS') : () => 1000
      let report: number | null = null
      if (t.report !== null) {
        if (t.onError === 'fail') throw failAt(c.pos, 'REPORT STATUS can only be used when specifying ON ERROR CONTINUE or ON ERROR BREAK')
        if (next.get(t.report)) throw failAt(c.pos, `Variable \`${t.report}\` already declared`, 'VariableAlreadyBound')
        report = this.cc.declare(next, t.report, T.MAP).slot
      }
      if (plan.writes) throw failAt(c.pos, 'CALL { ... } IN TRANSACTIONS after a write clause is not supported')
      const p = new InTransactions(plan, inner, { size, onError: t.onError, report, returns: columns !== null, slots: columns?.map((x) => x.slot) ?? [] })
      return { plan: p.explain('', plan.rows * inner.rows), scope: next, fixed }
    }
    if (columns === null) return { plan: new ForEachRow(plan, inner).explain('', plan.rows), scope, fixed }
    if (c.optional) return { plan: new Optional(plan, inner, []).explain('', Math.max(plan.rows * inner.rows, plan.rows)), scope: next, fixed }
    // The first clause of a query needs no outer row.
    const p = plan instanceof Argument ? inner : new Apply(plan, inner).explain('', plan.rows * inner.rows)
    return { plan: p, scope: next, fixed }
  }

  callProcedure(flow: Flow, c: Extract<Clause, { k: 'call' }>, standalone: boolean, last: boolean): { flow: Flow; columns: Column[] | null } {
    const { scope, fixed } = flow
    let { plan } = flow
    const p = this.procedures.get(c.proc) ?? this.procedures.get(c.proc.toLowerCase())
    if (!p) {
      throw new Neo4jError('Neo.ClientError.Procedure.ProcedureNotFound', `There is no procedure with the name \`${c.proc}\` registered for this database instance. Please ensure you've spelled the procedure name correctly and that the procedure is properly deployed.`, {
        gqlStatus: '42001', compileTime: true, detail: 'ProcedureNotFound',
        gqlCause: { gqlStatus: '42N08', description: `error: syntax error or access rule violation - no such procedure. The procedure ${c.proc}() was not found. Verify that the spelling is correct.` },
      })
    }
    const show = c.proc.includes(':')
    this.#showing = show
    if (show && !standalone && c.yields === null) {
      const [verb, what] = c.proc.toUpperCase().split(':') as [string, string]
      throw failAt(c.pos, `When combining \`${verb} ${what === 'INDEX' ? 'INDEXES' : `${what}S`}\` with other show and/or terminate commands, \`YIELD\` is mandatory.`)
    }
    let args: Fn[]
    if (c.args === null) {
      if (!standalone && p.args.length > 0) throw failAt(c.pos, `Procedure call inside a query does not support passing arguments implicitly. Please pass arguments explicitly in parentheses after procedure name for ${p.name}`, 'InvalidArgumentPassingMode')
      if (!standalone && !show) throw failAt(c.pos, `Procedure call is missing parentheses: ${p.name}`)
      args = p.args.filter((a) => !('default' in a)).map((a) => this.ex.compile({ k: 'param', name: a.name, pos: c.pos }, scope).f)
    } else {
      const need = p.args.filter((a) => !('default' in a)).length
      if (!show && (c.args.length < need || c.args.length > p.args.length)) {
        const message = c.args.length > p.args.length
          ? `Procedure call provides too many arguments: got ${c.args.length} expected ${p.args.length === 0 ? 'none' : p.args.length}.`
          : `Procedure call does not provide the required number of arguments: got ${c.args.length} expected at least ${need} (total: ${p.args.length}, ${p.args.length - need} of which have default values).`
        throw syntaxError(message, { offset: c.pos, line: 0, column: 0 }, 'InvalidNumberOfArguments')
      }
      args = c.args.map((a, i) => {
        const x = this.ex.compile(a, scope)
        const agg = findPart(a, isAggregate)
        if (agg) throw this.ex.misplacedAggregate(agg.k === 'fn' ? agg.name : 'count', agg.pos)
        const want = p.args[i] ? maskOf(p.args[i]!.type) : ANY
        if ((x.t & want) === 0 && x.t !== T.NULL) throw mismatch(want, x.t, a.pos)
        return x.f
      })
    }
    const next = scope.copy()
    const all = p.yields ?? []
    const out: { column: number; slot: number }[] = []
    let columns: Column[] | null = null
    const take = (field: string, alias: string, pos: number, visible: boolean, at = pos): Column => {
      const column = all.findIndex((y) => y.name === field)
      if (column < 0) throw failAt(pos, show ? `Trying to YIELD non-existing column: \`${field}\`` : `Unknown procedure output: \`${field}\``, 'UndefinedVariable')
      if (visible && (scope.get(alias) || (next.get(alias) && !scope.get(alias)))) throw nameTaken(alias, at, fixed)
      const v = this.cc.declare(next, alias, maskOf(all[column]!.type) | T.NULL)
      out.push({ column, slot: v.slot })
      return v
    }
    if (c.yields === null || c.yields === '*') {
      if (c.yields === '*' && !standalone && !show) throw failAt(c.pos, 'Cannot use `YIELD *` outside standalone call', 'UnexpectedSyntax')
      const only = c.yields === null && p.brief !== undefined ? p.brief : all.length
      if (!standalone && !show && c.yields === null && all.length > 0) {
        throw failAt(c.pos, `Procedure call inside a query does not support naming results implicitly (name explicitly using \`YIELD\` instead)`, 'UndefinedVariable')
      }
      const taken = all.map((y) => take(y.name, y.name, c.pos, !show))
      if (last && p.yields !== null) columns = taken.slice(0, only)
    } else {
      const taken = c.yields.map((y) => take(y.field, y.alias, y.pos, true, y.at))
      if (last && (standalone || show)) columns = taken
    }
    this.local = true
    plan = new ProcedureCall(plan, p, args, out, c.optional).explain(p.name, plan.rows * (p.yields === null ? 1 : 10))
    if (c.where) plan = new Filter(plan, this.ex.predicate(c.where, next))
    return { flow: { plan, scope: next, fixed }, columns }
  }

  // ---------------------------------------------------------------- WITH and RETURN
  project(flow: Flow, proj: Projection, where: Expr | null, kind: 'with' | 'return', pos: number, extend: boolean, subquery: boolean): { flow: Flow; columns: Column[] } {
    const { scope, fixed } = flow
    let { plan } = flow
    let items: ReturnItem[] = proj.items
    if (proj.star) {
      const names = [...scope.vars.keys()].filter((n) => kind === 'with' || !subquery || !fixed.has(n))
      if (!this.#showing) names.sort()
      if (names.length === 0 && items.length === 0 && kind === 'return') throw failAt(pos, 'RETURN * is not allowed when there are no variables in scope', 'NoVariablesInScope')
      if (extend) for (const i of items) if (scope.get(i.name)) throw nameTaken(i.name, i.pos, fixed)
      items = [...names.map((name): ReturnItem => ({ expr: { k: 'var', name, pos }, name, aliased: true, pos })), ...items]
    }
    if (kind === 'with' || !subquery) {
      const shadow = items.find((i) => fixed.has(i.name) && !(i.expr.k === 'var' && i.expr.name === i.name))
      if (shadow) throw nameTaken(shadow.name, shadow.named ?? shadow.pos, fixed)
    }
    const seen = new Set<string>()
    for (const i of items) {
      if (seen.has(i.name)) throw failAt(i.named ?? i.pos, 'Multiple result columns with the same name are not supported', 'ColumnNameConflict')
      seen.add(i.name)
    }
    const grouped = proj.groupBy !== null || items.some((i) => hasAggregate(i.expr))
    const next = new Scope(fixed)
    /** Slot of what each item computes, to reuse it in ORDER BY. */
    const known = new Map<string, number>()
    const columns: Column[] = []
    const put = (name: string, slot: number, type: number): void => {
      next.vars.set(name, { name, slot, type })
      columns.push({ name, slot, type })
    }
    const work: { slot: number; f: Fn }[] = []
    let reads = false
    let g: ReturnType<Planner['group']> | null = null
    if (!grouped) {
      for (const i of items) {
        if (i.expr.k === 'var') {
          const v = scope.lookup(i.expr.name, i.expr.pos)
          put(i.name, v.slot, v.type)
          continue
        }
        const x = this.ex.compile(i.expr, scope)
        const slot = this.cc.slot()
        work.push({ slot, f: x.f })
        reads ||= this.reads(i.expr, plan)
        known.set(exprKey(i.expr), slot)
        put(i.name, slot, x.t)
      }
      if (work.length > 0) plan = new Project(plan, work, reads).explain(items.map((i) => i.name).join(', '), plan.rows)
    } else {
      g = this.group(items, scope, fixed, proj.groupBy)
      plan = new Aggregate(plan, g.keys, g.aggregates).explain(items.map((i) => i.name).join(', '), g.keys.length === 0 ? 1 : Math.max(1, Math.sqrt(plan.rows)))
      if (g.after.length > 0) plan = new Project(plan, g.after, true).explain(items.map((i) => i.name).join(', '), plan.rows)
      items.forEach((i, n) => {
        const { slot, type } = g!.results[n]!
        known.set(exprKey(i.expr), slot)
        put(i.name, slot, type)
      })
      if (!proj.distinct) for (const [key, slot] of g.by) known.set(key, slot)
    }
    if (proj.distinct) plan = new Distinct(plan, columns.map((c) => c.slot)).explain(columns.map((c) => c.name).join(', '), Math.max(1, plan.rows * 0.5))

    // ORDER BY and WHERE see the new names first. The old ones are gone after grouping.
    const closed = grouped || proj.distinct
    const after = closed ? next : new Scope([...scope.vars, ...next.vars])
    const swap = (e: Expr): Expr => {
      const slot = known.get(exprKey(e))
      if (slot !== undefined) return { k: 'slot', slot, pos: e.pos }
      if (isAggregate(e)) {
        if (g) return { k: 'slot', slot: g.aggregate(e).slot, pos: e.pos }
        throw failAt(e.pos, `Illegal aggregation expression(s) in order by: ${this.source(e)}. If an aggregation expression is used in order by, it also needs to be a projection item on it's own. For example, in 'RETURN n.a, 1 + count(*) ORDER BY count(*) + 1' the aggregation expression 'count(*) + 1' is not a projection item on its own, but it could be rewritten to 'RETURN n.a, 1 + count(*) AS cnt ORDER BY 1 + count(*)'.`, 'InvalidAggregation')
      }
      if (e.k === 'var' && closed && !next.get(e.name) && scope.get(e.name)) {
        throw failAt(e.pos, `In a WITH/RETURN with DISTINCT or an aggregation, it is not possible to access variables declared before the WITH/RETURN: ${e.name}`, 'UndefinedVariable')
      }
      return mapParts(e, (part, locals) => (locals.length > 0 ? part : swap(part)))
    }
    const skip = proj.skip ? this.constant(proj.skip, 'SKIP') : null
    const limit = proj.limit ? this.constant(proj.limit, 'LIMIT') : null
    if (proj.orderBy.length > 0) {
      const keys: SortKey[] = proj.orderBy.map((o) => {
        if (grouped && hasAggregate(o.expr) && !known.has(exprKey(o.expr))) this.checkGrouped(o.expr, items)
        return { f: this.ex.compile(swap(o.expr), after).f, desc: o.desc }
      })
      const top: Fn | null = limit ? (row, ctx) => rowCount(limit(row, ctx), 'LIMIT: ') + (skip ? rowCount(skip(row, ctx), 'SKIP: ') : 0) : null
      plan = new Sort(plan, keys, top).explain(proj.orderBy.map((o) => this.source(o.expr) + (o.desc ? ' DESC' : ' ASC')).join(', '), plan.rows)
    }
    if (skip) plan = new Skip(plan, skip).explain(this.source(proj.skip!), plan.rows)
    if (limit) plan = new Limit(plan, limit).explain(this.source(proj.limit!), Math.min(plan.rows, proj.limit!.k === 'lit' ? Number(proj.limit!.value) : 100))
    if (where) plan = new Filter(plan, this.ex.predicate(grouped || !hasAggregate(where) ? swap(where) : where, after), this.reads(where, plan)).explain(this.source(where), plan.rows * 0.5)
    return { flow: { plan, scope: next, fixed }, columns }
  }
  source(e: Expr): string {
    if (e.k === 'countStar') return 'count(*)'
    if (e.k === 'fn') return `${e.name}(${e.args.map((a) => this.source(a)).join(', ')})`
    if (e.k === 'var') return e.name
    if (e.k === 'prop') return `${this.source(e.expr)}.${e.key}`
    if (e.k === 'lit') return formatValue(e.value)
    if (e.k === 'param') return `$${e.name}`
    if (e.k === 'bin') return `${this.source(e.l)} ${e.op} ${this.source(e.r)}`
    return `<${e.k}>`
  }

  /** Splits items into grouping keys, aggregates and what is computed from them. */
  group(items: readonly ReturnItem[], scope: Scope, fixed: ReadonlyMap<string, Variable>, groupBy: readonly Expr[] | null): {
    keys: { slot: number; f: Fn }[]
    aggregates: { slot: number; make: ReturnType<typeof aggregatorFactory>; counts: number | null }[]
    after: { slot: number; f: Fn }[]
    results: { slot: number; type: number }[]
    /** Slots of the keys of GROUP BY. */
    by: ReadonlyMap<string, number>
    /** Slot of an aggregate, computed along with the others. Usable until the plan runs. */
    aggregate: (e: Extract<Expr, { k: 'fn' | 'countStar' }>) => { slot: number; type: number }
  } {
    const keys: { slot: number; f: Fn }[] = []
    const results: { slot: number; type: number }[] = []
    /** Names still usable after grouping, under their old name. */
    const later = new Scope(fixed)
    const simple = new Map<string, { slot: number; type: number }>()
    const by = new Map<string, number>()
    for (const e of groupBy ?? []) {
      // The name of a column stands for what the column computes.
      const x = (e.k === 'var' ? items.find((i) => i.name === e.name)?.expr : undefined) ?? e
      if (by.has(exprKey(x))) continue
      const aggregate = findPart(x, isAggregate)
      if (aggregate) throw this.ex.misplacedAggregate(aggregate.k === 'fn' ? aggregate.name : 'count', e.pos)
      const v = x.k === 'var' ? scope.lookup(x.name, x.pos) : null
      const c = this.ex.compile(x, scope), slot = v?.slot ?? this.cc.slot()
      if (v) later.vars.set(v.name, v)
      keys.push({ slot, f: c.f })
      by.set(exprKey(x), slot)
      simple.set(exprKey(x), { slot, type: c.t })
    }
    for (const [n, i] of items.entries()) {
      if (groupBy !== null || hasAggregate(i.expr)) continue
      if (i.expr.k === 'var') {
        const v = scope.lookup(i.expr.name, i.expr.pos)
        if (!keys.some((k) => k.slot === v.slot)) keys.push({ slot: v.slot, f: (row) => row[v.slot] })
        later.vars.set(v.name, v)
        results[n] = { slot: v.slot, type: v.type }
        continue
      }
      const x = this.ex.compile(i.expr, scope)
      const slot = this.cc.slot()
      keys.push({ slot, f: x.f })
      results[n] = { slot, type: x.t }
      if (i.expr.k === 'prop' && i.expr.expr.k === 'var') simple.set(exprKey(i.expr), results[n])
    }
    const aggregates: { slot: number; make: ReturnType<typeof aggregatorFactory>; counts: number | null }[] = []
    const made = new Map<string, { slot: number; type: number }>()
    const aggregate = (e: Extract<Expr, { k: 'fn' | 'countStar' }>): { slot: number; type: number } => {
      const id = exprKey(e)
      let r = made.get(id)
      if (r) return r
      const slot = this.cc.slot()
      if (e.k === 'countStar') {
        r = { slot, type: T.INT }
        aggregates.push({ slot, make: aggregatorFactory('count', [], false), counts: -1 })
      } else {
        const name = e.name.toLowerCase()
        const spec = AGGREGATES[name]!
        if (e.args.length !== spec.args.length) throw failAt(e.pos, `${e.args.length < spec.args.length ? 'Insufficient' : 'Too many'} parameters for function '${e.name}'`, 'InvalidNumberOfArguments')
        for (const a of e.args) {
          const nested = findPart(a, isAggregate)
          if (nested) throw failAt(nested.pos, "Can't use aggregate functions inside of aggregate functions.", 'NestedAggregation')
          const random = findPart(a, (x) => x.k === 'fn' && FUNCTIONS.get(x.name.toLowerCase())?.volatile === true && x.name.toLowerCase() === 'rand')
          if (random) throw syntaxError("Can't use non-deterministic (random) functions inside of aggregate functions.", undefined, 'NonConstantExpression')
        }
        const args = e.args.map((a, i) => this.ex.typed(a, scope, spec.args[i]!))
        const a = e.args[0]!
        const v = a.k === 'var' ? scope.get(a.name) : undefined
        r = { slot, type: spec.ret | (name === 'count' || name === 'collect' || name === 'sum' ? 0 : T.NULL) }
        aggregates.push({ slot, make: aggregatorFactory(name, args, e.distinct), counts: name === 'count' && v && (v.type === T.NODE || v.type === T.REL) ? v.slot : null })
      }
      made.set(id, r)
      return r
    }
    const rewrite = (e: Expr, locals: readonly string[]): Expr => {
      if (isAggregate(e)) {
        if (locals.length > 0) throw this.ex.misplacedAggregate(e.k === 'fn' ? e.name : 'count', e.pos)
        return { k: 'slot', slot: aggregate(e).slot, pos: e.pos }
      }
      if (groupBy !== null || (e.k === 'prop' && e.expr.k === 'var')) {
        const key = simple.get(exprKey(e))
        if (key && ![...namesIn(e)].some((n) => locals.includes(n))) return { k: 'slot', slot: key.slot, pos: e.pos }
      }
      if (e.k === 'var' || e.k === 'mapProj') {
        if (!locals.includes(e.name) && !later.get(e.name)) {
          scope.lookup(e.name, e.pos)
          throw this.ambiguous(e.name, e.pos)
        }
      } else if (e.k === 'subquery' || e.k === 'patComp' || e.k === 'pattern' || e.k === 'shortest') {
        for (const n of namesIn(e)) if (scope.get(n) && !later.get(n) && !locals.includes(n)) throw this.ambiguous(n, e.pos)
      }
      return mapParts(e, (part, more) => rewrite(part, more.length > 0 ? [...locals, ...more] : locals))
    }
    const after: { slot: number; f: Fn }[] = []
    for (const [n, i] of items.entries()) {
      if (groupBy === null && !hasAggregate(i.expr)) continue
      const key = groupBy && simple.get(exprKey(i.expr))
      if (key) {
        results[n] = key
        continue
      }
      if (isAggregate(i.expr)) {
        results[n] = aggregate(i.expr)
        continue
      }
      const x = this.ex.compile(rewrite(i.expr, []), later)
      const slot = this.cc.slot()
      after.push({ slot, f: x.f })
      results[n] = { slot, type: x.t }
    }
    return { keys, aggregates, after, results, by, aggregate }
  }

  /** Rejects sort keys that mix an aggregate with a column computed from several values. */
  checkGrouped(e: Expr, items: readonly ReturnItem[]): void {
    const columns = new Map(items.filter((i) => !hasAggregate(i.expr) && i.expr.k !== 'var' && i.expr.k !== 'prop').map((i) => [exprKey(i.expr), i.expr]))
    const mixed = findPart(e, (x) => columns.has(exprKey(x)) && namesIn(x).size > 1)
    if (mixed) throw this.ambiguous(this.source(mixed), mixed.pos)
  }
  ambiguous(what: string, at: number): Neo4jError {
    return failAt(at, `Aggregation column contains implicit grouping expressions. For example, in 'RETURN n.a, n.a + n.b + count(*)' the aggregation expression 'n.a + n.b + count(*)' includes the implicit grouping key 'n.b'. It may be possible to rewrite the query by extracting these grouping/aggregation expressions into a preceding WITH clause. Illegal expression(s): ${what}`, 'AmbiguousAggregationExpression')
  }

  /** A number of rows, which must not depend on the data. */
  constant(e: Expr, what: string): Fn {
    const used = findPart(e, (x) => x.k === 'var')
    if (used) throw failAt(used.pos, `It is not allowed to refer to variables in ${what}, so that the value for ${what} can be statically calculated.`, 'NonConstantExpression')
    const x = this.ex.compile(e, new Scope())
    const literal = findPart(e, (p) => !['lit', 'neg', 'plus', 'bin'].includes(p.k)) === null
    if (literal) {
      const v = x.f([], undefined as unknown as Exec)
      const bad = !isInt(v) ? 'InvalidArgumentType' : v < 0 ? 'NegativeIntegerArgument' : null
      const text = typeof v === 'string' ? v : formatValue(v)
      if (bad) {
        throw failAt(e.pos, `Invalid input. '${text}' is not a valid value. Must be a non-negative integer.`, bad, {
          gqlStatus: '42N31', description: `error: syntax error or access rule violation - specified number out of range. Expected '${what}' to be INTEGER NOT NULL in the range 0 to 9223372036854775807 but found ${text}.`,
        })
      }
    } else if ((x.t & NUM) === 0) throw mismatch(T.INT, x.t, e.pos)
    return x.f
  }

  // ---------------------------------------------------------------- writing
  /** Turns the elements of a CREATE or MERGE into changes, nodes first. */
  create(patterns: readonly PathPattern[], before: Scope, verb: 'CREATE' | 'MERGE', below: Plan | null, slots?: Scope): { changes: Change[]; next: Scope; paths: { slot: number; f: Fn }[]; reads: boolean; early: { slot: number; f: Fn }[] } {
    const next = before.copy()
    /** Values that look at patterns. They are computed for every row before anything is created. */
    const early: { slot: number; f: Fn }[] = []
    const changes: Change[] = []
    const paths: { slot: number; f: Fn }[] = []
    let reads = false
    const fresh = new Set<string>()
    /** Nodes that exist once the changes so far are made. */
    const ready = new Set<string>()
    const names = new Set(patterns.flatMap((p) => p.elements).flatMap((e) => (e.k !== 'group' && e.name !== null && !before.get(e.name) ? [e.name] : [])))
    const slotFor = (name: string | null, type: number): number => {
      if (name === null) return this.cc.slot()
      fresh.add(name)
      const v = slots?.get(name)
      if (v) {
        next.vars.set(name, v)
        return v.slot
      }
      return this.cc.declare(next, name, type).slot
    }
    const taken = (name: string, pos: number): Error => failAt(pos, `Variable \`${name}\` already declared`, 'VariableAlreadyBound')
    const props = (e: Expr | null): ((row: Row, ctx: Exec) => { shape: Shape; values: unknown[] }) => {
      if (e === null) return () => NO_PROPERTIES
      if (verb === 'MERGE' && e.k === 'param') throw failAt(e.pos, 'Parameter maps cannot be used in `MERGE` patterns (use a literal map instead, e.g. `{id: $param.id}`)', 'InvalidParameterUse')
      const used = [...namesIn(e)]
      // Nodes come into being in the order written, so later parts can read earlier nodes.
      const visible = used.some((n) => ready.has(n)) ? next.copy() : before
      if (visible !== before) for (const n of fresh) if (!ready.has(n)) visible.vars.delete(n)
      const self = used.find((n) => (names.has(n) || fresh.has(n)) && !visible.get(n))
      if (self) throw failAt(e.pos, `Creating an entity (${self}) and referencing that entity in a property definition in the same ${verb} is not allowed. Only reference variables created in earlier clauses.`, 'UndefinedVariable')
      reads ||= visible !== before || this.reads(e, below)
      const f = this.properties(e, visible)
      if (verb === 'MERGE' || visible !== before || findPart(e, (x) => SEARCHES.has(x.k)) === null) return f
      const slot = this.cc.slot()
      early.push({ slot, f })
      return (row) => row[slot] as ReturnType<typeof f>
    }
    for (const p of patterns) {
      if (p.name !== null && next.get(p.name)) throw taken(p.name, p.pos)
      if (p.shortest || p.selector || p.elements.some((e) => e.k === 'group')) throw failAt(p.pos, `Only simple patterns can be used in ${verb}`)
      const nodes: number[] = [], rels: number[] = []
      const later: (() => void)[] = []
      const single = p.elements.length === 1
      p.elements.forEach((e, i) => {
        if (e.k === 'node') {
          if (e.where) throw failAt(e.where.pos, `Node pattern predicates are not allowed in ${verb}, but only in a MATCH clause or inside a pattern comprehension`)
          const v = e.name === null ? undefined : next.get(e.name)
          if (v) {
            if ((v.type & T.NODE) === 0 && v.type !== T.NULL) throw syntaxError(`Type mismatch: ${v.name} defined with conflicting type (expected Node)`, { offset: e.at, line: 0, column: 0 }, 'VariableTypeConflict')
            if (e.labels || e.props) throw failAt(e.at, `Can't create node \`${v.name}\` with labels or properties here. The variable is already declared in this context`, 'VariableAlreadyBound')
            if (single) throw taken(v.name, e.at)
            nodes[i / 2] = v.slot
            return
          }
          const f = props(e.props)
          const slot = slotFor(e.name, T.NODE)
          nodes[i / 2] = slot
          changes.push(createNodeChange(slot, this.labels(e, before, verb), f))
          if (e.name !== null && verb === 'CREATE') ready.add(e.name)
        } else if (e.k === 'rel') {
          if (e.where) throw failAt(e.where.pos, `Relationship pattern predicates are not allowed in ${verb}, but only in a MATCH clause or inside a pattern comprehension`)
          if (e.length || e.quantifier) throw failAt(e.pos, `Variable length relationships cannot be used in ${verb}`, 'CreatingVarLength')
          if (e.name !== null && next.get(e.name)) throw taken(e.name, e.at)
          const type = this.relType(e, before, verb)
          if (e.dir === 'both' && verb === 'CREATE') throw failAt(e.pos, 'Only directed relationships are supported in CREATE', 'RequiresDirectedRelationship')
          const f = props(e.props)
          const slot = slotFor(e.name, T.REL)
          rels.push(slot)
          later.push(() => {
            const a = (i - 1) / 2, b = a + 1
            const ends = [a, b].map((x) => (p.elements[x * 2] as NodePattern).name ?? '  UNNAMED') as [string, string]
            const [from, to] = e.dir === 'in' ? [b, a] : [a, b]
            changes.push(createRelChange(slot, type, nodes[from]!, nodes[to]!, f, e.dir === 'in' ? [ends[1], ends[0]] : ends))
          })
        }
      })
      for (const f of later) f()
      if (p.name !== null) paths.push({ slot: this.cc.declare(next, p.name, T.PATH).slot, f: pathOf(nodes[0]!, rels) })
    }
    return { changes, next, paths, reads, early }
  }
  properties(e: Expr, scope: Scope): (row: Row, ctx: Exec) => { shape: Shape; values: unknown[] } {
    if (e.k !== 'map') {
      const f = this.ex.typed(e, scope, T.MAP | T.NODE | T.REL)
      return (row, ctx) => {
        const v = f(row, ctx)
        return newProperties(v === null ? [] : propertyEntries(v, ctx.tx))
      }
    }
    const keys = e.entries.map(([k]) => k)
    const fs = e.entries.map(([, x]) => this.ex.compile(x, scope).f)
    const fixed = new Set(keys).size === keys.length ? keys.reduce((s, k) => s.with(k), Shape.EMPTY) : null
    return (row, ctx) => {
      const values = new Array<unknown>(fs.length)
      let complete = fixed !== null
      for (let i = 0; i < fs.length; i++) {
        const v = fs[i]!(row, ctx)
        if (v === null) complete = false
        values[i] = v === null ? null : storable(v)
      }
      return complete ? { shape: fixed!, values } : newProperties(keys.map((k, i) => [k, values[i]] as const))
    }
  }
  /** Labels to give a new node. */
  labels(e: NodePattern, scope: Scope, verb: string): (row: Row, ctx: Exec) => LabelSet {
    const f = this.labelIds(e.labels, scope, verb)
    if (f.fixed) {
      const { fixed } = f
      let set: LabelSet | null = null
      return (_, ctx) => (set ??= ctx.tx.graph.labelSet(fixed.map((n) => ctx.tx.graph.labels.ensure(n))))
    }
    return (row, ctx) => ctx.tx.graph.labelSet(f.ids(row, ctx))
  }
  labelIds(l: LabelExpr | null, scope: Scope, verb: string): { fixed: string[] | null; ids: (row: Row, ctx: Exec) => number[] } {
    const fixed: string[] = []
    const dynamic: ((row: Row, ctx: Exec) => string[])[] = []
    const walk = (x: LabelExpr): void => {
      if (x.k === 'name') fixed.push(x.name)
      else if (x.k === 'and') {
        walk(x.l)
        walk(x.r)
      } else if (x.k === 'dynamic' && !x.any) dynamic.push(this.ex.dynamicNames(x, scope))
      else throw failAt(x.pos, `Label expressions in patterns are not allowed in ${verb === 'CREATE' ? 'a CREATE' : verb === 'MERGE' ? 'a MERGE' : `a ${verb}`} clause, but only in a MATCH clause and in expressions`)
    }
    if (l) walk(l)
    return {
      fixed: dynamic.length === 0 ? fixed : null,
      ids: (row, ctx) => {
        const names = [...fixed, ...dynamic.flatMap((f) => f(row, ctx))]
        for (const n of names) if (n === '') throw typeError('A label cannot be an empty string')
        return names.map((n) => ctx.tx.graph.labels.ensure(n))
      },
    }
  }
  relType(e: RelPattern, scope: Scope, verb: string): (row: Row, ctx: Exec) => number {
    if (!e.types) throw failAt(e.pos, `Exactly one relationship type must be specified for ${verb}. Did you forget to prefix your relationship type with a ':'?`, 'NoSingleRelationshipType')
    if (e.types.k === 'name') {
      const { name } = e.types
      return (_, ctx) => ctx.tx.graph.types.ensure(name)
    }
    if (e.types.k === 'dynamic') {
      const f = this.ex.dynamicNames(e.types, scope)
      return (row, ctx) => {
        const names = new Set(f(row, ctx))
        if (names.size !== 1) throw typeError(`Exactly one relationship type must be specified for ${verb}`)
        return ctx.tx.graph.types.ensure([...names][0]!)
      }
    }
    throw failAt(e.pos, `A single relationship type must be specified for ${verb}`, 'NoSingleRelationshipType')
  }

  merge(flow: Flow, c: Extract<Clause, { k: 'merge' }>): Flow {
    const { plan, scope, fixed } = flow
    // Hidden names tie what was searched to what is created.
    let n = 0
    const hidden: string[] = []
    const elements = c.pattern.elements.map((e): PatternElement => {
      if (e.k === 'group' || e.name !== null) return e
      const name = `  m${n++}`
      hidden.push(name)
      return { ...e, name }
    })
    const pattern: PathPattern = { ...c.pattern, elements, name: null }
    if (c.pattern.name !== null && scope.get(c.pattern.name)) throw failAt(c.pattern.pos, `Variable \`${c.pattern.name}\` already declared`, 'VariableAlreadyBound')
    const slots = new Scope()
    for (const e of elements) {
      if (e.k === 'group' || scope.get(e.name!) || slots.get(e.name!)) continue
      this.cc.declare(slots, e.name!, e.k === 'node' ? T.NODE : T.REL)
    }
    const { changes, next } = this.create([pattern], scope, 'MERGE', null, slots)
    const found = this.matcher.plan(new Argument(), scope, [pattern], null)
    // The search fills its own slots; copy them to the ones used after the clause.
    const copies = [...slots.vars.values()].map((v) => {
      const from = found.scope.get(v.name)!.slot
      return { slot: v.slot, f: (row: Row) => row[from] }
    })
    const match = copies.length > 0 ? new Project(found.plan, copies) : found.plan
    const nulls: { f: Fn; key: string; e: NodePattern | RelPattern }[] = []
    for (const e of elements) if (e.k !== 'group' && e.props?.k === 'map') for (const [key, x] of e.props.entries) nulls.push({ f: this.ex.compile(x, scope).f, key, e })
    const check: Change = (row, ctx) => {
      for (const { f, key, e } of nulls) {
        if (f(row, ctx) !== null) continue
        const names = simpleTypes(e.k === 'node' ? (e.labels ?? { k: 'any', pos: 0 }) : e.types!)
        const end = (at: number): string => {
          const { name } = c.pattern.elements[at] as NodePattern
          return `(${name ?? ''})`
        }
        const at = elements.indexOf(e)
        const text = e.k === 'node' ? `(${names ? `:${names.join(':')}` : ''} {${key}: null})` : `${end(at - 1)}${e.dir === 'in' ? '<' : ''}-[${names ? `:${names.join('|')}` : ''} {${key}: null}]-${e.dir === 'in' ? '' : '>'}${end(at + 1)}`
        throw new Neo4jError('Neo.ClientError.Statement.SemanticError', `Cannot merge the following ${e.k === 'node' ? 'node' : 'relationship'} because of null property value for '${key}': ${text}`, { gqlStatus: '22N31', detail: 'MergeReadOwnWrites' })
      }
    }
    const anchors = elements.filter((e) => e.k === 'node' && scope.get(e.name!)).map((e) => scope.get((e as NodePattern).name!)!.slot)
    let p: Plan = new Merge(plan, match, { check, create: changes, onCreate: c.onCreate.flatMap((x) => this.sets(x, next)), onMatch: c.onMatch.flatMap((x) => this.sets(x, next)), anchors: [...new Set(anchors)] }).explain('', plan.rows)
    if (c.pattern.name !== null) {
      const at = (e: PatternElement): number => next.get((e as NodePattern).name!)!.slot
      const f = pathOf(at(elements[0]!), elements.filter((e) => e.k === 'rel').map(at))
      p = new Project(p, [{ slot: this.cc.declare(next, c.pattern.name, T.PATH).slot, f }], true)
    }
    for (const h of hidden) next.vars.delete(h)
    return { plan: p, scope: next, fixed }
  }

  /** Something with properties to change. */
  target(e: Expr, scope: Scope): Fn {
    const x = this.ex.compile(e, scope)
    if ((x.t & (T.NODE | T.REL)) === 0 && x.t !== T.NULL) throw mismatch(T.NODE | T.REL, x.t, e.pos)
    return x.f
  }
  /**
   * Splits SET where one item reads what another one writes. Each part is done for every row before the next one
   * starts, so `SET a.x = 1, b.y = a.x` gives every `b` the new value.
   */
  independent(items: readonly SetItem[], scope: Scope): SetItem[][] {
    const groups: SetItem[][] = []
    let before: { reads: Set<string>; writes: Set<string> }[] = []
    const meet = (reads: Set<string>, writes: Set<string>): boolean => {
      if (reads.has('*') || (writes.has('*') && reads.size > 0)) return true
      for (const k of reads) if (writes.has(k)) return true
      return false
    }
    const entity = (e: Expr): boolean => e.k !== 'var' || ((scope.get(e.name)?.type ?? T.NODE) & (T.NODE | T.REL)) !== 0
    for (const run of together(items)) {
      const reads = new Set<string>(), writes = new Set<string>()
      const look = (e: Expr): void => {
        findPart(e, (x) => {
          if (x.k === 'prop') {
            if (entity(x.expr)) reads.add(`.${x.key}`)
          } else if (x.k === 'labels') reads.add(':')
          else if (SEARCHES.has(x.k) || x.k === 'index' || x.k === 'mapProj' || (x.k === 'fn' && READERS.has(x.name.toLowerCase()))) reads.add('*')
          return false
        })
      }
      for (const i of run) {
        if (i.k !== 'labels') look(i.value)
        if (i.k === 'prop' || i.k === 'dynProp') look(i.target)
        if (i.k === 'dynProp') look(i.key)
        if (i.k === 'all' && i.value.k === 'var' && entity(i.value)) reads.add('*')
        writes.add(i.k === 'prop' ? `.${i.key}` : i.k === 'labels' ? ':' : '*')
      }
      if (groups.length === 0 || before.some((b) => meet(reads, b.writes) || meet(b.reads, writes))) {
        groups.push([])
        before = []
      }
      groups.at(-1)!.push(...run)
      before.push({ reads, writes })
    }
    return groups
  }
  sets(items: readonly SetItem[], scope: Scope): Change[] {
    return together(items).map((run): Change => {
      const i = run[0]!
      switch (i.k) {
        case 'prop': case 'dynProp': {
          const target = this.target(i.target, scope)
          const props = (run as PropItem[]).map((x) => ({ key: x.k === 'prop' ? () => x.key : this.keyOf(x.key, scope), value: this.ex.compile(x.value, scope).f }))
          const only = props.length === 1 ? props[0]! : null
          return (row, ctx) => {
            const rec = asEntity(target(row, ctx))
            if (rec === null) return
            // Locked before the value is computed, so `n.x = n.x + 1` never misses a change.
            ctx.tx.claim(rec)
            if (only !== null) {
              ctx.tx.setProp(rec, only.key(row, ctx), storable(only.value(row, ctx)))
              return
            }
            const values = new Map<string, unknown>()
            for (const { key, value } of props) values.set(key(row, ctx), storable(value(row, ctx)))
            for (const [key, value] of values) ctx.tx.setProp(rec, key, value, true)
          }
        }
        case 'all': {
          const target = this.target({ k: 'var', name: i.name, pos: i.pos }, scope)
          const value = this.ex.typed(i.value, scope, T.MAP | T.NODE | T.REL)
          return (row, ctx) => {
            const rec = asEntity(target(row, ctx))
            if (rec === null) return
            ctx.tx.claim(rec)
            const v = value(row, ctx)
            if (v === null) {
              if (i.merge) return
              throw typeError('Expected a map, node or relationship, but was NULL', 'InvalidArgumentType')
            }
            ctx.tx.setProps(rec, [...propertyEntries(v, ctx.tx)].map(([k, x]) => [k, storable(x)] as const), i.merge)
          }
        }
        case 'labels': {
          const target = this.node(i.name, i.pos, scope)
          const { ids } = this.labelIds(i.labels, scope, 'SET')
          return (row, ctx) => {
            const n = target(row, ctx)
            if (n) ctx.tx.addLabels(n, ids(row, ctx))
          }
        }
      }
    })
  }
  keyOf(e: Expr, scope: Scope): (row: Row, ctx: Exec) => string {
    const f = this.ex.typed(e, scope, T.STR)
    return (row, ctx) => {
      const v = f(row, ctx)
      if (typeof v !== 'string') throw typeError(`Type mismatch: expected String for a property key but was ${describe(v)}`)
      return v
    }
  }
  node(name: string, pos: number, scope: Scope): (row: Row, ctx: Exec) => NodeRecord | null {
    const v = scope.lookup(name, pos)
    if ((v.type & T.NODE) === 0 && v.type !== T.NULL) throw mismatch(T.NODE, v.type, pos)
    return (row) => {
      const x = asEntity(row[v.slot])
      if (x instanceof RelRecord) throw typeError('Type mismatch: expected Node but was RELATIONSHIP')
      return x
    }
  }
  removes(items: readonly RemoveItem[], scope: Scope): Change[] {
    return items.map((i): Change => {
      if (i.k === 'labels') {
        const target = this.node(i.name, i.pos, scope)
        const { ids } = this.labelIds(i.labels, scope, 'REMOVE')
        return (row, ctx) => {
          const n = target(row, ctx)
          if (n) ctx.tx.removeLabels(n, ids(row, ctx))
        }
      }
      const target = this.target(i.target, scope)
      const key = i.k === 'prop' ? () => i.key : this.keyOf(i.key, scope)
      return (row, ctx) => {
        const rec = asEntity(target(row, ctx))
        if (rec !== null) ctx.tx.setProp(rec, key(row, ctx), null)
      }
    })
  }

  // ---------------------------------------------------------------- queries inside expressions
  subquery(type: 'exists' | 'count' | 'collect', query: Query, scope: Scope, pos: number): Compiled {
    if (type !== 'collect') {
      const c = query.parts.length === 1 && query.parts[0]!.clauses.length === 1 ? query.parts[0]!.clauses[0]! : null
      if (c?.k === 'match' && !c.optional && !c.where && c.patterns.length === 1 && c.patterns[0]!.name === null) {
        const f = this.degree(c.patterns[0]!, scope, type)
        if (f) return { f, t: type === 'exists' ? T.BOOL : T.INT }
      }
    }
    const correlated = dependsOnRow(query, scope)
    // The number of rows is not known here; that there are many is the case that matters.
    const { plan, columns } = this.#repeated(correlated ? 1000 : 1, () => this.query(query, scope, { mode: type, imports: null, pos, union: false, taken: NO_NAMES }))
    if (plan.writes) throw failAt(pos, 'A subquery expression cannot contain any updates', 'InvalidClauseComposition')
    const once = correlated ? (f: Fn): Fn => f : oncePerStatement
    switch (type) {
      case 'exists': return { f: once((row, ctx) => !drain(plan, row, ctx, () => false)), t: T.BOOL }
      case 'count': return {
        t: T.INT,
        f: once((row, ctx) => {
          let n = 0
          drain(plan, row, ctx, () => (n++, true))
          return n
        }),
      }
      case 'collect': {
        const { slot } = columns![0]!
        return {
          t: T.LIST,
          f: once((row, ctx) => {
            const out: unknown[] = []
            drain(plan, row, ctx, (r) => (out.push(r[slot]), true))
            return out
          }),
        }
      }
    }
  }
  /** `(n)-[:R]->()` only needs the number of relationships. */
  degree(p: PathPattern, scope: Scope, type: 'exists' | 'count'): Fn | null {
    if (p.elements.length !== 3 || p.shortest || p.selector || p.where) return null
    const [a, r, b] = p.elements as [PatternElement, PatternElement, PatternElement]
    if (a.k !== 'node' || r.k !== 'rel' || b.k !== 'node' || r.name !== null || r.props || r.where || r.length || r.quantifier) return null
    const bare = (n: NodePattern): boolean => !n.labels && !n.props && !n.where
    if (!bare(a) || !bare(b)) return null
    const swap = a.name === null
    const near = swap ? b : a, far = swap ? a : b
    if (near.name === null || far.name !== null) return null
    const v = scope.get(near.name)
    const names = r.types ? simpleTypes(r.types) : null
    if (!v || (v.type & T.NODE) === 0 || (r.types && names === null)) return null
    const types = new TypeFilter(names)
    const dir = swap ? flip(r.dir) : r.dir
    return (row, ctx) => {
      const n = row[v.slot]
      if (!(n instanceof NodeRecord)) {
        if (n === null) return type === 'count' ? 0 : false
        throw typeError(`Type mismatch: expected Node but was ${describe(n)}`)
      }
      const ids = types.ids(ctx.tx.graph)
      if (ids !== null && ids.length === 0) return type === 'count' ? 0 : false
      if (type === 'count') return ctx.tx.degree(n, dir, ids)
      const c = new RelCursor(ctx.tx)
      c.open(n, dir, ids)
      return c.next() !== null
    }
  }
  pattern(pattern: PathPattern, scope: Scope): Fn {
    for (const e of pattern.elements) {
      if (e.k !== 'group' && e.name !== null && !scope.get(e.name)) throw failAt(e.at, `PatternExpressions are not allowed to introduce new variables: '${e.name}'.`, 'UndefinedVariable')
    }
    const quick = this.degree(pattern, scope, 'exists')
    if (quick) return quick
    const { plan } = this.matcher.plan(new Argument(), scope, [pattern], null, { setOnly: true })
    return (row, ctx) => !drain(plan, row, ctx, () => false)
  }
  patternComprehension(e: Extract<Expr, { k: 'patComp' }>, scope: Scope): Compiled {
    const m = this.matcher.plan(new Argument(), scope, [e.pattern], e.where)
    const agg = findPart(e.map, isAggregate)
    if (agg) throw this.ex.misplacedAggregate(agg.k === 'fn' ? agg.name : 'count', agg.pos)
    const { f } = this.ex.compile(e.map, m.scope)
    return {
      t: T.LIST,
      f: (row, ctx) => {
        const out: unknown[] = []
        drain(m.plan, row, ctx, (r) => (out.push(f(r, ctx)), true))
        return out
      },
    }
  }
  shortest(pattern: PathPattern, scope: Scope): Compiled {
    for (const e of [pattern.elements[0]!, pattern.elements[2]!]) {
      if (e.k === 'node' && (e.name === null || !scope.get(e.name))) throw failAt(e.pos, 'A shortestPath(...) requires bound nodes when not part of a MATCH clause.', 'UndefinedVariable')
    }
    const name = `  path${this.cc.slots}`
    const m = this.matcher.plan(new Argument(), scope, [{ ...pattern, name }], null)
    const { slot } = m.scope.get(name)!
    const all = pattern.shortest === 'all'
    return {
      t: all ? T.LIST : T.PATH | T.NULL,
      f: (row, ctx) => {
        const out: unknown[] = []
        drain(m.plan, row, ctx, (r) => (out.push(r[slot]), true))
        return all ? out : (out[0] ?? null)
      },
    }
  }
}

/** Runs a nested plan without pausing. Returns `false` when `each` stopped it. */
const VOLATILE = new Set(['rand', 'randomuuid', 'datetime', 'time', 'localtime', 'localdatetime', 'date', 'timestamp'])
/** Whether a subquery uses a variable from outside, or something that is different each time. */
function dependsOnRow(part: unknown, scope: Scope): boolean {
  if (typeof part !== 'object' || part === null) return false
  if (Array.isArray(part)) return part.some((x) => dependsOnRow(x, scope))
  const o = part as Record<string, unknown>
  const { name } = o
  if (typeof name === 'string' && (scope.get(name) || (o['k'] === 'fn' && VOLATILE.has(name.toLowerCase())))) return true
  if (o['star'] === true && scope.vars.size > 0) return true
  return Object.values(o).some((x) => dependsOnRow(x, scope))
}
/** Keeps the value of an expression while the transaction has changed nothing. */
function oncePerStatement(f: Fn): Fn {
  const known = new WeakMap<Exec, { value: unknown }>()
  return (row, ctx) => {
    if (ctx.tx.hasChanges) return f(row, ctx)
    let k = known.get(ctx)
    if (!k) known.set(ctx, (k = { value: f(row, ctx) }))
    return k.value
  }
}

function drain(plan: Plan, row: Row, ctx: Exec, each: (row: Row) => boolean): boolean {
  ctx.atomic++
  try {
    const s = plan.open(ctx, row)
    for (;;) {
      const r = s.next()
      if (r === null) return true
      if (r === YIELD) continue
      if (!each(r)) {
        s.close?.()
        return false
      }
    }
  } finally {
    ctx.atomic--
  }
}

/** Runs everything below and returns no rows. */
class Discard extends Filter {
  override readonly name: string = 'EmptyResult'
  constructor(child: Plan) {
    super(child, () => false, false)
    this.explain('', 0)
  }
}
