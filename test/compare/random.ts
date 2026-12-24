/**
 * Runs random statements here and on a real Neo4j, and shows where the answers differ:
 *
 *   node test/compare/random.ts bolt://localhost:7687 neo4j password [seconds] [seed] [read|write]
 *
 * WARNING: it deletes everything in that Neo4j database.
 *
 * With `readers` in place of the address, it compares statements on the main thread with the same ones on reader
 * threads, where the order of the rows has to be the same as well.
 *
 * One difference is expected now and then: Neo4j can see its own writes in
 * `MATCH (a)-[:R|S]-(b) CREATE (a)-[:S]->(:B)` and then creates more than it matched.
 */
import neo4j from 'neo4j-driver'
import { Neo4jError, Node, openDatabase, Path, Relationship } from '../../src/index.ts'

const [url = 'bolt://localhost:7687', user = 'neo4j', password = 'neo4j', seconds = '40', first = String(Date.now() % 1e6), kind = 'read'] = process.argv.slice(2)
let seed = Number(first) || 1
const int = (n: number): number => (seed = (seed * 48271) % 2147483647) % n
const pick = <T>(list: readonly T[]): T => list[int(list.length)]!
const chance = (percent: number): boolean => int(100) < percent
const many = <T>(low: number, high: number, make: (i: number) => T): T[] => Array.from({ length: low + int(high - low + 1) }, (_, i) => make(i))

// ---------------------------------------------------------------- statements
interface Vars { nodes: string[]; rels: string[]; values: string[]; lists: string[] }
let counter = 0
const fresh = (p: string): string => `${p}${++counter}`
const copy = (v: Vars): Vars => ({ nodes: [...v.nodes], rels: [...v.rels], values: [...v.values], lists: [...v.lists] })
const LABELS = ['A', 'B', 'C'], TYPES = ['R', 'S', 'T']

function labelTest(): string {
  return chance(45) ? '' : `:${pick([() => pick(LABELS), () => pick(LABELS), () => `${pick(LABELS)}|${pick(LABELS)}`, () => `!${pick(LABELS)}`, () => `${pick(LABELS)}&!${pick(LABELS)}`, () => '%'])()}`
}
function node(v: Vars, fixed: Vars | null): string {
  if (v.nodes.length > 0 && chance(25)) return `(${pick(v.nodes)}${chance(20) ? labelTest() : ''})`
  const name = chance(75) ? fresh('n') : ''
  const text = `(${name}${labelTest()}${chance(15) ? ` {${pick(['x', 'y', 's'])}: ${literal()}}` : ''})`
  if (name && !fixed) v.nodes.push(name)
  return text
}
function relation(v: Vars, simple: boolean): string {
  const types = chance(40) ? '' : `:${pick(['R', 'S', 'T', 'R|S', '!R', 'S|T'])}`
  const long = !simple && chance(22)
  const name = !long && chance(50) ? fresh('r') : ''
  if (name) v.rels.push(name)
  const inner = `${name}${types}${long ? pick(['*1..2', '*2', '*0..1', '*..3', '*1..3']).replace(/^/, types.includes('!') ? '' : '') : ''}${!long && chance(10) ? ` {w: ${int(4)}}` : ''}`
  const body = inner === '' ? '' : `[${long ? inner.replace('!R', 'R') : inner}]`
  return pick([`-${body}->`, `-${body}->`, `<-${body}-`, `-${body}-`])
}
function pattern(v: Vars, simple = false): string {
  let text = node(v, null)
  const steps = int(100) < 25 ? 0 : 1 + int(2)
  for (let i = 0; i < steps; i++) {
    if (!simple && chance(8)) text += `${pick(['-[:R]->', '-[:S|T]-', '<--'])}${pick(['{1,2}', '{0,2}', '+', '{2}']).replace('+', '{1,3}')}${node(v, null)}`
    else text += `${relation(v, simple)}${node(v, null)}`
  }
  return text
}
const literal = (): string => pick([() => String(int(4)), () => String(int(4)), () => `${int(3)}.5`, () => `'${pick(['a', 'b', 'ab', ''])}'`, () => pick(['true', 'false']), () => 'null'])()
function value(v: Vars, depth = 0): string {
  const basic = [literal]
  if (v.nodes.length > 0) basic.push(() => `${pick(v.nodes)}.${pick(['x', 'y', 's', 'id', 'l'])}`, () => `${pick(v.nodes)}.${pick(['x', 'id'])}`)
  if (v.rels.length > 0) basic.push(() => `${pick(v.rels)}.w`)
  if (v.values.length > 0) basic.push(() => pick(v.values), () => pick(v.values))
  if (depth > 1) return pick(basic)()
  const sub = (): string => value(v, depth + 1)
  return pick([
    ...basic, ...basic, () => `coalesce(${sub()}, ${sub()})`, () => `CASE WHEN ${predicate(v, depth + 1)} THEN ${sub()} ELSE ${sub()} END`, () => `CASE ${sub()} WHEN ${sub()} THEN ${sub()} END`, () => `toString(${number(v)})`, () => `size(${list(v, depth + 1)})`, () => number(v), () => `(${predicate(v, depth + 1)})`,
    ...(v.nodes.length > 0 ? [() => `size(labels(${pick(v.nodes)}))`, () => `COUNT { (${pick(v.nodes)})${relation(copy(v), true)}() }`, () => `size(keys(${pick(v.nodes)}))`] : []), ...(v.rels.length > 0 ? [() => `type(${pick(v.rels)})`, () => `startNode(${pick(v.rels)}).id`] : []),
    () => `head(${list(v, depth + 1)})`, () => `reduce(acc = 0, q IN [1, 2, ${number(v)}] | acc + q)`,
  ])()
}
const number = (v: Vars): string => pick([() => String(int(5)), () => (v.nodes.length > 0 ? `${pick(v.nodes)}.x` : '2'), () => (v.nodes.length > 0 ? `${pick(v.nodes)}.id` : '3'), () => `(${v.nodes.length > 0 ? `${pick(v.nodes)}.id` : '4'} ${pick(['+', '-', '*', '%'])} ${1 + int(3)})`])()
function list(v: Vars, depth: number): string {
  if (v.lists.length > 0 && chance(40)) return pick(v.lists)
  return pick([
    () => `[${many(0, 3, () => value(v, depth + 1)).join(', ')}]`, () => `range(0, ${int(4)})`, () => `[q IN ${depth > 1 ? '[1, 2, 3]' : list(v, depth + 1)} WHERE q ${pick(['>', '<', '=', '<>'])} ${literal()}${chance(50) ? ` | [q]` : ''}]`,
    ...(v.nodes.length > 0 ? [() => `[(${pick(v.nodes)})-->(m) | m.id > ${int(10)}]`.replace(/^/, 'coll.sort(').replace(/$/, ')')] : []),
  ])()
}
function predicate(v: Vars, depth = 0): string {
  const compare = (): string => `${value(v, depth + 1)} ${pick(['=', '<>', '<', '<=', '>', '>=', '='])} ${value(v, depth + 1)}`
  const basic = [compare, compare, () => `${value(v, depth + 1)} IS ${pick(['', 'NOT '])}NULL`, () => `${value(v, depth + 1)} IN ${list(v, depth + 1)}`]
  if (v.nodes.length > 0) {
    const n = pick(v.nodes)
    basic.push(() => `${n}:${pick(LABELS)}`, () => `${n}.x ${pick(['=', '<', '>', '>='])} ${int(4)}`, () => `${n}.s ${pick(['STARTS WITH', 'CONTAINS', 'ENDS WITH'])} '${pick(['a', 'b'])}'`)
    if (depth < 2) basic.push(() => `(${n})${relation({ nodes: [], rels: [], values: [], lists: [] }, true).replace(/r\d+/, '')}(${labelTest()})`, () => `EXISTS { ${pattern(copy(v), true)} }`, () => `EXISTS { MATCH ${pattern(copy(v), true)} WHERE ${predicate(v, 2)} }`)
  }
  if (depth > 1) return pick(basic)()
  return pick([
    ...basic, ...basic, () => `(${predicate(v, depth + 1)} AND ${predicate(v, depth + 1)})`, () => `(${predicate(v, depth + 1)} OR ${predicate(v, depth + 1)})`, () => `NOT (${predicate(v, depth + 1)})`, () => `(${predicate(v, depth + 1)} XOR ${predicate(v, depth + 1)})`,
    () => `${pick(['any', 'all', 'none', 'single'])}(q IN ${list(v, depth + 1)} WHERE q ${pick(['=', '>', '<>'])} ${literal()})`,
  ])()
}
const where = (v: Vars, percent = 55): string => (chance(percent) ? ` WHERE ${predicate(v)}` : '')
function aggregate(v: Vars): string {
  const n = v.nodes.length > 0 ? pick(v.nodes) : null
  return pick([() => 'count(*)', () => `count(${value(v, 1)})`, () => `count(DISTINCT ${value(v, 1)})`, () => `sum(${number(v)})`, () => `min(${value(v, 1)})`, () => `max(${value(v, 1)})`, () => `avg(${number(v)})`, () => `size(collect(${value(v, 1)}))`, () => `coll.sort(collect(DISTINCT ${n ? `${n}.id` : number(v)}))`])()
}
/** `WITH` or `RETURN` items. Keeps track of what is visible after it. */
function projection(v: Vars, last: boolean): { text: string; next: Vars } {
  const next: Vars = { nodes: [], rels: [], values: [], lists: [] }
  const items: string[] = []
  const grouped = chance(35), by = grouped && chance(30)
  const as = (text: string, to: string[], prefix: string): void => {
    const name = fresh(prefix)
    items.push(`${text} AS ${name}`)
    to.push(name)
  }
  if (!last) {
    for (const n of v.nodes) if (chance(60)) items.push(n), next.nodes.push(n)
    for (const r of v.rels) if (chance(50)) items.push(r), next.rels.push(r)
    for (const x of v.values) if (chance(50)) items.push(x), next.values.push(x)
  }
  for (let i = int(3) + (last ? 1 : 0); i > 0; i--) as(value(v), next.values, 'v')
  if (last && v.nodes.length > 0 && chance(30)) as(pick(v.nodes), next.nodes, 'n')
  const keys = items.map((i) => i.slice(i.lastIndexOf(' ') + 1))
  if (grouped || items.length === 0) as(aggregate(v), next.values, 'v')
  if (grouped && chance(30)) as(aggregate(v), next.values, 'v')
  if (!last && !grouped && chance(12)) as(list(v, 1), next.lists, 'l')
  // Neo4j forgets DISTINCT next to GROUP BY.
  return { text: `${!by && chance(25) ? 'DISTINCT ' : ''}${items.join(', ')}${by ? ` GROUP BY ${keys.join(', ') || '()'}` : ''}`, next }
}
function reading(v: Vars, depth = 0): string {
  return pick([
    () => `MATCH ${many(1, 2, (i) => (i === 0 || chance(30) ? pattern(v) : null)).filter(Boolean).join(', ')}${where(v)}`, () => `MATCH ${pattern(v)}${where(v)}`, () => `OPTIONAL MATCH ${pattern(v)}${where(v)}`,
    () => {
      const l = list(v, 1), name = fresh('v')
      v.values.push(name)
      return `UNWIND ${l} AS ${name}`
    },
    () => {
      const { text, next } = projection(v, false)
      Object.assign(v, next)
      return depth === 0 && chance(20) ? `RETURN ${text} NEXT` : `WITH ${text}${where(v, 30)}`
    },
    ...(depth === 0 ? [() => {
      const seen = v.nodes.slice(0, 2), inner: Vars = { nodes: [...seen], rels: [], values: [], lists: [] }
      const body = reading(inner, 1)
      const name = fresh('v')
      const out = `CALL (${seen.join(', ')}) { ${body} RETURN ${pick([aggregate, value])(inner)} AS ${name} }`
      v.values.push(name)
      return out
    }] : []),
  ])()
}
function readQuery(): string {
  counter = 0
  const v: Vars = { nodes: [], rels: [], values: [], lists: [] }
  const clauses = many(1, 3, () => reading(v))
  const end = `RETURN ${projection(v, true).text}`
  if (chance(6)) {
    const { text, next } = projection(copy(v), false)
    const branch = (): string => `RETURN ${pick([aggregate, value])(next)} AS w`
    return `${clauses.join(' ')} RETURN ${text} NEXT WHEN ${where(next, 100).replace(' WHERE ', '') || 'true'} THEN ${branch()} ELSE ${pick([branch, () => `{ ${branch()} UNION ALL ${branch()} }`])()}`
  }
  if (!chance(6)) return `${clauses.join(' ')} ${end}`
  return `MATCH (n1) RETURN n1.x AS v UNION ${pick(['', 'ALL '])}MATCH (n2${labelTest()})${where({ nodes: ['n2'], rels: [], values: [], lists: [] })} RETURN n2.id AS v`
}
function writeQuery(): string {
  counter = 0
  const v: Vars = { nodes: [], rels: [], values: [], lists: [] }
  const clauses = many(0, 2, () => reading(v, 1))
  // Rows may come in any order, so what is written may only depend on the node itself.
  const only = (n: string): Vars => ({ nodes: [n], rels: [], values: [], lists: [] })
  const plainValue = (x: Vars): string => {
    for (;;) {
      const text = value(x, 1)
      if (!/COUNT|EXISTS|-->|\]-|-\[|<-|->|\)-/.test(text)) return text
    }
  }
  const map = (x: Vars): string => `{${[...new Set(many(0, 3, () => pick(['x', 'y', 's'])))].map((k) => `${k}: ${plainValue(x)}`).join(', ')}}`
  const set = (n: string): string => pick([() => `${n}.${pick(['x', 'y', 's'])} = ${plainValue(only(n))}`, () => `${n} += ${map(only(n))}`, () => `${n}:${pick(LABELS)}`, () => `${n}.x = ${number(only(n))}`])()
  const write = (): string => {
    const known = (): string => (v.nodes.length > 0 && chance(70) ? pick(v.nodes) : '')
    return pick([
      () => {
        const a = known(), n = fresh('n')
        const text = `CREATE (${a || `:${pick(LABELS)} ${map(v)}`})-[:${pick(TYPES)} {w: ${int(4)}}]->(${n}:${pick(LABELS)} ${map(v)})`
        v.nodes.push(n)
        return text
      },
      () => {
        const n = fresh('n')
        const text = `MERGE (${n}:${pick(LABELS)} {x: ${int(4)}})${chance(40) ? ` ON CREATE SET ${n}.y = ${literal()}` : ''}${chance(40) ? ` ON MATCH SET ${n}.y = ${literal()}` : ''}`
        v.nodes.push(n)
        return text
      },
      ...(v.nodes.length > 0 ? [
        () => `SET ${many(1, 2, () => set(pick(v.nodes))).join(', ')}`, () => `REMOVE ${pick(v.nodes)}${pick(['.x', '.y', ':A', ':B'])}`, () => `MERGE (${pick(v.nodes)})-[:${pick(TYPES)}]->(${pick(v.nodes)})`, () => `MERGE (${pick(v.nodes)})-[:${pick(TYPES)}]-(:${pick(LABELS)} {x: ${int(4)}})`,
        () => `FOREACH (q IN ${list(v, 1)} | CREATE (:${pick(LABELS)} {x: q}))`.replace(/coll\.sort\((.*?)\) \|/, 'range(0, 1) |'), () => `DETACH DELETE ${v.nodes.pop()}`,
      ] : []),
      ...(v.rels.length > 0 ? [() => `SET ${pick(v.rels)}.w = ${int(5)}`, () => `DELETE ${v.rels.pop()}`] : []),
    ])()
  }
  clauses.push(...many(1, 2, write))
  if (chance(25)) clauses.push(`WITH * MATCH (z${labelTest()}) SET z.y = ${literal()}`)
  return clauses.join(' ')
}

// ---------------------------------------------------------------- both sides
const FAR = url === 'readers'
const mine = await openDatabase({ readers: FAR ? 3 : 0 })
await mine.engine.readers?.started()
const driver = neo4j.driver(FAR ? 'bolt://localhost' : url, neo4j.auth.basic(user, password), { disableLosslessIntegers: true, maxConnectionPoolSize: 16 })
interface Answer { rows: string[] | null; code: string; message: string }
/** Decides where the next run of a statement takes place. Returns whether it can run on a reader. */
function place(q: string, far: boolean): boolean {
  try {
    const c = mine.engine.compile(q)
    if (c.k !== 'query' || c.plan.kind !== 'r' || c.plan.local) return false
    c.plan.heavy = far
    return true
  } catch {
    // It fails in the same way when it runs.
    return false
  }
}
const plain = (v: unknown): unknown => {
  if (v === undefined || v === null) return null
  if (typeof v === 'number') return Number.isInteger(v) ? v : Number(v.toPrecision(12))
  if (Array.isArray(v)) return v.map(plain)
  if (v instanceof Node || neo4j.isNode(v as object)) return { labels: [...(v as Node).labels].sort(), properties: plain((v as Node).properties) }
  if (v instanceof Relationship || neo4j.isRelationship(v as object)) return { type: (v as Relationship).type, properties: plain((v as Relationship).properties) }
  if (v instanceof Path) return 'path'
  if (typeof v === 'object') return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, plain(x)]))
  return v
}
async function here(q: string): Promise<Answer> {
  try {
    const { rows } = await mine.query(q, {}, { timeout: 10_000 })
    const all = rows.map((r) => JSON.stringify(plain(Object.values(r))))
    return { rows: FAR ? all : all.sort(), code: '', message: '' }
  } catch (e) {
    return { rows: null, code: (e as Neo4jError).code ?? 'CRASH', message: e instanceof Neo4jError ? e.message : String((e as Error).stack) }
  }
}
async function there(q: string): Promise<Answer> {
  const s = driver.session()
  try {
    const { records } = await s.run(q, {}, { timeout: 10_000 })
    return { rows: records.map((r) => JSON.stringify(plain([...r.values()]))).sort(), code: '', message: '' }
  } catch (e) {
    return { rows: null, code: (e as Neo4jError).code, message: (e as Error).message }
  } finally {
    await s.close()
  }
}
async function both(q: string): Promise<[Answer, Answer]> {
  if (FAR) {
    const readable = place(q, false)
    const a = await here(q)
    return readable && place(q, true) ? [a, await here(q)] : [a, a]
  }
  return await Promise.all([here(q), there(q)])
}
const quote = (v: unknown): string => (v === null ? 'null' : typeof v === 'string' ? `'${v}'` : typeof v === 'object' ? `[${(v as unknown[]).map(quote).join(', ')}]` : String(v))
function graphText(): string {
  const props = (o: Record<string, unknown>): string => `{${Object.entries(o).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${quote(v)}`).join(', ')}}`
  const size = 6 + int(7)
  const nodes = Array.from({ length: size }, (_, id) => `(a${id}${LABELS.filter(() => chance(40)).map((l) => `:${l}`).join('')} ${props({ id, x: chance(80) ? int(4) : null, y: pick([null, 1, 1.5, 'a', true, 2]), s: pick([null, 'a', 'b', 'ab', 'ba']), l: chance(20) ? [1, int(3)] : null })})`)
  const rels = Array.from({ length: size * 2 }, () => `(a${int(size)})-[:${pick(TYPES)} ${props({ w: chance(80) ? int(4) : null })}]->(a${int(size)})`)
  return `CREATE ${[...nodes, ...rels].join(', ')}`
}
/** Everything since the data was last removed, to repeat a difference by hand. */
let history: string[] = []
async function reset(): Promise<void> {
  history = ['MATCH (n) DETACH DELETE n', graphText()]
  for (const q of history) for (const a of await both(q)) if (a.rows === null) throw new Error(`${q}: ${a.message}`)
}
const STATE = 'MATCH (n) OPTIONAL MATCH (n)-[r]->(m) RETURN labels(n) IS NULL AS a, n, type(r) AS t, r.w AS w, m'

for (const q of ['DROP INDEX rnd_x IF EXISTS', 'DROP INDEX rnd_s IF EXISTS', 'CREATE INDEX rnd_x FOR (n:A) ON (n.x)', 'CREATE INDEX rnd_s FOR (n:B) ON (n.s)', 'CALL db.awaitIndexes()']) for (const a of await both(q)) if (a.rows === null) throw new Error(`${q}: ${a.message}`)
const until = performance.now() + Number(seconds) * 1000
let done = 0, same = 0, failed = 0, texts = 0
const seen = new Map<string, number>()
function report(what: string, q: string, a: Answer, b: Answer): void {
  const key = `${what} ${a.code} ${b.code}`
  const n = (seen.get(key) ?? 0) + 1
  seen.set(key, n)
  if (n > 4) return
  const show = (x: Answer): string => (x.rows ? `${x.rows.length} rows ${x.rows.slice(0, 4).join(' ')}`.slice(0, 300) : `${x.code} ${x.message.slice(0, 400)}`)
  console.log(`--- ${what}\n${q}\n  here:  ${show(a)}\n  neo4j: ${show(b)}`)
}
while (performance.now() < until) {
  await reset()
  if (kind === 'read') {
    const queries = Array.from({ length: 160 }, readQuery)
    const work = async (): Promise<void> => {
      for (let q = queries.pop(); q !== undefined; q = queries.pop()) {
        const [a, b] = await both(q)
        judge(q, a, b)
      }
    }
    await Promise.all(Array.from({ length: 8 }, work))
  } else for (let i = 0; i < 12; i++) {
    const q = writeQuery()
    history.push(q)
    const [a, b] = await both(q)
    if (!judge(q, { ...a, rows: a.rows && [] }, { ...b, rows: b.rows && [] })) break
    const [x, y] = await both(STATE)
    if (x.rows!.join() !== y.rows!.join()) {
      const only = (p: string[], o: string[]): string[] => p.filter((r) => !o.includes(r))
      report('different graph', q, { ...x, rows: only(x.rows!, y.rows!) }, { ...y, rows: only(y.rows!, x.rows!) })
      console.log(`  after:\n${history.join('\n')}`)
      break
    }
  }
}
function judge(q: string, a: Answer, b: Answer): boolean {
  done++
  if (a.rows && b.rows) {
    if (a.rows.join() === b.rows.join()) same++
    else report('different rows', q, a, b)
    return a.rows.join() === b.rows.join()
  }
  if (!a.rows && !b.rows) {
    failed++
    if (a.code !== b.code) report('different errors', q, a, b)
    else if (a.message !== b.message) {
      texts++
      if (process.env['TEXTS']) report('different text', q, a, b)
    }
    return a.code === b.code
  }
  report(a.rows ? 'only neo4j fails' : 'only we fail', q, a, b)
  return false
}
console.log(`seed ${first}: ${done} statements, ${same} with the same result, ${failed} that fail on both sides (${texts} with another message), ${[...seen].map(([k, n]) => `${n} x ${k}`).join('; ') || 'no differences'}`)
await driver.close()
await mine.close()
