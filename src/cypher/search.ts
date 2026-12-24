import { Neo4jError, syntaxError, typeError } from '../errors.ts'
import { ANALYZERS, type Analyzer, type FullTextIndex } from '../store/fulltext.ts'
import type { SchemaIndex } from '../store/graph.ts'
import type { NodeRecord, RelRecord } from '../store/records.ts'
import { toFloats, type VectorIndex } from '../store/vector.ts'
import { debugValue } from '../values/format.ts'
import { mkFloat } from '../values/int.ts'
import { type Exec, type Fn, type Row, type RowSource, YIELD } from './exec.ts'
import { Plan, rowCount } from './operators.ts'

type Rec = NodeRecord | RelRecord

/** Everything a full-text index finds, best first. */
export function rankText(ctx: Exec, index: SchemaIndex, query: string, analyzer?: Analyzer): { rec: Rec; score: number }[] {
  const { base, own, hides } = ctx.tx.rankedIndex(index)
  const find = (d: FullTextIndex): [Rec, number][] => [...(analyzer ? d.search(query, analyzer) : d.search(query))]
  const hits = find(base as FullTextIndex).filter(([r]) => !hides(r))
  if (own) for (const h of find(own as FullTextIndex)) hits.push(h)
  return hits.map(([rec, score]) => ({ rec, score })).sort((a, b) => b.score - a.score || a.rec.id - b.rec.id)
}

/** The `count` vectors nearest to `query`, best first. With `accept`, the nearest of those that it lets through. */
export function rankVectors(ctx: Exec, index: SchemaIndex, query: Float32Array, count: number, accept?: (rec: Rec) => boolean): { rec: Rec; score: number }[] {
  const { base, own, hides } = ctx.tx.rankedIndex(index)
  const hits = (base as VectorIndex).nearest(query, count, (r) => !hides(r) && (accept === undefined || accept(r)), accept !== undefined)
  if (own) for (const h of (own as VectorIndex).nearest(query, count, accept)) hits.push(h)
  return hits.sort((a, b) => b.score - a.score || a.rec.id - b.rec.id).slice(0, count)
}

export interface IndexQuery {
  kind: 'VECTOR' | 'FULLTEXT'
  entity: 'NODE' | 'RELATIONSHIP'
  /** Variable that takes the hits, for messages. */
  name: string
  index: string
  query: Fn
  analyzer: Fn | null
  /** Filter on the indexed properties. It reads the candidate from `slot`. */
  where: Fn | null
  /** Properties that the filter reads. */
  filtered: readonly string[]
  skip: Fn | null
  limit: Fn
}

/** The `SEARCH` part of a MATCH: finds the best hits of an index for each row. */
export class IndexSearch extends Plan {
  readonly name: string
  readonly child: Plan
  readonly spec: IndexQuery
  readonly slot: number
  readonly score: number | null
  constructor(child: Plan, spec: IndexQuery, slot: number, score: number | null) {
    super([child], true)
    this.name = `${spec.entity === 'NODE' ? 'Node' : 'Relationship'}${spec.kind === 'VECTOR' ? 'Vector' : 'Fulltext'}IndexSearch`
    this.child = child
    this.spec = spec
    this.slot = slot
    this.score = score
  }
  start(ctx: Exec, arg: Row): RowSource {
    const { slot, score } = this
    const input = this.child.open(ctx, arg)
    let row: Row | null = null
    let hits: { rec: Rec; score: number }[] = []
    let i = 0
    return {
      next: () => {
        for (;;) {
          if (ctx.tick()) return YIELD
          if (i < hits.length) {
            const out = row!.slice(), hit = hits[i++]!
            out[slot] = hit.rec
            if (score !== null) out[score] = mkFloat(hit.score)
            return out
          }
          const next = input.next()
          if (next === null || next === YIELD) return next
          row = next
          hits = this.#find(row, ctx)
          i = 0
        }
      },
      close: () => input.close?.(),
    }
  }
  #find(row: Row, ctx: Exec): { rec: Rec; score: number }[] {
    const { kind, entity, name, index: indexName, query, analyzer, where, filtered, skip, limit } = this.spec
    const index = ctx.tx.graph.indexes.get(indexName)
    if (!index) throw new Neo4jError('Neo.ClientError.Schema.IndexNotFound', `22N69: The index '${indexName}' does not exist.`, { gqlStatus: '22N69', description: `error: data exception - index does not exist. The index '${indexName}' does not exist.` })
    const wrong = (message: string): Neo4jError => new Neo4jError('Neo.ClientError.Statement.ArgumentError', message, { gqlStatus: '22N03' })
    if (index.def.kind !== kind) throw wrong(`Expected the index \`${indexName}\` to be a ${kind.toLowerCase()} index but was a ${index.def.kind.toLowerCase()} index.`)
    if (index.def.entity !== entity) throw typeError(`Expected the value \`${name}\` to be of type ${index.def.entity}, but was of type ${entity}.`)
    if (!index.online) throw wrong(`The index '${indexName}' is still being built.`)
    const unknown = filtered.find((k) => !index.def.extra?.includes(k))
    if (unknown !== undefined) throw new Neo4jError('Neo.ClientError.Statement.PropertyNotFound', `The property \`${unknown}\` is not an additional property for vector search with filters on the vector index \`${indexName}\`.`, { gqlStatus: '22ND3' })
    const count = rowCount(limit(row, ctx), 'LIMIT: '), from = skip ? rowCount(skip(row, ctx), 'SKIP: ') : 0
    const q = query(row, ctx)
    if (q === null || count === 0) return []
    if (kind === 'FULLTEXT') {
      if (typeof q !== 'string') throw typeError(`Expected a String for the query of a fulltext index, got: ${debugValue(q)}`)
      const named = analyzer ? analyzer(row, ctx) : null
      if (named !== null && !Object.hasOwn(ANALYZERS, String(named))) throw wrong(`Could not create fulltext analyzer: ${String(named)}`)
      return rankText(ctx, index, q, named === null ? undefined : ANALYZERS[String(named)]).slice(from, from + count)
    }
    const vector = toFloats(q)
    const { dimensions } = index.data as VectorIndex
    const length = vector?.length ?? (q as unknown[]).length
    if (dimensions !== null && dimensions !== length) throw typeError(`Vector index '${indexName}' has a configured dimensionality of ${dimensions}, but the provided vector has dimension ${length}.`)
    if (vector === null || !vector.some((x) => x !== 0)) throw wrong(`Vector must only contain finite values, and have positive and finite l2-norm. Provided: ${debugValue(q)}`)
    if (!where) return rankVectors(ctx, index, vector, count)
    const candidate = row.slice()
    return rankVectors(ctx, index, vector, count, (rec) => {
      candidate[this.slot] = rec
      return where(candidate, ctx) === true
    })
  }
}

/** Refuses filters that Neo4j refuses: they may only compare the properties of what is searched. */
export function badFilter(text: string, pos: number): Neo4jError {
  return syntaxError(
    `The vector search filter predicate '${text}' must consist of one or more property predicates joined by AND, and the combined property predicates for each property must specify either an exact value (e.g. x.prop = 1), a half-bounded range (e.g. x.prop >= 1), or a bounded range (e.g. x.prop > 1 AND x.prop < 100).`,
    { offset: pos, line: 0, column: 0 },
  )
}
