import type { Expr, LabelExpr, PathPattern, PatternElement } from './ast.ts'
import { AGGREGATES } from './functions.ts'

/** Variables an expression mentions, also inside nested queries. May list names that are local to the expression. */
export function namesIn(node: unknown, out: Set<string> = new Set()): Set<string> {
  if (Array.isArray(node)) {
    for (const x of node) namesIn(x, out)
    return out
  }
  if (node === null || typeof node !== 'object' || node.constructor !== Object) return out
  const n = node as Record<string, unknown>
  switch (n['k']) {
    case 'var': case 'mapProj': case 'node': case 'rel':
      if (typeof n['name'] === 'string') out.add(n['name'])
  }
  for (const v of Object.values(n)) if (typeof v === 'object' && v !== null) namesIn(v, out)
  return out
}

/** Text that is equal for expressions that differ only in where they stand. */
export function exprKey(e: unknown): string {
  return JSON.stringify(e, (k, v: unknown) => {
    if (k === 'pos') return undefined
    if (typeof v === 'bigint') return `${v}n`
    if (typeof v === 'number' && !Number.isFinite(v)) return `#${v}`
    if (typeof v === 'object' && v !== null && !Array.isArray(v) && v.constructor !== Object) return `${v.constructor.name}:${String((v as { value?: unknown }).value)}`
    return v
  })
}

/** Copies an expression with its direct parts replaced. `locals` are names the part can see besides the outer ones. */
export function mapParts(e: Expr, f: (part: Expr, locals: readonly string[]) => Expr): Expr {
  const g = (x: Expr): Expr => f(x, [])
  const opt = (x: Expr | null): Expr | null => (x ? f(x, []) : null)
  const inside = (x: Expr | null, ...locals: string[]): Expr | null => (x ? f(x, locals) : null)
  switch (e.k) {
    case 'lit': case 'param': case 'var': case 'slot': case 'countStar': case 'pattern': case 'shortest': case 'subquery': case 'patComp': return e
    case 'prop': case 'not': case 'neg': case 'plus': case 'isNull': case 'isTyped': case 'isNorm': return { ...e, expr: g(e.expr) }
    case 'labels': return { ...e, expr: g(e.expr), label: mapLabel(e.label, g) }
    case 'index': return { ...e, expr: g(e.expr), index: g(e.index) }
    case 'slice': return { ...e, expr: g(e.expr), from: opt(e.from), to: opt(e.to) }
    case 'list': case 'and': case 'or': return { ...e, items: e.items.map(g) }
    case 'map': return { ...e, entries: e.entries.map(([k, x]) => [k, g(x)]) }
    case 'mapProj': return { ...e, items: e.items.map((i) => (i.k === 'entry' ? { ...i, expr: g(i.expr) } : i)) }
    case 'fn': return { ...e, args: e.args.map(g) }
    case 'bin': return { ...e, l: g(e.l), r: g(e.r) }
    case 'case': return { ...e, subject: opt(e.subject), whens: e.whens.map((w) => ({ conds: w.conds.map(g), then: g(w.then) })), else: opt(e.else) }
    case 'listComp': return { ...e, list: g(e.list), where: inside(e.where, e.name), map: inside(e.map, e.name) }
    case 'quant': return { ...e, list: g(e.list), where: inside(e.where, e.name) }
    case 'reduce': {
      const out: Expr = { ...e, init: g(e.init), list: g(e.list), expr: inside(e.expr, e.acc, e.name)! }
      if (e.until) out.until = inside(e.until, e.acc, e.name)!
      return out
    }
  }
}
function mapLabel(l: LabelExpr, f: (e: Expr) => Expr): LabelExpr {
  switch (l.k) {
    case 'dynamic': return { ...l, expr: f(l.expr) }
    case 'and': case 'or': return { ...l, l: mapLabel(l.l, f), r: mapLabel(l.r, f) }
    case 'not': return { ...l, e: mapLabel(l.e, f) }
    default: return l
  }
}

export function isAggregate(e: Expr): e is Extract<Expr, { k: 'fn' | 'countStar' }> {
  return e.k === 'countStar' || (e.k === 'fn' && Object.hasOwn(AGGREGATES, e.name.toLowerCase()))
}
export function findPart(e: Expr, test: (e: Expr) => boolean): Expr | null {
  if (test(e)) return e
  let found: Expr | null = null
  mapParts(e, (part) => {
    found ??= findPart(part, test)
    return part
  })
  return found
}
export function hasAggregate(e: Expr): boolean {
  return findPart(e, isAggregate) !== null
}

/** The parts of a condition that must all hold. */
export function conjuncts(e: Expr | null, out: Expr[] = []): Expr[] {
  if (e === null) return out
  if (e.k === 'and') for (const x of e.items) conjuncts(x, out)
  else out.push(e)
  return out
}

/** Pattern elements without redundant parentheses, starting and ending with a node, with a node between any two relationships. */
export function normalise(elements: readonly PatternElement[], where: Expr[]): PatternElement[] {
  const flat: PatternElement[] = []
  const add = (e: PatternElement): void => {
    if (e.k === 'group' && e.min === 1 && e.max === 1) {
      conjuncts(e.where, where)
      for (const x of e.elements) add(x)
      return
    }
    const last = flat.at(-1)
    if (e.k !== 'node' && (last === undefined || last.k !== 'node')) flat.push(blank(e.pos))
    if (e.k === 'node' && last?.k === 'node') {
      // `((a)-->(b)) (c)`: both describe the same node.
      flat.push({ k: 'group', elements: [], where: null, min: 0, max: 0, pos: e.pos })
    }
    flat.push(e)
  }
  for (const e of elements) add(e)
  if (flat.at(-1)?.k !== 'node') flat.push(blank(flat.at(-1)?.pos ?? 0))
  return flat
}
const blank = (pos: number): PatternElement => ({ k: 'node', name: null, labels: null, props: null, where: null, pos, at: pos })

export function mentionsPattern(p: PathPattern): Set<string> {
  return namesIn(p.elements)
}
