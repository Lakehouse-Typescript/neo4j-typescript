import { syntaxError } from '../errors.ts'
import { RangeData, type SchemaIndex, TextData, TUPLE_END } from '../store/graph.ts'
import type { NodeRecord, RelRecord } from '../store/records.ts'
import type { Bound, BTree } from '../store/btree.ts'
import type { Cursor } from '../store/table.ts'
import { listCursor, seekEqual, type Transaction } from '../store/transaction.ts'
import { groupKey } from '../values/compare.ts'
import { isInt, isNumber, toDouble } from '../values/int.ts'
import { Point } from '../values/spatial.ts'
import type { Expr, Hint, LabelExpr, PathPattern, PatternElement, RelPattern } from './ast.ts'
import type { Exec, Fn, Row } from './exec.ts'
import { and, type ExprCompiler } from './expr.ts'
import { ANY, parseElementId, T, typeNames } from './functions.ts'
import { failAt } from './lexer.ts'
import { asNode, type Dir, Expand, Filter, HashLookup, KnownRels, Lookup, type Plan, Project, RelLookup, TypeFilter } from './operators.ts'
import { flip, PathSearch, type PathProgram, type PathStep, pathOf, ReachExpand, type RelTest, ShortestPath, VarExpand } from './paths.ts'
import { type CompileContext, nameTaken, type Scope } from './scope.ts'
import { conjuncts, namesIn, normalise } from './walk.ts'

type Rec = NodeRecord | RelRecord

interface QNode {
  slot: number
  name: string
  labels: string[]
}
type LinkKind = 'rel' | 'var' | 'known' | 'path' | 'shortest'
interface QLink {
  kind: LinkKind
  a: QNode
  b: QNode
  /** Seen from `a`. */
  dir: Dir
  slot: number
  name: string | null
  types: TypeFilter
  min: number
  max: number
  test: RelTest | null
  /** Slots that must be filled before the link can be followed. */
  deps: Set<number>
  /** For `known`: whether the slot holds a list. */
  list: boolean
  program: ((reversed: boolean) => Omit<PathProgram, 'from' | 'to' | 'into' | 'others'>) | null
  /** For `shortest`. */
  path: number
  all: boolean
}
type SargOp = '=' | 'in' | '<' | '<=' | '>' | '>=' | 'startsWith' | 'endsWith' | 'contains' | 'exists' | 'near' | 'box'
/** A condition an index or an id lookup can answer. */
interface Sarg {
  slot: number
  /** Property key; `null` for the id and `''` for the element id. */
  key: string | null
  op: SargOp
  values: Fn[]
  deps: Set<number>
  /** Whether the values can be different for each input row. */
  varies: boolean
  pred: Pred
  /** Known number of values for `in`. */
  size: number
}
interface Pred {
  deps: Set<number>
  f: Fn
  /** Expected share of rows that pass. */
  sel: number
  /** Label tested, with the node's slot. */
  label: { slot: number; name: string } | null
  text: string
}
interface QPath {
  slot: number
  start: number
  parts: number[]
}
interface Access<R extends Rec> {
  name: string
  details: string
  /** Rows found and rows read, for one input row. */
  rows: number
  work: number
  /** Work done once. */
  fixed: number
  covers: Set<Pred>
  open: (row: Row, ctx: Exec) => Cursor<R> | null
  /** Slots the lookup reads. */
  label?: string | null
  hash?: { key: string; probe: Fn }
}
type Step =
  | { k: 'node'; node: QNode; access: Access<NodeRecord> }
  | { k: 'rels'; link: QLink; access: Access<RelRecord> }
  | { k: 'link'; link: QLink; fromA: boolean; into: boolean }
interface State {
  bound: Set<number>
  links: Set<QLink>
  applied: Set<Pred>
  rows: number
  cost: number
  /** How many rows there were when each node was found. Later steps keep the rows of one of them together. */
  runs: Map<number, number>
}

export interface MatchOptions {
  hints?: readonly Hint[]
  repeatable?: boolean
  /** Only which values are found matters, not how often. */
  setOnly?: boolean
  /** Variables from around the subquery that this is in. */
  fixed?: ReadonlyMap<string, unknown>
  /** How often the clause is expected to run. */
  runs?: number
}

/** Plans the patterns of one MATCH clause. */
export class MatchPlanner {
  readonly #ex: ExprCompiler
  readonly #cc: CompileContext
  constructor(ex: ExprCompiler) {
    this.#ex = ex
    this.#cc = ex.cc
  }

  plan(child: Plan, outer: Scope, patterns: readonly PathPattern[], where: Expr | null, options: MatchOptions = {}): { plan: Plan; scope: Scope } {
    const g = new QueryGraph(this.#ex, outer, patterns, where, options)
    return { plan: this.#build(child, g, options), scope: g.result }
  }

  // ---------------------------------------------------------------- choosing the order
  #build(child: Plan, g: QueryGraph, options: MatchOptions): Plan {
    const start: State = { bound: new Set(g.known), links: new Set(), applied: new Set(), rows: Math.max(child.rows, 1), cost: 0, runs: new Map() }
    const steps: Step[] = []
    let state = start
    const est = new Estimator(this.#cc, g, options.hints ?? [], options.runs)
    est.settle(state)
    const size = g.nodes.length + g.links.length
    const base = est.preds(start)
    for (;;) {
      const choices = est.choices(state)
      if (choices.length === 0) break
      let best: Step | null = null, low = Infinity
      for (const c of choices) {
        // Follow the cheapest continuation of each first step, unless the pattern is so large that this takes too long.
        let s = est.after(state, c)
        if (size <= 14) {
          for (let next = est.cheapest(s); next !== null; next = est.cheapest(s)) s = next
        }
        const cost = s.cost + s.rows
        if (cost < low) {
          low = cost
          best = c
        }
      }
      steps.push(best!)
      state = est.after(state, best!)
    }
    if (steps.some((s) => s.k !== 'link')) this.#cc.estimated = true
    return this.#assemble(child, g, steps, base, options)
  }

  #assemble(child: Plan, g: QueryGraph, steps: Step[], first: Pred[], options: MatchOptions): Plan {
    let plan = child
    let rows = Math.max(child.rows, 1)
    const applied = new Set<Pred>()
    const bound = new Set(g.known)
    const paths = new Set(g.paths)
    const used: { slot: number; types: TypeFilter }[] = []
    const est = new Estimator(this.#cc, g, [])
    const filter = (preds: Pred[]): void => {
      const fresh = preds.filter((p) => !applied.has(p))
      for (const p of fresh) applied.add(p)
      if (fresh.length === 0) return
      for (const p of fresh) rows *= p.sel
      plan = new Filter(plan, and(fresh.map((p) => p.f))).explain(fresh.map((p) => p.text).join(' AND '), rows)
    }
    const settle = (): void => {
      for (const p of paths) {
        if (!bound.has(p.start) || !p.parts.every((s) => bound.has(s))) continue
        paths.delete(p)
        if (!bound.has(p.slot)) plan = new Project(plan, [{ slot: p.slot, f: pathOf(p.start, p.parts) }], true).explain('path', rows)
        bound.add(p.slot)
      }
      filter(est.ready(bound, applied))
    }
    if (g.checks.length > 0) {
      const slots = g.checks
      plan = new Filter(plan, (row) => slots.every((s) => asNode(row[s]) !== null)).explain('bound nodes are not null', rows)
    }
    filter(first)
    settle()
    for (const step of steps) {
      const others = (l: QLink): number[] => (options.repeatable ? [] : used.filter((u) => overlap(u.types, l.types)).map((u) => u.slot))
      if (step.k === 'node') {
        const { node, access } = step
        for (const p of access.covers) applied.add(p)
        rows *= access.rows
        if (access.hash) plan = new HashLookup(plan, node.slot, (ctx) => access.open([], ctx), access.hash.key, access.hash.probe)
        else {
          const scan = new Lookup<NodeRecord>(access.name, plan, node.slot, access.open)
          if (access.label !== undefined) scan.countOnly = { label: access.label }
          plan = scan
        }
        plan.explain(`${shown(node.name)}${access.details}`, rows)
        bound.add(node.slot)
      } else if (step.k === 'rels') {
        const { link, access } = step
        for (const p of access.covers) applied.add(p)
        rows *= access.rows
        const scan = new RelLookup(access.name, plan, {
          rel: link.slot, from: link.a.slot, to: link.b.slot, dir: link.dir, bound: [bound.has(link.a.slot), bound.has(link.b.slot)], find: access.open, others: others(link), types: link.types,
        })
        scan.countOnly = access.label !== undefined && link.dir !== 'both' && link.a !== link.b
        plan = scan.explain(`${access.details}`, rows)
        used.push(link)
        for (const s of [link.slot, link.a.slot, link.b.slot]) bound.add(s)
      } else {
        const { link, fromA, into } = step
        const from = fromA ? link.a : link.b, to = fromA ? link.b : link.a
        const dir = fromA ? link.dir : flip(link.dir)
        rows = est.linkRows(rows, link, fromA, into).rows
        const arrows = ({ out: ['-', '->'], in: ['<-', '-'], both: ['-', '-'] } as const)[dir]
        const range = link.kind === 'var' || link.kind === 'path' ? `*${link.min}..${link.max === Infinity ? '' : link.max}` : ''
        const text = `(${shown(from.name)})${arrows[0]}[${shown(link.name ?? '')}${link.types.names ? `:${link.types.names.join('|')}` : ''}${range}]${arrows[1]}(${shown(to.name)})`
        switch (link.kind) {
          case 'rel':
            plan = new Expand(plan, from.slot, link.slot, to.slot, dir, link.types, into, others(link))
            break
          case 'var':
            if (options.setOnly && link.name === null && !into && link.min <= 1 && g.links.length === 1 && g.paths.length === 0) {
              plan = new ReachExpand(plan, { from: from.slot, to: to.slot, dir, types: link.types, min: link.min as 0 | 1, max: link.max, test: link.test })
            } else {
              plan = new VarExpand(plan, { from: from.slot, rel: link.slot, to: to.slot, dir, types: link.types, min: link.min, max: link.max, into, others: others(link), test: link.test, reversed: !fromA })
            }
            break
          case 'known':
            plan = new KnownRels(plan, { rel: link.slot, list: link.list, from: link.a.slot, to: link.b.slot, dir: link.dir, bound: [bound.has(link.a.slot), bound.has(link.b.slot)], types: link.types, min: link.min, max: link.max, others: others(link) })
            break
          case 'path':
            plan = new PathSearch(plan, { ...link.program!(!fromA), from: from.slot, to: to.slot, into, others: others(link), repeatable: options.repeatable ?? false })
            break
          case 'shortest': {
            // Conditions on the path take part in the search: a longer path may pass where the shortest fails.
            const inside = g.preds.filter((p) => !applied.has(p) && (p.deps.has(link.slot) || p.deps.has(link.path)) && [...p.deps].every((d) => bound.has(d) || d === link.slot || d === link.path))
            for (const p of inside) applied.add(p)
            plan = new ShortestPath(plan, {
              from: link.a.slot, to: link.b.slot, rel: link.slot, path: link.path, dir: link.dir, types: link.types, min: link.min as 0 | 1, max: link.max, all: link.all, test: link.test,
              accept: inside.length > 0 ? and(inside.map((p) => p.f)) : null,
            })
            bound.add(link.path)
            break
          }
        }
        plan.explain(text, rows)
        used.push(link)
        for (const s of [link.slot, from.slot, to.slot]) bound.add(s)
        for (const s of g.inner.get(link) ?? []) bound.add(s)
      }
      settle()
    }
    return plan
  }
}
const shown = (name: string): string => name.trim()
function overlap(a: TypeFilter, b: TypeFilter): boolean {
  return a.names === null || b.names === null || a.names.some((n) => b.names!.includes(n))
}

// ---------------------------------------------------------------- the pattern as a graph

class QueryGraph {
  readonly nodes: QNode[] = []
  readonly links: QLink[] = []
  readonly preds: Pred[] = []
  readonly sargs: Sarg[] = []
  readonly paths: QPath[] = []
  /** Slots filled before the clause. */
  readonly known: Set<number>
  /** Nodes that were known before and may be null. */
  readonly checks: number[] = []
  /** Slots a link fills besides its own. */
  readonly inner = new Map<QLink, number[]>()
  readonly result: Scope
  readonly #ex: ExprCompiler
  readonly #cc: CompileContext
  readonly #outer: Scope
  /** Names of this clause, also hidden ones for elements without a name. */
  readonly #scope: Scope
  readonly #declared = new Map<string, 'node' | 'rel' | 'path' | 'group'>()
  readonly #byName = new Map<string, QNode>()

  constructor(ex: ExprCompiler, outer: Scope, patterns: readonly PathPattern[], where: Expr | null, options: MatchOptions) {
    this.#ex = ex
    this.#cc = ex.cc
    this.#outer = outer
    this.result = outer.copy()
    this.#scope = outer.copy()
    this.known = new Set([...outer.vars.values()].map((v) => v.slot))
    // Names first, so conditions can use variables from anywhere in the clause.
    const parts = patterns.map((p) => {
      const conditions: Expr[] = []
      const elements = p.selector || p.shortest ? p.elements : normalise(p.elements, conditions)
      return { p, elements: p.selector ? normalise(p.elements, conditions) : elements, conditions }
    })
    this.#splitReused(parts)
    for (const { p, elements } of parts) {
      if (p.name !== null) {
        if (this.#outer.get(p.name) || this.#declared.has(p.name)) throw nameTaken(p.name, p.pos, options.fixed)
        this.#declare(p.name, 'path', T.PATH)
      }
      for (const e of elements) this.#names(e, p.name)
    }
    const later: (() => void)[] = []
    for (const { p, elements, conditions } of parts) later.push(this.#pattern(p, elements, conditions))
    for (const f of later) f()
    for (const c of conjuncts(where)) this.condition(c)
  }

  /** A relationship variable used twice becomes two that must be equal, which only REPEATABLE ELEMENTS can satisfy. */
  #splitReused(parts: { elements: PatternElement[]; conditions: Expr[] }[]): void {
    const seen = new Set<string>()
    for (const { elements, conditions } of parts) {
      elements.forEach((e, i) => {
        if (e.k !== 'rel' || e.name === null) return
        if (!seen.has(e.name)) {
          seen.add(e.name)
          return
        }
        const name = `  again${this.#cc.slots}-${i}`
        elements[i] = { ...e, name }
        conditions.push({ k: 'bin', op: '=', l: { k: 'var', name: e.name, pos: e.at }, r: { k: 'var', name, pos: e.at }, pos: e.at })
      })
    }
  }
  #declare(name: string, kind: 'node' | 'rel' | 'path' | 'group', type: number, visible = true): number {
    this.#declared.set(name, kind)
    const v = this.#cc.declare(this.#scope, name, type)
    if (visible) this.result.vars.set(name, v)
    return v.slot
  }
  #conflict(name: string, was: string, expected: string, pos: number): Error {
    return syntaxError(`Type mismatch: ${name} defined with conflicting type ${was} (expected ${expected})`, { offset: pos, line: 0, column: 0 }, 'VariableTypeConflict')
  }
  #names(e: PatternElement, path: string | null): void {
    if (e.k === 'node') {
      if (e.name === null) return
      const before = this.#outer.get(e.name)
      if (before) {
        if ((before.type & T.NODE) === 0 && before.type !== T.NULL) throw this.#conflict(e.name, typeNames(before.type & ~T.NULL), 'Node', e.at)
        return
      }
      const kind = this.#declared.get(e.name)
      if (kind === 'path') throw e.name === path ? failAt(e.at, `Variable \`${e.name}\` already declared`, 'VariableAlreadyBound') : this.#conflict(e.name, 'Path', 'Node', e.at)
      if (kind && kind !== 'node') throw this.#conflict(e.name, kind === 'group' ? 'List<T>' : 'Relationship', 'Node', e.at)
      if (!kind) this.#declare(e.name, 'node', T.NODE)
    } else if (e.k === 'rel') {
      if (e.name === null) return
      const list = e.length !== null || e.quantifier !== null
      const before = this.#outer.get(e.name)
      if (before) {
        const want = list ? T.LIST : T.REL
        if ((before.type & want) === 0 && before.type !== T.NULL) throw this.#conflict(e.name, typeNames(before.type & ~T.NULL), list ? 'List<Relationship>' : 'Relationship', e.at)
        if (this.#declared.has(e.name)) throw this.#twice(e.name, e.at)
        this.#declared.set(e.name, 'rel')
        return
      }
      const kind = this.#declared.get(e.name)
      if (kind === 'path') throw e.name === path ? failAt(e.at, `Variable \`${e.name}\` already declared`, 'VariableAlreadyBound') : this.#conflict(e.name, 'Path', list ? 'List<Relationship>' : 'Relationship', e.at)
      if (kind === 'node') throw this.#conflict(e.name, 'Node', list ? 'List<Relationship>' : 'Relationship', e.at)
      if (kind) throw this.#twice(e.name, e.at)
      this.#declare(e.name, 'rel', list ? T.LIST : T.REL)
    } else {
      for (const x of e.elements) {
        if (x.k === 'group' || x.name === null) continue
        if (x.k === 'rel' && this.#declared.has(x.name)) throw this.#twice(x.name, x.at)
        if (this.#outer.get(x.name) || (this.#declared.has(x.name) && this.#declared.get(x.name) !== 'group')) throw failAt(x.at, `The variable \`${x.name}\` occurs both inside and outside a quantified path pattern and needs to be renamed.`, 'VariableAlreadyBound')
        if (!this.#declared.has(x.name)) this.#declare(x.name, 'group', T.LIST)
      }
    }
  }
  #twice(name: string, pos: number): Error {
    return failAt(pos, `Cannot use the same relationship variable '${name}' for multiple relationships`, 'RelationshipUniquenessViolation')
  }

  // ---------------------------------------------------------------- conditions
  /** Adds one condition that must hold. */
  condition(e: Expr, scope = this.#scope): void {
    const deps = this.#deps(e, scope)
    const f = this.#ex.predicate(e, scope)
    const pred: Pred = { deps, f, sel: selectivity(e), label: null, text: describeExpr(e, this.#cc.text) }
    if (e.k === 'labels' && e.expr.k === 'var') {
      const slot = scope.get(e.expr.name)?.slot ?? -1
      if (e.label.k === 'name') {
        const node = this.nodes.find((n) => n.slot === slot)
        if (node) {
          node.labels.push(e.label.name)
          pred.label = { slot, name: e.label.name }
          const n = Math.max(this.#cc.graph.nodes.size, 1)
          pred.sel = Math.min(1, Math.max(this.#cc.graph.labelCount(this.#cc.graph.labels.id(e.label.name)), 0.5) / n)
        }
      }
    }
    this.preds.push(pred)
    for (const s of this.#sargsOf(e, scope, pred)) this.sargs.push(s)
  }
  #deps(e: unknown, scope: Scope): Set<number> {
    const out = new Set<number>()
    for (const name of namesIn(e)) {
      const v = scope.get(name)
      if (v && !this.known.has(v.slot)) out.add(v.slot)
    }
    return out
  }
  #sargsOf(e: Expr, scope: Scope, pred: Pred): Sarg[] {
    const target = (x: Expr): { slot: number; key: string | null } | null => {
      if (x.k === 'prop' && x.expr.k === 'var') {
        const v = scope.get(x.expr.name)
        return v && (v.type & (T.NODE | T.REL)) !== 0 ? { slot: v.slot, key: x.key } : null
      }
      if (x.k === 'fn' && x.args.length === 1 && x.args[0]!.k === 'var') {
        const name = x.name.toLowerCase()
        const v = scope.get(x.args[0]!.name)
        if (v && name === 'id') return { slot: v.slot, key: null }
        if (v && name === 'elementid') return { slot: v.slot, key: '' }
      }
      return null
    }
    const make = (at: { slot: number; key: string | null }, op: SargOp, values: Expr[], size = 1): Sarg[] => {
      const deps = new Set<number>()
      for (const v of values) for (const d of this.#deps(v, scope)) deps.add(d)
      if (deps.has(at.slot) || this.known.has(at.slot)) return []
      return [{ ...at, op, values: values.map((v) => this.#ex.compile(v, scope).f), deps, varies: values.some((v) => [...namesIn(v)].some((n) => scope.get(n))), pred, size }]
    }
    switch (e.k) {
      case 'bin': {
        const l = target(e.l), r = target(e.r)
        switch (e.op) {
          case '=': return [...(l ? make(l, '=', [e.r]) : []), ...(r ? make(r, '=', [e.l]) : [])]
          case '<': case '<=': case '>': case '>=': {
            const flipped = ({ '<': '>', '<=': '>=', '>': '<', '>=': '<=' } as const)[e.op]
            const near = (x: Expr, limit: Expr, ok: boolean): Sarg[] => {
              if (!ok || x.k !== 'fn' || !['point.distance', 'distance'].includes(x.name.toLowerCase()) || x.args.length !== 2) return []
              const a = target(x.args[0]!), b = target(x.args[1]!)
              return a?.key ? make(a, 'near', [x.args[1]!, limit]) : b?.key ? make(b, 'near', [x.args[0]!, limit]) : []
            }
            return [...(l?.key ? make(l, e.op, [e.r]) : []), ...(r?.key ? make(r, flipped, [e.l]) : []), ...near(e.l, e.r, e.op[0] === '<'), ...near(e.r, e.l, e.op[0] === '>')]
          }
          case 'startsWith': case 'endsWith': case 'contains': return l?.key ? make(l, e.op, [e.r]) : []
          case 'in': return l ? make(l, 'in', [e.r], e.r.k === 'list' ? e.r.items.length : 10) : []
        }
        return []
      }
      case 'isNull': {
        const at = target(e.expr)
        return e.not && at?.key ? make(at, 'exists', []) : []
      }
      case 'fn':
        if (e.name.toLowerCase() === 'point.withinbbox' && e.args.length === 3) {
          const at = target(e.args[0]!)
          return at?.key ? make(at, 'box', [e.args[1]!, e.args[2]!]) : []
        }
        return []
      case 'or': {
        // `n.x = 1 OR n.x = 2` can use an index like `n.x IN [1, 2]`.
        const ats = e.items.map((i) => (i.k === 'bin' && i.op === '=' ? target(i.l) : null))
        const first = ats[0]
        if (!first || !ats.every((a) => a && a.slot === first.slot && a.key === first.key)) return []
        return make(first, 'in', [{ k: 'list', items: e.items.map((i) => (i as Extract<Expr, { k: 'bin' }>).r), pos: e.pos }], e.items.length)
      }
    }
    return []
  }

  // ---------------------------------------------------------------- elements
  #node(e: Extract<PatternElement, { k: 'node' }>): QNode {
    const name = e.name ?? this.#hidden(e, T.NODE)
    let node = this.#byName.get(name)
    if (!node) {
      const { slot, type } = this.#scope.get(name)!
      node = { slot, name, labels: [] }
      this.#byName.set(name, node)
      this.nodes.push(node)
      if (this.known.has(slot) && type !== T.NODE) this.checks.push(slot)
    }
    return node
  }
  readonly #hiddenNames = new Map<PatternElement, string>()
  #hidden(e: PatternElement, type: number): string {
    let name = this.#hiddenNames.get(e)
    if (name === undefined) {
      name = `  ${e.k === 'node' ? 'n' : 'r'}${this.#cc.slots}`
      this.#hiddenNames.set(e, name)
      this.#declare(name, e.k === 'node' ? 'node' : 'rel', type, false)
    }
    return name
  }
  /** Conditions written inside `( )` or `[ ]`. */
  #inside(e: Exclude<PatternElement, { k: 'group' }>, name: string): Expr[] {
    const self: Expr = { k: 'var', name, pos: e.pos }
    const out: Expr[] = []
    const labels = e.k === 'node' ? e.labels : e.types && simpleTypes(e.types) === null ? e.types : null
    const split = (l: LabelExpr): void => {
      if (l.k === 'and') {
        split(l.l)
        split(l.r)
      } else out.push({ k: 'labels', expr: self, label: l, pos: e.pos })
    }
    if (labels) split(labels)
    out.push(...this.#props(e, self))
    conjuncts(e.where, out)
    return out
  }
  #props(e: Exclude<PatternElement, { k: 'group' }>, self: Expr): Expr[] {
    if (!e.props) return []
    if (e.props.k === 'param') throw failAt(e.props.pos, 'Parameter maps cannot be used in `MATCH` patterns (use a literal map instead, e.g. `{id: $param.id}`)', 'InvalidParameterUse')
    if (e.props.k !== 'map') throw failAt(e.props.pos, 'Properties of a pattern must be given as a literal map')
    return e.props.entries.map(([key, value]) => ({ k: 'bin', op: '=', l: { k: 'prop', expr: self, key, pos: value.pos }, r: value, pos: value.pos }))
  }

  /** Adds a pattern. Returns what must wait until all patterns are added. */
  #pattern(p: PathPattern, elements: PatternElement[], conditions: Expr[]): () => void {
    const later: (() => void)[] = []
    const pathSlot = p.name === null ? -1 : this.#scope.get(p.name)!.slot
    const nodeAt = (i: number): QNode => {
      const e = elements[i] as Extract<PatternElement, { k: 'node' }>
      const known = this.#byName.has(e.name ?? this.#hiddenNames.get(e) ?? '')
      void known
      const n = this.#node(e)
      if (e.labels || e.props || e.where) later.push(() => this.#inside(e, n.name).forEach((c) => this.condition(c)))
      return n
    }
    if (p.shortest) {
      const a = nodeAt(0), b = nodeAt(2)
      const rel = elements[1] as RelPattern
      if (rel.where) throw failAt(rel.where.pos, 'Relationship pattern predicates are not supported inside shortestPath')
      const min = rel.length?.min ?? 1
      if (min > 1) throw failAt(rel.pos, `${p.shortest === 'all' ? 'allShortestPaths' : 'shortestPath'}(...) does not support a minimal length different from 0 or 1`)
      const link = this.#link('shortest', a, b, rel)
      link.min = min
      link.max = rel.length?.max ?? 1
      link.all = p.shortest === 'all'
      link.path = pathSlot >= 0 ? pathSlot : this.#cc.slot()
      later.push(() => (link.test = this.#relTest(rel, link)))
      if (rel.length === null && rel.name !== null) {
        // A single relationship is bound as such, not as a list.
        const slot = link.slot
        link.slot = this.#cc.slot()
        this.paths.push({ slot, start: a.slot, parts: [link.slot] })
      }
    } else if (p.selector) {
      this.#selected(p, elements, nodeAt(0), elements.length > 1 ? nodeAt(elements.length - 1) : null, pathSlot, later)
    } else {
      const parts: number[] = []
      let left = nodeAt(0)
      const start = left.slot
      for (let i = 1; i < elements.length; i += 2) {
        const e = elements[i]!
        const right = nodeAt(i + 1)
        if (e.k === 'rel' && e.quantifier === null) {
          const before = e.name === null ? undefined : this.#outer.get(e.name)
          const link = this.#link(before ? 'known' : e.length ? 'var' : 'rel', left, right, e)
          link.list = e.length !== null
          if (e.length) {
            if (e.where) throw failAt(e.where.pos, 'Relationship pattern predicates are not supported for variable-length relationships.')
            link.min = e.length.min
            link.max = e.length.max
            if (before) later.push(() => this.#listTest(e, link))
            else later.push(() => (link.test = this.#relTest(e, link)))
          } else later.push(() => this.#inside(e, link.name ?? this.#hiddenNames.get(e)!).forEach((c) => this.condition(c)))
          parts.push(link.slot)
        } else {
          const group = e.k === 'rel' ? asGroup(e) : (e as Extract<PatternElement, { k: 'group' }>)
          const link = this.#link('path', left, right, null)
          link.min = group.min
          link.max = group.max
          later.push(() => this.#program(link, [group], null, null))
          parts.push(link.slot)
        }
        left = right
      }
      if (p.name !== null) this.paths.push({ slot: pathSlot, start, parts })
    }
    if (p.where && !p.selector) conjuncts(p.where, conditions)
    later.push(() => conditions.forEach((c) => this.condition(c)))
    return () => later.forEach((f) => f())
  }

  #link(kind: LinkKind, a: QNode, b: QNode, e: RelPattern | null): QLink {
    const name = e?.name ?? null
    let slot: number
    if (e === null) slot = this.#cc.slot()
    else if (name !== null) slot = this.#scope.get(name)!.slot
    else slot = this.#scope.get(this.#hidden(e, e.length ? T.LIST : T.REL))!.slot
    const link: QLink = {
      kind, a, b, slot, name, dir: e?.dir ?? 'both', types: new TypeFilter(e?.types ? simpleTypes(e.types) : null), min: 1, max: 1, test: null, deps: new Set(), list: false, program: null, path: -1, all: false,
    }
    this.links.push(link)
    return link
  }
  /** Test for each relationship of a variable length pattern. */
  #relTest(e: RelPattern, link: QLink): RelTest | null {
    const scope = this.#scope.copy()
    const { slot, name } = this.#cc.declare(scope, `  each${this.#cc.slots}`, T.REL)
    const parts = this.#inside({ ...e, where: null }, name)
    if (parts.length === 0) return null
    for (const d of this.#deps(e.props, this.#scope)) link.deps.add(d)
    const f = and(parts.map((x) => this.#ex.predicate(x, scope)))
    return (r, row, ctx) => {
      row[slot] = r
      return f(row, ctx) === true
    }
  }
  /** The same for relationships that were known before. */
  #listTest(e: RelPattern, link: QLink): void {
    const test = this.#relTest(e, link)
    if (!test) return
    const { slot } = link
    this.preds.push({ deps: new Set([link.a.slot, link.b.slot].filter((s) => !this.known.has(s))), f: (row, ctx) => (row[slot] as RelRecord[]).every((r) => test(r, row, ctx)), sel: 0.5, label: null, text: 'relationship properties' })
  }

  /** A pattern with a selector is searched as a whole. */
  #selected(p: PathPattern, elements: PatternElement[], first: QNode, last: QNode | null, pathSlot: number, later: (() => void)[]): void {
    if (last === null) {
      if (pathSlot >= 0) this.paths.push({ slot: pathSlot, start: first.slot, parts: [] })
      if (p.where) later.push(() => conjuncts(p.where).forEach((c) => this.condition(c)))
      return
    }
    const link = this.#link('path', first, last, null)
    link.max = Infinity
    const inner = elements.slice(1, -1).map((e) => (e.k === 'rel' && (e.quantifier || e.length) ? asGroup(e) : e))
    if (pathSlot >= 0) this.paths.push({ slot: pathSlot, start: first.slot, parts: [link.slot] })
    later.push(() => this.#program(link, inner, p.selector, p.where))
  }

  /** Prepares the steps for repeated parts and selected paths. */
  #program(link: QLink, elements: PatternElement[], selector: PathPattern['selector'], where: Expr | null): void {
    const scope = this.#scope.copy()
    const groups: { slot: number; list: number }[] = []
    const extra: number[] = []
    const info = new Map<PatternElement, { slot: number; bound: boolean; test: Fn | null }>()
    const add = (e: PatternElement, at: Scope, inGroup: boolean): void => {
      if (e.k === 'group') {
        const inner = at.copy()
        for (const x of e.elements) {
          if (x.k === 'group' || x.name === null || inner.vars.get(x.name) !== at.vars.get(x.name)) continue
          const list = at.get(x.name)!.slot
          const { slot } = this.#cc.declare(inner, x.name, x.k === 'node' ? T.NODE : T.REL)
          groups.push({ slot, list })
          extra.push(list)
        }
        for (const x of e.elements) add(x, inner, true)
        info.set(e, { slot: -1, bound: false, test: e.where ? this.#ex.predicate(e.where, inner) : null })
        return
      }
      const name = e.name ?? `  p${this.#cc.slots}`
      const parts = this.#inside(e, name)
      let slot = -1, bound = false
      if (e.name !== null) {
        slot = at.get(e.name)!.slot
        bound = this.known.has(slot)
        if (!inGroup) extra.push(slot)
      } else if (parts.length > 0) slot = this.#cc.declare(at, name, e.k === 'node' ? T.NODE : T.REL).slot
      info.set(e, { slot, bound, test: parts.length > 0 ? and(parts.map((x) => this.#ex.predicate(x, at))) : null })
    }
    for (const e of elements) add(e, scope, false)
    const own = new Set([...extra, link.slot])
    for (const d of this.#deps([elements.map((e) => ({ ...e })), where], this.#scope)) if (!own.has(d) && d !== link.a.slot && d !== link.b.slot) link.deps.add(d)
    this.inner.set(link, extra)
    const accept = where ? this.#ex.predicate(where, scope) : null
    const count = selector && typeof selector.count !== 'number' ? this.#ex.typed(selector.count, scope, T.INT) : null
    const select = selector ? { k: selector.k, count: count ? positive(count) : () => selector.count } : null
    link.program = (reversed) => {
      const steps: PathStep[] = []
      const emit = (e: PatternElement, inGroup: boolean): void => {
        const { slot, bound, test } = info.get(e)!
        if (e.k === 'node') {
          if (slot >= 0 || test) steps.push({ k: 'node', slot, bound, test, inGroup })
        } else if (e.k === 'rel') {
          steps.push({ k: 'rel', slot, dir: reversed ? flip(e.dir) : e.dir, types: new TypeFilter(e.types ? simpleTypes(e.types) : null), test, inGroup })
        } else {
          const at = steps.length
          const open: PathStep = { k: 'open', min: e.min, max: e.max, end: 0 }
          steps.push(open)
          for (const x of reversed ? e.elements.toReversed() : e.elements) emit(x, true)
          open.end = steps.length
          steps.push({ k: 'close', start: at, test })
        }
      }
      for (const e of reversed ? elements.toReversed() : elements) emit(e, false)
      return { steps, rels: link.slot, groups, reversed, repeatable: false, selector: select, accept }
    }
  }
}
function positive(f: Fn): Fn {
  return (row, ctx) => {
    const v = f(row, ctx)
    if (!isInt(v) || v < 1) throw failAt(0, 'The path count needs to be greater than 0.')
    return Number(v)
  }
}
function asGroup(e: RelPattern): Extract<PatternElement, { k: 'group' }> {
  const { min, max } = (e.quantifier ?? e.length)!
  const blank = (): PatternElement => ({ k: 'node', name: null, labels: null, props: null, where: null, pos: e.pos, at: e.pos })
  return { k: 'group', elements: [blank(), { ...e, quantifier: null, length: null }, blank()], where: null, min, max, pos: e.pos }
}
/** Names when the expression is just `A|B|C`, otherwise `null`. */
function simpleTypes(e: LabelExpr): string[] | null {
  if (e.k === 'name') return [e.name]
  if (e.k !== 'or') return null
  const l = simpleTypes(e.l), r = simpleTypes(e.r)
  return l && r ? [...new Set([...l, ...r])] : null
}
export { simpleTypes }

function selectivity(e: Expr): number {
  switch (e.k) {
    case 'bin':
      switch (e.op) {
        case '=': return 0.1
        case 'in': return 0.2
        case '<>': return 0.9
        case '<': case '>': case '<=': case '>=': return 0.3
        case 'startsWith': case 'contains': case 'endsWith': case '=~': return 0.1
      }
      return 0.5
    case 'isNull': return e.not ? 0.8 : 0.2
    case 'not': return 1 - selectivity(e.expr) * 0.9
    case 'or': return Math.min(1, e.items.reduce((s, x) => s + selectivity(x), 0))
  }
  return 0.5
}
function describeExpr(e: Expr, text: string): string {
  if (e.k === 'bin') return `${describeExpr(e.l, text)} ${({ in: 'IN', startsWith: 'STARTS WITH', endsWith: 'ENDS WITH', contains: 'CONTAINS' } as Record<string, string>)[e.op] ?? e.op} ${describeExpr(e.r, text)}`
  if (e.k === 'prop') return `${describeExpr(e.expr, text)}.${e.key}`
  if (e.k === 'var') return shown(e.name)
  if (e.k === 'param') return `$${e.name}`
  if (e.k === 'lit') return typeof e.value === 'string' ? JSON.stringify(e.value) : String(e.value)
  if (e.k === 'labels' && e.label.k === 'name') return `${describeExpr(e.expr, text)}:${e.label.name}`
  if (e.k === 'fn') return `${e.name}(${e.args.map((a) => describeExpr(a, text)).join(', ')})`
  if (e.k === 'isNull') return `${describeExpr(e.expr, text)} IS ${e.not ? 'NOT ' : ''}NULL`
  if (e.k === 'not') return `NOT ${describeExpr(e.expr, text)}`
  if (e.k === 'and' || e.k === 'or') return `(${e.items.map((x) => describeExpr(x, text)).join(e.k === 'and' ? ' AND ' : ' OR ')})`
  if (e.k === 'list') return `[${e.items.map((x) => describeExpr(x, text)).join(', ')}]`
  return `<${e.k}>`
}

// ---------------------------------------------------------------- estimates

class Estimator {
  readonly #cc: CompileContext
  readonly #g: QueryGraph
  readonly #hints: readonly Hint[]
  readonly #degrees = new Map<string, number>()
  readonly #runs: number
  constructor(cc: CompileContext, g: QueryGraph, hints: readonly Hint[], runs = 1) {
    this.#runs = Math.max(runs, 1)
    this.#cc = cc
    this.#g = g
    this.#hints = hints
  }
  /** Conditions that need nothing from this clause. */
  preds(s: State): Pred[] {
    return this.#g.preds.filter((p) => s.applied.has(p))
  }
  ready(bound: ReadonlySet<number>, applied: ReadonlySet<Pred>): Pred[] {
    return this.#g.preds.filter((p) => !applied.has(p) && [...p.deps].every((d) => bound.has(d)))
  }
  settle(s: State): void {
    for (const p of this.#g.paths) if (s.bound.has(p.start) && p.parts.every((x) => s.bound.has(x))) s.bound.add(p.slot)
    for (const p of this.ready(s.bound, s.applied)) {
      s.applied.add(p)
      s.rows *= p.sel
    }
  }

  choices(s: State): Step[] {
    const out: Step[] = []
    for (const link of this.#g.links) {
      if (s.links.has(link) || ![...link.deps].every((d) => s.bound.has(d))) continue
      const a = s.bound.has(link.a.slot), b = s.bound.has(link.b.slot)
      if (link.kind === 'known') out.push({ k: 'link', link, fromA: true, into: a && b })
      else if (link.kind === 'shortest') {
        if (a && b) out.push({ k: 'link', link, fromA: true, into: true })
      } else {
        if (a) out.push({ k: 'link', link, fromA: true, into: b })
        if (b && (!a || link.kind === 'path')) out.push({ k: 'link', link, fromA: false, into: a })
        if (link.kind === 'rel') for (const access of this.#relAccess(link, s.bound, !a && !b)) out.push({ k: 'rels', link, access })
      }
    }
    for (const node of this.#g.nodes) {
      if (s.bound.has(node.slot)) continue
      const all = this.#nodeAccess(node, s.bound, s.rows)
      const low = Math.min(...all.map((x) => x.rows * s.rows + x.work * s.rows + x.fixed))
      out.push({ k: 'node', node, access: all.find((x) => x.rows * s.rows + x.work * s.rows + x.fixed === low)! })
    }
    return out
  }
  cheapest(s: State): State | null {
    let best: State | null = null
    for (const c of this.choices(s)) {
      const n = this.after(s, c)
      if (best === null || n.cost + n.rows < best.cost + best.rows) best = n
    }
    return best
  }
  after(s: State, step: Step): State {
    const n: State = { bound: new Set(s.bound), links: new Set(s.links), applied: new Set(s.applied), rows: s.rows, cost: s.cost, runs: new Map(s.runs) }
    if (step.k === 'node') {
      n.bound.add(step.node.slot)
      n.cost += step.access.fixed + step.access.work * s.rows
      n.rows *= step.access.rows
      for (const p of step.access.covers) n.applied.add(p)
    } else if (step.k === 'rels') {
      const { link, access } = step
      n.links.add(link)
      const bound = Number(s.bound.has(link.a.slot)) + Number(s.bound.has(link.b.slot))
      n.cost += access.work * s.rows
      n.rows *= access.rows / Math.max(this.#cc.graph.nodes.size, 1) ** bound
      for (const p of access.covers) n.applied.add(p)
      for (const x of [link.slot, link.a.slot, link.b.slot]) n.bound.add(x)
    } else {
      const { link } = step
      n.links.add(link)
      const { rows, work } = this.linkRows(s.rows, link, step.fromA, step.into)
      n.rows = rows
      n.cost += work
      if (link.kind === 'rel' && step.into) {
        // Rows that share a node read its relationships once.
        const once = (x: QNode, dir: Dir): number => Math.min(s.runs.get(x.slot) ?? s.rows, s.rows) * 1.5 * (1 + this.#degree(x, dir, link.types))
        n.cost += Math.min(0, s.rows + Math.min(once(link.a, link.dir), once(link.b, flip(link.dir))) - work)
      }
      for (const x of [link.slot, link.a.slot, link.b.slot, ...(link.path >= 0 ? [link.path] : []), ...(this.#g.inner.get(link) ?? [])]) n.bound.add(x)
    }
    this.settle(n)
    for (const x of n.bound) if (!s.bound.has(x)) n.runs.set(x, n.rows)
    return n
  }
  linkRows(rows: number, link: QLink, fromA: boolean, into: boolean): { rows: number; work: number } {
    const nodes = Math.max(this.#cc.graph.nodes.size, 1)
    const from = fromA ? link.a : link.b, to = fromA ? link.b : link.a
    const dir = fromA ? link.dir : flip(link.dir)
    const deg = this.#degree(from, dir, link.types)
    switch (link.kind) {
      case 'known': return { rows, work: rows }
      case 'shortest': return { rows, work: rows * Math.min(nodes, 1 + deg ** 3) }
      case 'rel': {
        const back = into ? Math.min(deg, this.#degree(to, flip(dir), link.types)) : deg
        return into ? { rows: rows * Math.min(1, deg / nodes), work: rows * (1 + back) } : { rows: rows * deg, work: rows * (1 + deg) }
      }
      default: {
        let sum = 0, total = 0
        const far = Math.min(link.max, Math.max(link.min, 1) + 4)
        for (let i = 0, n = 1; i <= far; i++, n *= Math.max(deg, 0.01)) {
          total += n
          if (i >= link.min) sum += n
        }
        const cap = Math.max(nodes * 10, 1)
        return { rows: rows * Math.min(into ? sum / nodes : sum, cap), work: rows * Math.min(total, cap) }
      }
    }
  }
  /** Average number of relationships, from a sample of the nodes the pattern allows. */
  #degree(node: QNode, dir: Dir, types: TypeFilter): number {
    const { graph } = this.#cc
    const label = this.#smallest(node)
    const key = `${label}|${dir}|${types.names?.join('|') ?? ''}`
    let d = this.#degrees.get(key)
    if (d === undefined) {
      const ids = types.ids(graph)
      let seen = 0, sum = 0
      const count = (n: NodeRecord): void => {
        seen++
        if (dir !== 'in') for (const l of n.outs ?? []) if (ids === null || ids.includes(l.type)) sum += l.live
        if (dir !== 'out') for (const l of n.ins ?? []) if (ids === null || ids.includes(l.type)) sum += l.live
      }
      const id = label === null ? -1 : graph.labels.id(label)
      const total = graph.nextNodeId
      for (let i = 0; i < 64 && total > 0; i++) {
        const n = graph.nodes.get(Math.floor(((i * 0.6180339887) % 1) * total))
        if (n && (label === null || n.labels.has(id))) count(n)
      }
      if (seen < 16 && label !== null && id >= 0) {
        const bits = graph.byLabel[id]
        for (let i = 0; bits && i < Math.min(total, 100_000) && seen < 48; i++) {
          if (!bits.has(i)) continue
          const n = graph.nodes.get(i)
          if (n) count(n)
        }
      }
      d = seen === 0 ? 1 : Math.max(sum / seen, 0.01)
      this.#degrees.set(key, d)
    }
    return d
  }
  #smallest(node: QNode): string | null {
    const { graph } = this.#cc
    let best: string | null = null, low = Infinity
    for (const l of node.labels) {
      const n = graph.labelCount(graph.labels.id(l))
      if (n < low) {
        low = n
        best = l
      }
    }
    return best
  }

  // ---------------------------------------------------------------- ways to find nodes and relationships
  #usable(slot: number, bound: ReadonlySet<number>): Sarg[] {
    return this.#g.sargs.filter((s) => s.slot === slot && [...s.deps].every((d) => bound.has(d)))
  }
  #nodeAccess(node: QNode, bound: ReadonlySet<number>, rows: number): Access<NodeRecord>[] {
    const { graph } = this.#cc
    const sargs = this.#usable(node.slot, bound)
    const out: Access<NodeRecord>[] = []
    const byId = idAccess<NodeRecord>(sargs, 4, (tx, id) => tx.node(id), 'NodeByIdSeek')
    if (byId) return [byId]
    const hint = this.#hints.find((h) => h.name === node.name && h.k !== 'join')
    for (const label of new Set(node.labels)) {
      const id = graph.labels.id(label)
      if (id < 0) continue
      const covers = this.#g.preds.filter((p) => p.label?.slot === node.slot && p.label.name === label)
      for (const index of graph.indexesOn('NODE', id)) {
        if (hint?.k === 'index' && (hint.label !== label || hint.props.join() !== index.def.props.join())) continue
        if (hint?.k === 'scan') continue
        const a = indexAccess<NodeRecord>(index, sargs, 'Node')
        if (a) {
          if (index.def.tokens.length === 1) for (const p of covers) a.covers.add(p)
          out.push(a)
        }
      }
    }
    if (hint?.k === 'index' && out.length > 0) return out
    const label = hint?.k === 'scan' && hint.label ? hint.label : this.#smallest(node)
    const total = Math.max(label === null ? graph.nodes.size : graph.labelCount(graph.labels.id(label)), 0)
    const scan: Access<NodeRecord> = label === null
      ? { name: 'AllNodesScan', details: '', rows: Math.max(total, 1), work: total + 1, fixed: 0, covers: new Set(), open: (_, ctx) => ctx.tx.allNodes(), label: null }
      : {
          name: 'NodeByLabelScan', details: `:${label}`, rows: Math.max(total, 0.5), work: total + 1, fixed: 0, label,
          covers: new Set(this.#g.preds.filter((p) => p.label?.slot === node.slot && p.label.name === label)),
          open: (_, ctx) => {
            const id = ctx.tx.graph.labels.id(label)
            return id < 0 ? null : ctx.tx.nodesByLabel(id)
          },
        }
    out.push(scan)
    const join = sargs.find((s) => s.op === '=' && s.key && s.varies)
    if (join && rows * this.#runs > 1) {
      out.push({ ...scan, rows: Math.max(scan.rows * 0.1, 0.5), work: 1, fixed: (total * 2) / this.#runs, hash: { key: join.key!, probe: join.values[0]! } })
    }
    return out
  }
  #relAccess(link: QLink, bound: ReadonlySet<number>, free: boolean): Access<RelRecord>[] {
    const { graph } = this.#cc
    const sargs = this.#usable(link.slot, bound)
    const byId = idAccess<RelRecord>(sargs, 5, (tx, id) => tx.rel(id), 'RelationshipByIdSeek')
    if (byId) return [byId]
    const out: Access<RelRecord>[] = []
    const names = link.types.names
    if (names?.length === 1) {
      const id = graph.types.id(names[0]!)
      if (id >= 0) {
        for (const index of graph.indexesOn('RELATIONSHIP', id)) {
          const a = indexAccess<RelRecord>(index, sargs, 'Relationship')
          if (a) out.push(a)
        }
      }
    }
    if (!free) return out
    const total = names === null ? graph.rels.size : names.reduce((s, n) => s + graph.typeCount(graph.types.id(n)), 0)
    const factor = link.dir === 'both' ? 2 : 1
    out.push({
      name: `${link.dir === 'both' ? 'Undirected' : 'Directed'}${names === null ? 'AllRelationshipsScan' : 'RelationshipTypeScan'}`,
      details: `(${shown(link.a.name)})${link.dir === 'in' ? '<-' : '-'}[${shown(link.name ?? '')}${names ? `:${names.join('|')}` : ''}]${link.dir === 'out' ? '->' : '-'}(${shown(link.b.name)})`,
      rows: Math.max(total * factor, 0.5), work: total + 1, fixed: 0, covers: new Set(), label: null,
      open: (_, ctx) => {
        const ids = link.types.ids(ctx.tx.graph)
        if (ids === null) return ctx.tx.allRels()
        return ids.length === 0 ? null : ids.length === 1 ? ctx.tx.relsByType(ids[0]!) : chain(ids.map((i) => ctx.tx.relsByType(i)))
      },
    })
    return out
  }
}

function chain<R>(cursors: Cursor<R>[]): Cursor<R> {
  let i = 0
  return {
    next() {
      while (i < cursors.length) {
        const r = cursors[i]!.next()
        if (r !== null) return r
        i++
      }
      return null
    },
  }
}

function idAccess<R extends Rec>(sargs: Sarg[], kind: 4 | 5, get: (tx: Transaction, id: number) => R | null, name: string): Access<R> | null {
  const s = sargs.find((x) => (x.key === null || x.key === '') && (x.op === '=' || x.op === 'in'))
  if (!s) return null
  const value = s.values[0]!
  return {
    name, details: s.key === '' ? ' elementId' : ' id', rows: s.size, work: s.size, fixed: 0, covers: new Set(),
    open: (row, ctx) => {
      const v = value(row, ctx)
      const list = s.op === 'in' ? (Array.isArray(v) ? v : []) : [v]
      const ids = new Set<number>()
      for (const x of list) {
        if (s.key === '') {
          if (typeof x === 'string') ids.add(parseElementId(ctx, x, kind))
        } else if (isNumber(x)) ids.add(toDouble(x))
      }
      const found: R[] = []
      for (const id of ids) {
        const r = Number.isInteger(id) && id >= 0 ? get(ctx.tx, id) : null
        if (r) found.push(r)
      }
      return listCursor(found)
    },
  }
}

/** TEXT and POINT omit other property types. Equality can still match those values.
 * The regular filter checks the property after a label or relationship type scan. */
function fallbackEqual<R extends Rec>(tx: Transaction, index: SchemaIndex, value: unknown): Cursor<R> | null {
  if (value === null) return null
  const { entity, props } = index.def
  const token = index.tokenIds[0]!
  const kind = typeof value === 'string' ? 'TEXT' : value instanceof Point ? 'POINT' : 'RANGE'
  for (const other of tx.graph.indexesOn(entity, token)) {
    const def = other.def
    if (!other.online || def.props.length !== 1 || def.props[0] !== props[0]) continue
    if (def.kind === 'RANGE' || def.kind === kind) return seekEqual<R>(tx, other, [value])
  }
  return (entity === 'NODE' ? tx.nodesByLabel(token) : tx.relsByType(token)) as Cursor<R>
}

/** Uses an index when the conditions rule out records it does not hold. */
function indexAccess<R extends Rec>(index: SchemaIndex, sargs: Sarg[], what: 'Node' | 'Relationship'): Access<R> | null {
  if (!index.online) return null
  const { props, kind, name } = index.def
  const on = (key: string): Sarg[] => sargs.filter((s) => s.key === key)
  const base = { fixed: 0, covers: new Set<Pred>() }
  const label = (ops: string): string => ` ${kind} INDEX ${name}(${props.join(', ')}) ${ops}`
  if (kind === 'TEXT') {
    const data = index.data as TextData
    const s = on(props[0]!).find((x) => ['=', 'startsWith', 'contains', 'endsWith'].includes(x.op))
    if (!s) return null
    const f = s.values[0]!
    const rows = s.op === '=' ? 1.5 : Math.max(data.size * 0.05, 1)
    return {
      ...base, name: `${what}IndexSeek`, details: label(s.op), rows, work: rows + 1,
      open: (row, ctx) => {
        const v = f(row, ctx)
        if (typeof v !== 'string') return s.op === '=' ? fallbackEqual<R>(ctx.tx, index, v) : null
        if (s.op === '=') return seekEqual<R>(ctx.tx, index, [v])
        return ctx.tx.readIndex<R>(index, (d) => listCursor((d as TextData).candidates(v) ?? [...(d as TextData).all()]) as Cursor<R>)
      },
    }
  }
  if (kind === 'POINT') {
    const s = on(props[0]!).find((x) => x.op === 'near' || x.op === 'box' || x.op === '=')
    if (!s) return null
    const size = (index.data as unknown as { tree: BTree<unknown, Rec> }).tree.size
    const rows = s.op === '=' ? 1.5 : Math.max(size * 0.05, 1)
    return {
      ...base, name: `${what}IndexSeekByRange`, details: label(s.op), rows, work: rows + 1,
      open: (row, ctx) => {
        const values = s.values.map((f) => f(row, ctx))
        if (s.op === '=' && !(values[0] instanceof Point)) return fallbackEqual<R>(ctx.tx, index, values[0])
        const range = pointRange(s, values)
        if (range === null) return null
        return ctx.tx.readIndex<R>(index, (d) => (d as unknown as { tree: BTree<unknown, R> }).tree.range(range[0], range[1]))
      },
    }
  }
  if (kind !== 'RANGE') return null
  // Every property needs a condition that null fails, since records without it are not in the index.
  if (!props.every((p) => on(p).length > 0)) return null
  const equal: Sarg[] = []
  for (const p of props) {
    const s = on(p).find((x) => x.op === '=') ?? on(p).find((x) => x.op === 'in')
    if (!s) break
    equal.push(s)
  }
  const { tree } = index.data as RangeData
  if (equal.length === props.length) {
    const each = index.unique ? 1 : Math.max(tree.averageGroup(), tree.size === 0 ? 0.5 : 1)
    const rows = equal.reduce((n, s) => n * s.size, 1) * each
    return {
      ...base, name: `${what}${index.unique ? 'Unique' : ''}IndexSeek`, details: label('='), rows, work: rows + 1,
      // The index already accounts for these conditions, but they still run, since equality in the index is looser.
      open: (row, ctx) => {
        const lists = equal.map((s) => valuesOf(s, row, ctx))
        if (lists.length === 1 && lists[0]!.length === 1) return seekEqual<R>(ctx.tx, index, [lists[0]![0]])
        return chain(product(lists).map((v) => seekEqual<R>(ctx.tx, index, v)))
      },
    }
  }
  const next = on(props[equal.length]!).filter((s) => ['<', '<=', '>', '>=', 'startsWith', 'exists'].includes(s.op))
  if (next.length === 0 && equal.length === 0) return null
  const narrow = next.some((s) => s.op !== 'exists')
  const share = 0.1 ** equal.length * (narrow ? 0.3 ** Math.min(next.length, 2) : 1)
  const rows = Math.max(tree.size * share, 0.5)
  return {
    ...base, name: narrow || equal.length > 0 ? `${what}IndexSeekByRange` : `${what}IndexScan`, details: label([...equal, ...next].map((s) => s.op).join(' ')), rows, work: rows + 1,
    open: (row, ctx) => {
      const range = narrow ? bounds(next, row, ctx) : { lo: null, hi: null }
      if (range === null) return null
      const read = (lo: Bound<unknown> | null, hi: Bound<unknown> | null): Cursor<R> => ctx.tx.readIndex<R>(index, (d) => (d as RangeData).tree.range(lo, hi) as Cursor<R>)
      if (props.length === 1) return read(range.lo, range.hi)
      return chain(product(equal.map((s) => valuesOf(s, row, ctx))).map((prefix) => read(
        { key: range.lo ? [...prefix, range.lo.key] : prefix, inclusive: true },
        { key: range.hi ? [...prefix, range.hi.key, TUPLE_END] : [...prefix, TUPLE_END], inclusive: true },
      )))
    },
  }
}
function valuesOf(s: Sarg, row: Row, ctx: Exec): unknown[] {
  const v = s.values[0]!(row, ctx)
  if (s.op === '=') return v === null ? [] : [v]
  if (!Array.isArray(v)) return []
  const seen = new Map<unknown, unknown>()
  for (const x of v) if (x !== null) seen.set(groupKey(x), x)
  return [...seen.values()]
}
function product(lists: unknown[][]): unknown[][] {
  return lists.reduce<unknown[][]>((acc, l) => acc.flatMap((a) => l.map((x) => [...a, x])), [[]])
}
/** Range that covers all conditions on one property. `null` when nothing can match. */
function bounds(sargs: Sarg[], row: Row, ctx: Exec): { lo: Bound<unknown> | null; hi: Bound<unknown> | null } | null {
  let lo: Bound<unknown> | null = null, hi: Bound<unknown> | null = null
  for (const s of sargs) {
    if (s.op === 'exists') continue
    const v = s.values[0]!(row, ctx)
    if (v === null) return null
    if (s.op === 'startsWith') {
      if (typeof v !== 'string') return null
      return { lo: { key: v, inclusive: true }, hi: { key: `${v}\u{10ffff}`, inclusive: true } }
    }
    // Only values of the same kind can compare, so close the other side at the end of the kind.
    const floor = isNumber(v) ? -Infinity : typeof v === 'string' ? '' : null
    const ceiling = isNumber(v) ? Infinity : null
    if (s.op[0] === '>') {
      lo = { key: v, inclusive: s.op === '>=' }
      if (ceiling !== null) hi ??= { key: ceiling, inclusive: true }
      else if (typeof v === 'string') hi ??= { key: false, inclusive: false }
    } else {
      hi = { key: v, inclusive: s.op === '<=' }
      if (floor !== null) lo ??= { key: floor, inclusive: true }
    }
  }
  return { lo, hi }
}
/** Bounds on the first coordinate; the condition itself does the rest. */
function pointRange(s: Sarg, values: unknown[]): [Bound<unknown> | null, Bound<unknown> | null] | null {
  const p = values[0]
  if (!(p instanceof Point)) return null
  const at = (x: number, y: number): Bound<unknown> => ({ key: new Point(p.srid, x, y, p.z === undefined ? undefined : y), inclusive: true })
  if (s.op === '=') return [{ key: p, inclusive: true }, { key: p, inclusive: true }]
  const q = values[1]
  if (s.op === 'box') {
    if (!(q instanceof Point) || q.srid !== p.srid) return null
    return p.x <= q.x ? [at(p.x, -Infinity), at(q.x, Infinity)] : [at(-Infinity, -Infinity), at(Infinity, Infinity)]
  }
  if (!isNumber(q)) return null
  const r = toDouble(q)
  if (!(r >= 0)) return null
  if (p.srid !== 4326 && p.srid !== 4979) return [at(p.x - r, -Infinity), at(p.x + r, Infinity)]
  const angle = (r / 6_378_140) * 1.01
  const lat = (Math.abs(p.y) * Math.PI) / 180
  if (lat + angle >= Math.PI / 2 - 0.01) return [at(-Infinity, -Infinity), at(Infinity, Infinity)]
  const dx = (Math.asin(Math.min(1, Math.sin(angle) / Math.cos(lat))) * 180) / Math.PI + 1e-9
  if (p.x - dx < -180 || p.x + dx > 180) return [at(-Infinity, -Infinity), at(Infinity, Infinity)]
  return [at(p.x - dx, -Infinity), at(p.x + dx, Infinity)]
}
void ANY
