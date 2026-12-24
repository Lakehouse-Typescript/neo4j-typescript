import type { Graph } from '../store/graph.ts'
import type { Clause, Expr, LabelExpr, PathPattern, Query } from './ast.ts'
import type { Notification } from './exec.ts'
import { type CompileContext, positionOf } from './scope.ts'

/** A name in the query that matches nothing when the database does not know it. */
export interface NameUse {
  kind: 'label' | 'type' | 'key'
  name: string
  pos: number
}
export interface Warnings {
  /** Always given. */
  fixed: Notification[]
  names: NameUse[]
}
type Clauses<K> = Extract<Clause, { k: K }>

const deprecated = (gqlStatus: string, description: string, status: string): Omit<Notification, 'position'> => ({
  code: 'Neo.ClientNotification.Statement.FeatureDeprecationWarning', title: 'This feature is deprecated and will be removed in future versions.', description, severity: 'WARNING', category: 'DEPRECATION', gqlStatus, statusDescription: status,
})
const replaced = (what: string, name: string, by: string): Omit<Notification, 'position'> =>
  deprecated('01N01', `The query used a deprecated ${what}. ('${name}' has been replaced by '${by}')`, `warn: feature deprecated with replacement. ${name} is deprecated. It is replaced by ${by}.`)

const CATALOG = {
  label: {
    code: 'UnknownLabelWarning', title: 'The provided label is not in the database.', gqlStatus: '01N50',
    text: (n: string) => `One of the labels in your query is not available in the database, make sure you didn't misspell it or that the label is available when you run this statement in your application (the missing label name is: ${n})`,
    status: (n: string, db: string) => `warn: label does not exist. The label \`${n}\` does not exist in database \`${db}\`. Verify that the spelling is correct.`,
  },
  type: {
    code: 'UnknownRelationshipTypeWarning', title: 'The provided relationship type is not in the database.', gqlStatus: '01N51',
    text: (n: string) => `One of the relationship types in your query is not available in the database, make sure you didn't misspell it or that the label is available when you run this statement in your application (the missing relationship type is: ${n})`,
    status: (n: string, db: string) => `warn: relationship type does not exist. The relationship type \`${n}\` does not exist in database \`${db}\`. Verify that the spelling is correct.`,
  },
  key: {
    code: 'UnknownPropertyKeyWarning', title: 'The provided property key is not in the database', gqlStatus: '01N52',
    text: (n: string) => `One of the property names in your query is not available in the database, make sure you didn't misspell it or that the label is available when you run this statement in your application (the missing property name is: ${n})`,
    status: (n: string, db: string) => `warn: property key does not exist. The property \`${n}\` does not exist in database \`${db}\`. Verify that the spelling is correct.`,
  },
} as const

/** The warnings that apply to a query now. */
export function warningsFor(w: Warnings, graph: Graph, text: string, database: string): Notification[] {
  const out: Notification[] = []
  for (const { kind, name, pos } of w.names) {
    if ({ label: graph.labels, type: graph.types, key: graph.keys }[kind].id(name) >= 0) continue
    const c = CATALOG[kind]
    out.push({ code: `Neo.ClientNotification.Statement.${c.code}`, title: c.title, description: c.text(name), severity: 'WARNING', category: 'UNRECOGNIZED', gqlStatus: c.gqlStatus, statusDescription: c.status(name, database), position: positionOf(text, pos) })
  }
  if (w.fixed.length === 0) return out
  const late = w.fixed.filter((n) => n.category === 'PERFORMANCE')
  return [...w.fixed.filter((n) => n.category !== 'PERFORMANCE'), ...out, ...late]
}

/** Looks through a query for things worth a hint, and for names, which only matter when it does not `write`. */
export function inspect(query: Query, cc: CompileContext, writes: boolean): Warnings {
  const fixed: Notification[] = []
  const names = [...cc.names.values()]
  const add = (n: Omit<Notification, 'position'>, pos: number): void => {
    const position = positionOf(cc.text, pos)
    if (!fixed.some((f) => f.code === n.code && f.position!.offset === pos)) fixed.push({ ...n, position })
  }
  const labels = (e: LabelExpr, kind: 'label' | 'type'): void => {
    if (e.k === 'name') names.push({ kind, name: e.name, pos: e.pos })
    else if (e.k === 'and' || e.k === 'or') {
      labels(e.l, kind)
      labels(e.r, kind)
    } else if (e.k === 'not') labels(e.e, kind)
  }
  const visit = (x: unknown): void => {
    if (Array.isArray(x)) for (const i of x) visit(i)
    if (typeof x !== 'object' || x === null || Array.isArray(x)) return
    const e = x as { k?: string }
    switch (e.k) {
      case 'node': case 'rel': {
        const p = x as { labels?: LabelExpr | null; types?: LabelExpr | null; props: Expr | null }
        if (p.labels) labels(p.labels, 'label')
        if (p.types) labels(p.types, 'type')
        if (p.props?.k === 'map') for (const [key, value] of p.props.entries) names.push({ kind: 'key', name: key, pos: keyBefore(cc.text, value.pos, key) })
        break
      }
      case 'labels': {
        // On a relationship these are types; a name known as either is not worth a warning.
        const { label } = x as { label?: LabelExpr }
        if (!label) break // SET n:Label
        const before = names.length
        labels(label, 'label')
        for (const n of names.splice(before)) if (cc.graph.types.id(n.name) < 0) names.push(n)
        break
      }
      case 'match': {
        const { patterns, end } = x as Clauses<'match'>
        const apart = disconnected(patterns)
        if (apart !== null) {
          add({
            code: 'Neo.ClientNotification.Statement.CartesianProduct', title: 'This query builds a cartesian product between disconnected patterns.', severity: 'INFORMATION', category: 'PERFORMANCE', gqlStatus: '03N90',
            description: `If a part of a query contains multiple disconnected patterns, this will build a cartesian product between all those parts. This may produce a large amount of data and slow down query processing. While occasionally intended, it may often be possible to reformulate the query that avoids the use of this cross product, perhaps by adding a relationship between the different parts or by using OPTIONAL MATCH (${apart.length === 1 ? 'identifier is' : 'identifiers are'}: (${apart.join(', ')}))`,
            statusDescription: `info: cartesian product. The disconnected pattern '${cc.text.slice(patterns[0]!.pos, end).trim()}' builds a cartesian product. A cartesian product may produce a large amount of data and slow down query processing.`,
          }, (x as Clauses<'match'>).pos)
        }
        break
      }
      case 'fn': {
        const f = x as Extract<Expr, { k: 'fn' }>
        if (f.name.toLowerCase() === 'id') add(replaced('function', 'id', 'elementId or consider using an application-generated id'), f.pos)
        break
      }
      case 'subquery':
        if ('imports' in e && e.imports === null) {
          const text = 'CALL subquery without a variable scope clause is deprecated. Use CALL () { ... }'
          const { pos } = x as Clauses<'subquery'>
          // The parser makes such clauses for other forms, too.
          if (/^call\b/i.test(cc.text.slice(pos, pos + 5))) add(deprecated('01N00', text, `warn: feature deprecated. ${text}`), pos)
        }
        break
      case 'call': {
        const c = x as Clauses<'call'>
        if (c.proc === 'dbms.cluster.routing.getRoutingTable') add(replaced('procedure', c.proc, 'dbms.routing.getRoutingTable'), c.pos)
        break
      }
    }
    if ('shortest' in e && 'elements' in e && e.shortest !== null) unbounded(x as PathPattern)
    for (const v of Object.values(x)) if (typeof v === 'object') visit(v)
  }
  const unbounded = (p: PathPattern): void => {
    const [a, rel, b] = p.elements
    if (rel?.k !== 'rel' || rel.length === null || rel.length.max !== Infinity || !a || !b) return
    const start = a.pos
    const close = cc.text.indexOf(')', b.pos)
    add({
      code: 'Neo.ClientNotification.Statement.UnboundedVariableLengthPattern', title: 'The provided pattern is unbounded, consider adding an upper limit to the number of node hops.', severity: 'INFORMATION', category: 'PERFORMANCE', gqlStatus: '03N91',
      description: 'Using shortest path with an unbounded pattern will likely result in long execution times. It is recommended to use an upper limit to the number of node hops in your pattern.',
      statusDescription: `info: unbounded variable length pattern. The provided pattern '${cc.text.slice(start, close + 1)}' is unbounded. Shortest path with an unbounded pattern may result in long execution times. Use an upper limit (e.g. '[*..5]') on the number of node hops in your pattern.`,
    }, start)
  }
  visit(query)
  if (writes) return { fixed, names: [] }
  const seen = new Set<string>()
  const unique = names.filter((n) => {
    const key = `${n.kind}${n.pos}`
    return !seen.has(key) && seen.add(key)
  })
  return { fixed, names: unique.sort((a, b) => a.pos - b.pos) }
}

/** Where `key` starts in `{key: value}`, given the place of the value. */
function keyBefore(text: string, value: number, key: string): number {
  const at = text.lastIndexOf(key, value - 1)
  if (at < 0) return value
  return text[at - 1] === '`' ? at - 1 : at
}

/** Variables of the parts that share nothing with the first one, or `null` when all patterns are connected. */
function disconnected(patterns: readonly PathPattern[]): string[] | null {
  if (patterns.length < 2) return null
  const groups: Set<string>[] = []
  const collect = (elements: PathPattern['elements'], out: Set<string>): Set<string> => {
    for (const e of elements) {
      if (e.k === 'group') collect(e.elements, out)
      else if (e.name !== null) out.add(e.name)
    }
    return out
  }
  for (const p of patterns) {
    const mine = collect(p.elements, new Set())
    for (let i = groups.length - 1; i >= 0; i--) {
      if (![...groups[i]!].some((n) => mine.has(n))) continue
      for (const n of groups[i]!) mine.add(n)
      groups.splice(i, 1)
    }
    groups.push(mine)
  }
  if (groups.length < 2) return null
  const first = collect(patterns[0]!.elements, new Set())
  return groups.filter((g) => ![...first].some((n) => g.has(n))).flatMap((g) => [...g]).filter((n) => !n.startsWith(' '))
}
