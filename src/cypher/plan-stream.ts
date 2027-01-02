import type { SetItem } from './ast.ts'
import { type Exec, type Fn, type Row, YIELD } from './exec.ts'
import { Aggregate, Foreach, Merge, type Plan, Sort, Write } from './operators.ts'
import { Scope } from './scope.ts'
import { exprKey } from './walk.ts'

/** Neighbouring properties of one thing are set in one go, so `SET n.x = n.y, n.y = n.x` swaps them. */
export function together(items: readonly SetItem[]): SetItem[][] {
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

/** Lets writes pass rows on one by one where nothing could notice the difference. */
export function streamWrites(plan: Plan, readsAbove: boolean): void {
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

/** Runs a nested plan without pausing. Returns `false` when `each` stopped it. */
const VOLATILE = new Set(['rand', 'randomuuid', 'datetime', 'time', 'localtime', 'localdatetime', 'date', 'timestamp'])

/** Whether a subquery uses a variable from outside, or something that is different each time. */
export function dependsOnRow(part: unknown, scope: Scope): boolean {
  if (typeof part !== 'object' || part === null) return false
  if (Array.isArray(part)) return part.some((x) => dependsOnRow(x, scope))
  const o = part as Record<string, unknown>
  const { name } = o
  if (typeof name === 'string' && (scope.get(name) || (o['k'] === 'fn' && VOLATILE.has(name.toLowerCase())))) return true
  if (o['star'] === true && scope.vars.size > 0) return true
  return Object.values(o).some((x) => dependsOnRow(x, scope))
}

/** Keeps the value of an expression while the transaction has changed nothing. */
export function oncePerStatement(f: Fn): Fn {
  const known = new WeakMap<Exec, { value: unknown }>()
  return (row, ctx) => {
    if (ctx.tx.hasChanges) return f(row, ctx)
    let k = known.get(ctx)
    if (!k) known.set(ctx, (k = { value: f(row, ctx) }))
    return k.value
  }
}

export function drain(plan: Plan, row: Row, ctx: Exec, each: (row: Row) => boolean): boolean {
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
