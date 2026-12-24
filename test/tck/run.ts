import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Procedure } from '../../src/cypher/calls.ts'
import { Engine } from '../../src/engine.ts'
import { Neo4jError } from '../../src/errors.ts'
import type { Graph } from '../../src/store/graph.ts'
import { groupKey } from '../../src/values/compare.ts'
import { featureFiles, readFeature, type Scenario } from './gherkin.ts'
import { readExpected, show } from './values.ts'

const HERE = import.meta.dirname
const FEATURES = join(HERE, 'features')

/** Scenarios where Neo4j 2026.11 itself does not do what the TCK says. This engine does the same as Neo4j. */
export const DIFFERS: Record<string, string> = {
  'Match3 - Match fixed length patterns: [29] Fail when re-using a relationship in the same pattern': 'Neo4j returns no rows',
  'WithOrderBy4 - Order by in combination with projection and aliasing: [13] Fail on sorting by a non-projected aggregation on a variable': 'Neo4j sorts by the aggregate',
  'WithOrderBy4 - Order by in combination with projection and aliasing: [14] Fail on sorting by a non-projected aggregation on an expression': 'Neo4j sorts by the aggregate',
  'List11 - Create a list from a range: [5] Fail on invalid argument types for `range()`': 'Neo4j rejects the literal when it compiles the query',
  'TypeConversion4 - To String: [10] Fail `toString()` on invalid types': 'Neo4j converts any value',
}
export function differs(s: Scenario): string | null {
  const name = `${s.feature}: ${s.name}`
  const key = Object.keys(DIFFERS).find((k) => name.startsWith(k))
  return key === undefined ? null : DIFFERS[key]!
}

interface Result {
  columns: readonly string[]
  rows: string[][]
}

async function run(engine: Engine, text: string, params: ReadonlyMap<string, unknown>, anyOrder = false): Promise<Result> {
  const x = engine.run(text, params)
  const rows: string[][] = []
  await x.pull(Infinity, (values, ctx) => rows.push(values.map((v) => show(v, ctx.tx, anyOrder))))
  return { columns: x.columns, rows }
}
/** Value of an expression, used for parameters and procedure tables. */
async function evaluate(engine: Engine, expr: string): Promise<unknown> {
  let out: unknown
  await engine.run(`RETURN ${expr}`, new Map()).pull(Infinity, ([v]) => (out = v))
  return out
}

function snapshot(g: Graph): { nodes: Set<number>; rels: Set<number>; labels: Set<string>; properties: Set<string> } {
  const nodes = new Set<number>(), rels = new Set<number>(), labels = new Set<string>(), properties = new Set<string>()
  for (const r of g.nodes) {
    nodes.add(r.id)
    for (const l of r.labels.names) labels.add(l)
    r.shape.keys.forEach((k, i) => properties.add(`n${r.id} ${k} ${String(groupKey(r.values[i]))}`))
  }
  for (const r of g.rels) {
    rels.add(r.id)
    r.shape.keys.forEach((k, i) => properties.add(`r${r.id} ${k} ${String(groupKey(r.values[i]))}`))
  }
  return { nodes, rels, labels, properties }
}
function sideEffects(a: ReturnType<typeof snapshot>, b: ReturnType<typeof snapshot>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [name, key] of [['nodes', 'nodes'], ['relationships', 'rels'], ['labels', 'labels'], ['properties', 'properties']] as const) {
    const x = a[key] as Set<unknown>, y = b[key] as Set<unknown>
    const more = [...y].filter((v) => !x.has(v)).length, less = [...x].filter((v) => !y.has(v)).length
    if (more > 0) out[`+${name}`] = more
    if (less > 0) out[`-${name}`] = less
  }
  return out
}
const text = (r: Record<string, number>): string => Object.entries(r).map(([k, v]) => `${k} ${v}`).sort().join(', ')

async function defineProcedure(engine: Engine, signature: string, table: string[][]): Promise<void> {
  const m = /^(\S+?)\((.*?)\)\s*::\s*\((.*)\)\s*:$/.exec(signature)
  if (!m) throw new Error(`Cannot read this signature: ${signature}`)
  const fields = (s: string): { name: string; type: string }[] => s.split(',').filter((x) => x.trim() !== '').map((f) => {
    const [name, type] = f.split('::').map((x) => x.trim())
    return { name: name!, type: type!.replace('?', '') }
  })
  const args = fields(m[2]!), yields = fields(m[3]!)
  const rows: unknown[][] = []
  for (const r of table.slice(1)) rows.push(await Promise.all(r.map((c) => evaluate(engine, c))))
  const p: Procedure = {
    name: m[1]!, description: '', mode: 'READ', args, yields: yields.length === 0 ? null : yields,
    run: (values) => rows.filter((r) => args.every((_, i) => groupKey(r[i]) === groupKey(values[i]))).map((r) => r.slice(args.length)),
  }
  engine.procedures.set(p.name, p)
}

/** Runs one scenario. Throws when the outcome is not the expected one. */
export async function runScenario(s: Scenario): Promise<void> {
  const engine = new Engine()
  const params = new Map<string, unknown>()
  let result: Result | null = null
  let error: unknown = null
  let query = ''
  let before = snapshot(engine.graph)
  let checked = true
  const attempt = async (anyOrder: boolean): Promise<void> => {
    result = null
    error = null
    try {
      result = await run(engine, query, params, anyOrder)
    } catch (e) {
      error = e
    }
  }
  const expectRows = (table: string[][], ordered: boolean, anyOrder: boolean): void => {
    if (error) throw error instanceof Error ? error : new Error(String(error))
    const head = table[0] ?? []
    const want = table.slice(1).map((r) => r.map((c) => readExpected(c, anyOrder)))
    const got = result!
    // A header without columns stands for a statement that returns nothing.
    const order = head.map((h) => got.columns.indexOf(h))
    if (head.length !== got.columns.length || order.includes(-1)) throw new Error(`Columns are ${got.columns.join(' | ')} but should be ${head.join(' | ')}`)
    const a = want.map((r) => r.join(' | ')), b = got.rows.map((r) => order.map((i) => r[i]).join(' | '))
    if (!ordered) {
      a.sort()
      b.sort()
    }
    if (a.length !== b.length || a.some((x, i) => x !== b[i])) throw new Error(`Rows are\n  ${b.join('\n  ')}\nbut should be\n  ${a.join('\n  ')}`)
  }
  try {
    for (const step of s.steps) {
      const t = step.text
      let m: RegExpExecArray | null
      if (t === 'an empty graph' || t === 'any graph') continue
      if ((m = /^the (binary-tree-\d) graph$/.exec(t))) {
        await run(engine, readFileSync(join(HERE, 'graphs', m[1]!, `${m[1]!}.cypher`), 'utf8'), params)
      } else if (t === 'having executed:') await run(engine, step.doc!, params)
      else if (t === 'parameters are:') for (const [k, v] of step.table!) params.set(k!, await evaluate(engine, v!))
      else if ((m = /^there exists a procedure (.*)$/.exec(t))) await defineProcedure(engine, m[1]!, step.table!)
      else if (t === 'executing query:' || t === 'executing control query:') {
        if (!checked) throw error instanceof Error ? error : new Error('The outcome of the query was not checked')
        query = step.doc!
        before = snapshot(engine.graph)
        await attempt(s.steps.some((x) => x.text.includes('ignoring element order')))
        checked = false
      } else if ((m = /^the result should be, in (any )?order:$/.exec(t)) || (m = /^the result should be \(ignoring element order for lists\):$/.exec(t))) {
        expectRows(step.table!, t.endsWith('in order:'), t.includes('ignoring'))
        checked = true
      } else if (t === 'the result should be, in order (ignoring element order for lists):') {
        expectRows(step.table!, true, true)
        checked = true
      } else if (t === 'the result should be empty') {
        if (error) throw error instanceof Error ? error : new Error(String(error))
        if (result!.rows.length > 0) throw new Error(`There should be no rows, but there are ${result!.rows.length}`)
        checked = true
      } else if (t === 'no side effects' || t === 'the side effects should be:') {
        if (error) throw error instanceof Error ? error : new Error(String(error))
        const want = Object.fromEntries((step.table ?? []).filter((r) => r[1] !== '0').map(([k, v]) => [k!, Number(v)]))
        const got = sideEffects(before, snapshot(engine.graph))
        if (text(want) !== text(got)) throw new Error(`Side effects are "${text(got)}" but should be "${text(want)}"`)
      } else if ((m = /^an? (\w+) should be raised at (compile time|runtime|any time): (\S+)$/.exec(t))) {
        checked = true
        if (!error) throw new Error(`There should be a ${m[1]!} (${m[3]!}), but the query returned ${result!.rows.length} rows`)
        if (!(error instanceof Neo4jError)) throw error instanceof Error ? error : new Error(String(error))
        const phase = error.compileTime ? 'compile time' : 'runtime'
        if (m[3] !== '*' && error.detail !== m[3]) throw new Error(`The failure is ${error.detail} but should be ${m[3]!}: ${error.message}`)
        if (m[2] !== 'any time' && phase !== m[2]) throw new Error(`The failure came at ${phase} instead of ${m[2]!}: ${error.message}`)
      } else throw new Error(`Unknown step: ${t}`)
    }
    if (!checked) throw error instanceof Error ? error : new Error('The outcome of the query was not checked')
  } catch (e) {
    if (e instanceof Error && !e.message.startsWith('Query:')) e.message = `Query: ${query}\n${e.message}`
    throw e
  } finally {
    await engine.close()
  }
}

export function scenarios(part = ''): Scenario[] {
  return featureFiles(FEATURES).filter((f) => f.includes(part)).flatMap(readFeature)
}

// node test/tck/run.ts [part of a path] [part of a scenario name]
if (process.argv[1] === import.meta.filename) {
  const [, , part = '', only = ''] = process.argv
  let good = 0, other = 0
  const bad: { s: Scenario; e: unknown }[] = []
  for (const s of scenarios(part).filter((x) => x.name.includes(only))) {
    const known = differs(s)
    try {
      await runScenario(s)
      if (known) bad.push({ s, e: new Error(`This passes now, but is listed as different: ${known}`) })
      else good++
    } catch (e) {
      if (known) other++
      else bad.push({ s, e })
    }
  }
  const limit = Number(process.env['LIMIT'] ?? 20)
  for (const { s, e } of bad.slice(0, limit)) {
    const known = e instanceof Neo4jError || (e instanceof Error && e.constructor === Error)
    console.log(`\n--- ${s.feature}: ${s.name}\n${known ? (e as Error).message : (e as Error).stack}`)
  }
  console.log(`\n${good} passed, ${bad.length} failed, ${other} differ from the TCK in the same way as Neo4j`)
  process.exitCode = bad.length > 0 ? 1 : 0
}
