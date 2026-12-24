import type { Exec } from '../cypher/exec.ts'
import type { Plan } from '../cypher/operators.ts'
import { NEO4J_VERSION } from '../cypher/procedures.ts'

/** The plan in the form drivers read, with the text table that shells print. */
export function planTree(plan: Plan, profile: Exec['profile'], columns: readonly string[], float: (v: number) => unknown): Record<string, unknown> {
  let id = 0
  const build = (p: Plan): Record<string, unknown> => {
    const args: Record<string, unknown> = { Details: p.details, EstimatedRows: float(p.rows), Id: id++ }
    const seen = profile?.get(p)
    return {
      operatorType: `${p.name}@neo4j`, identifiers: [], args,
      ...(profile ? { rows: seen?.rows ?? 0, dbHits: seen?.hits ?? 0 } : {}),
      children: p.inputs.map(build),
    }
  }
  const inner = build(plan)
  const root = plan.name === 'ProduceResults' ? inner
    : { ...inner, operatorType: 'ProduceResults@neo4j', args: { Details: columns.join(', '), EstimatedRows: float(plan.rows), Id: id++ }, children: [inner] }
  Object.assign(root['args'] as object, { planner: 'COST', 'planner-impl': 'IDP', 'planner-version': NEO4J_VERSION, runtime: 'SLOTTED', 'runtime-impl': 'SLOTTED', 'runtime-version': NEO4J_VERSION, version: '25', 'string-representation': table(plan, profile) })
  return root
}

/** Draws the steps of a plan, the last one first. */
export function table(plan: Plan, profile: Exec['profile']): string {
  const head = ['Operator', 'Details', 'Estimated Rows', ...(profile ? ['Rows'] : [])]
  const rows: string[][] = []
  const walk = (p: Plan, depth: number): void => {
    rows.push([`${'| '.repeat(depth)}+${p.name}`, p.details.length > 100 ? `${p.details.slice(0, 99)}…` : p.details, String(Math.round(p.rows)), ...(profile ? [String(profile.get(p)?.rows ?? 0)] : [])])
    // The first input goes straight down; others are drawn beside it.
    p.inputs.slice(1).forEach((c) => walk(c, depth + 1))
    if (p.inputs[0]) walk(p.inputs[0], depth)
  }
  walk(plan, 0)
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)))
  const line = `+${widths.map((w) => '-'.repeat(w + 2)).join('+')}+`
  const text = (r: string[]): string => `|${r.map((c, i) => ` ${i > 1 ? c.padStart(widths[i]!) : c.padEnd(widths[i]!)} `).join('|')}|`
  return `Planner COST\n\nRuntime SLOTTED\n\n${line}\n${text(head)}\n${line}\n${rows.map(text).join('\n')}\n${line}\n`
}
