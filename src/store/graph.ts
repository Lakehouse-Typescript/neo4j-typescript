import { Neo4jError } from '../errors.ts'
import type { TypeSpec } from '../cypher/types.ts'
import { compareOrder, groupKeyOf } from '../values/compare.ts'
import { Point } from '../values/spatial.ts'
import { BTree } from './btree.ts'
import { FullTextIndex } from './fulltext.ts'
import { LockManager } from './locks.ts'
import { DEAD, LabelSet, LIVE, NO_LABELS, RelList, Shape, type NodeRecord, type RelRecord } from './records.ts'
import { IdBitmap, RecordTable } from './table.ts'
import { VectorIndex, type Similarity } from './vector.ts'

/** Names with small numbers, for labels, relationship types and property keys. */
export class Tokens {
  readonly names: string[] = []
  readonly #ids = new Map<string, number>()
  /** Id of a name, or -1. */
  id(name: string): number {
    return this.#ids.get(name) ?? -1
  }
  ensure(name: string): number {
    let id = this.#ids.get(name)
    if (id === undefined) {
      id = this.names.length
      this.names.push(name)
      this.#ids.set(name, id)
    }
    return id
  }
  restore(id: number, name: string): void {
    this.names[id] = name
    this.#ids.set(name, id)
  }
}

export type EntityType = 'NODE' | 'RELATIONSHIP'
export type IndexKind = 'RANGE' | 'TEXT' | 'POINT' | 'FULLTEXT' | 'VECTOR' | 'LOOKUP'
type Rec = NodeRecord | RelRecord

export interface IndexDefinition {
  id: number
  name: string
  kind: IndexKind
  entity: EntityType
  /** Labels or relationship types. */
  tokens: string[]
  props: string[]
  /** Further properties, which filters of a vector index may use. */
  extra?: string[]
  /** Settings from OPTIONS, as plain JSON. */
  options: Record<string, unknown>
  constraint: string | null
}
/**
 * The indexes that find records by label and type, which every new database has. They are kept with the records, so
 * these entries only show that they are there.
 */
export function lookupIndexes(): IndexDefinition[] {
  const make = (id: number, name: string, entity: EntityType): IndexDefinition => ({ id, name, kind: 'LOOKUP', entity, tokens: [], props: [], options: {}, constraint: null })
  return [make(0, 'index_460996c0', 'NODE'), make(1, 'index_1b9dcc97', 'RELATIONSHIP')]
}
export type ConstraintKind = 'UNIQUE' | 'KEY' | 'EXISTENCE' | 'TYPE'
export interface ConstraintDefinition {
  id: number
  name: string
  kind: ConstraintKind
  entity: EntityType
  token: string
  props: string[]
  type: TypeSpec | null
  /** Name of the index that enforces a uniqueness constraint. */
  index: string | null
}

/** Stores what an index knows about its records; one instance for committed data, one per transaction for its changes. */
export interface IndexData {
  add(rec: Rec, values: readonly unknown[]): void
  remove(rec: Rec, values: readonly unknown[]): void
}

export class RangeData implements IndexData {
  readonly tree: BTree<unknown, Rec>
  readonly #composite: boolean
  constructor(columns: number) {
    this.#composite = columns > 1
    this.tree = new BTree<unknown, Rec>(columns > 1 ? compareTuples : compareOrder)
  }
  /** Rows that lack one of the properties are not in the index. */
  key(values: readonly unknown[]): unknown {
    for (const v of values) if (v === null || v === undefined) return undefined
    return this.#composite ? values : values[0]
  }
  add(rec: Rec, values: readonly unknown[]): void {
    const k = this.key(values)
    if (k !== undefined) this.tree.add(k, rec)
  }
  remove(rec: Rec, values: readonly unknown[]): void {
    const k = this.key(values)
    if (k !== undefined) this.tree.delete(k, rec)
  }
}
/** Composite keys. A shorter tuple works as a prefix: it sorts before every tuple it starts. */
export function compareTuples(a: unknown, b: unknown): number {
  const x = a as unknown[], y = b as unknown[]
  const n = Math.min(x.length, y.length)
  for (let i = 0; i < n; i++) {
    const c = x[i] === TUPLE_END ? (y[i] === TUPLE_END ? 0 : 1) : y[i] === TUPLE_END ? -1 : compareOrder(x[i], y[i])
    if (c !== 0) return c
  }
  return x.length - y.length
}
/** Sorts after every value, to close a prefix range. */
export const TUPLE_END = Symbol('end')

class PointData implements IndexData {
  readonly tree = new BTree<unknown, Rec>(compareOrder)
  add(rec: Rec, values: readonly unknown[]): void {
    if (values[0] instanceof Point) this.tree.add(values[0], rec)
  }
  remove(rec: Rec, values: readonly unknown[]): void {
    if (values[0] instanceof Point) this.tree.delete(values[0], rec)
  }
}

/** Substring index: records by every three-character piece of their text. */
export class TextData implements IndexData {
  readonly #grams = new Map<string, Set<Rec>>()
  readonly #values = new Map<string, Set<Rec>>()
  size = 0
  static #pieces(s: string): Set<string> {
    const out = new Set<string>()
    for (let i = 0; i + 3 <= s.length; i++) out.add(s.slice(i, i + 3))
    return out
  }
  add(rec: Rec, values: readonly unknown[]): void {
    const v = values[0]
    if (typeof v !== 'string') return
    this.size++
    addTo(this.#values, v, rec)
    for (const g of TextData.#pieces(v)) addTo(this.#grams, g, rec)
  }
  remove(rec: Rec, values: readonly unknown[]): void {
    const v = values[0]
    if (typeof v !== 'string') return
    this.size--
    removeFrom(this.#values, v, rec)
    for (const g of TextData.#pieces(v)) removeFrom(this.#grams, g, rec)
  }
  equal(text: string): Iterable<Rec> {
    return this.#values.get(text) ?? []
  }
  *all(): Iterable<Rec> {
    for (const s of this.#values.values()) yield* s
  }
  /** Records that may contain the text, or `null` when it is too short to narrow the search. */
  candidates(text: string): Rec[] | null {
    if (text.length < 3) return null
    const sets: Set<Rec>[] = []
    for (const g of TextData.#pieces(text)) {
      const s = this.#grams.get(g)
      if (!s) return []
      sets.push(s)
    }
    sets.sort((a, b) => a.size - b.size)
    const rest = sets.slice(1, 4)
    return [...sets[0]!].filter((r) => rest.every((s) => s.has(r)))
  }
}
function addTo<K>(m: Map<K, Set<Rec>>, k: K, rec: Rec): void {
  let s = m.get(k)
  if (!s) m.set(k, (s = new Set()))
  s.add(rec)
}
function removeFrom<K>(m: Map<K, Set<Rec>>, k: K, rec: Rec): void {
  const s = m.get(k)
  if (s?.delete(rec) && s.size === 0) m.delete(k)
}

/** A schema index with its committed content. */
export class SchemaIndex {
  readonly def: IndexDefinition
  readonly data: IndexData
  /** Label or type ids, kept in step with `def.tokens`. */
  readonly tokenIds: number[]
  readCount = 0
  lastRead: number | null = null
  /** Highest record id the first fill has reached. Records above it are left to the fill. */
  filled = Infinity
  /** Why the index cannot be used. */
  failure: string | null = null
  constructor(def: IndexDefinition, tokenIds: number[]) {
    this.def = def
    this.tokenIds = tokenIds
    this.data = this.newData()
  }
  get online(): boolean {
    return this.filled === Infinity && this.failure === null
  }
  get unique(): boolean {
    return this.def.constraint !== null
  }
  newData(): IndexData {
    const { kind, props, options } = this.def
    switch (kind) {
      case 'RANGE': return new RangeData(props.length)
      case 'POINT': return new PointData()
      case 'TEXT': return new TextData()
      case 'FULLTEXT': return new FullTextIndex(props, String(options['fulltext.analyzer'] ?? 'standard-no-stop-words'))
      case 'VECTOR': return new VectorIndex(
        options['vector.dimensions'] === undefined ? null : Number(options['vector.dimensions']),
        String(options['vector.similarity_function'] ?? 'cosine').toLowerCase() as Similarity,
        Number(options['vector.hnsw.m'] ?? 16), Number(options['vector.hnsw.ef_construction'] ?? 100),
      )
      case 'LOOKUP': return { add() {}, remove() {} }
    }
  }
  touch(): void {
    this.readCount++
    this.lastRead = Date.now()
  }
}

/** The committed graph, held in memory. Only {@link Transaction} changes it. */
export class Graph {
  readonly labels = new Tokens()
  readonly types = new Tokens()
  readonly keys = new Tokens()
  readonly nodes = new RecordTable<NodeRecord>()
  readonly rels = new RecordTable<RelRecord>()
  readonly byLabel: (IdBitmap | undefined)[] = []
  readonly byType: (IdBitmap | undefined)[] = []
  readonly indexes = new Map<string, SchemaIndex>()
  readonly constraints = new Map<string, ConstraintDefinition>()
  readonly locks = new LockManager()
  nextNodeId = 0
  nextRelId = 0
  nextSchemaId = 1
  /** Changes with every schema change, so cached plans can be dropped. */
  schemaVersion = 0
  /** Id of the last committed transaction. */
  lastTxId = 0
  /** Counts applied transactions, to notice that something may have changed. */
  commits = 0
  readonly #labelSets = new Map<string, LabelSet>([['', NO_LABELS]])
  #nodeIndexes: SchemaIndex[][] = []
  #relIndexes: SchemaIndex[][] = []
  #nodeConstraints: ConstraintDefinition[][] = []
  #relConstraints: ConstraintDefinition[][] = []

  /** Interned label set. Labels are reported in the order they were first used. */
  labelSet(ids: readonly number[]): LabelSet {
    const sorted = [...new Set(ids)].sort((a, b) => a - b)
    const key = sorted.join(',')
    let set = this.#labelSets.get(key)
    if (!set) {
      set = new LabelSet(sorted, sorted.map((i) => this.labels.names[i]!))
      this.#labelSets.set(key, set)
    }
    return set
  }

  // ---------------------------------------------------------------- schema
  addIndex(def: IndexDefinition, built?: SchemaIndex): SchemaIndex {
    const tokens = def.entity === 'NODE' ? this.labels : this.types
    const index = built ?? new SchemaIndex(def, def.tokens.map((t) => tokens.ensure(t)))
    this.indexes.set(def.name, index)
    this.nextSchemaId = Math.max(this.nextSchemaId, def.id + 1)
    this.#schemaChanged()
    return index
  }
  /** Adds existing records to a new index. Returns `true` when done; call again to go on after `ms` milliseconds. */
  fillIndex(index: SchemaIndex, ms: number): boolean {
    const end = performance.now() + ms
    const node = index.def.entity === 'NODE'
    const bits = index.tokenIds.map((t) => (node ? this.byLabel : this.byType)[t])
    const last = node ? this.nextNodeId : this.nextRelId
    let id = index.filled + 1
    for (let n = 0; id < last; id++) {
      if (!bits.some((b) => b?.has(id))) continue
      const rec = node ? this.nodes.get(id) : this.rels.get(id)
      if (rec) index.data.add(rec, indexValues(index, rec.shape, rec.values))
      if ((++n & 255) === 0 && performance.now() > end) {
        index.filled = id
        return false
      }
    }
    index.filled = Infinity
    this.schemaVersion++
    return true
  }
  dropIndex(name: string): void {
    this.indexes.delete(name)
    this.#schemaChanged()
  }
  addConstraint(def: ConstraintDefinition): void {
    ;(def.entity === 'NODE' ? this.labels : this.types).ensure(def.token)
    this.constraints.set(def.name, def)
    this.nextSchemaId = Math.max(this.nextSchemaId, def.id + 1)
    this.#schemaChanged()
  }
  dropConstraint(name: string): void {
    this.constraints.delete(name)
    this.#schemaChanged()
  }
  #schemaChanged(): void {
    this.schemaVersion++
    this.#nodeIndexes = []
    this.#relIndexes = []
    this.#nodeConstraints = []
    this.#relConstraints = []
    for (const index of this.indexes.values()) {
      const target = index.def.entity === 'NODE' ? this.#nodeIndexes : this.#relIndexes
      for (const t of index.tokenIds) (target[t] ??= []).push(index)
    }
    for (const c of this.constraints.values()) {
      const node = c.entity === 'NODE'
      ;((node ? this.#nodeConstraints : this.#relConstraints)[(node ? this.labels : this.types).id(c.token)] ??= []).push(c)
    }
  }
  /** Indexes on a label or a relationship type. */
  indexesOn(entity: EntityType, token: number): readonly SchemaIndex[] {
    return (entity === 'NODE' ? this.#nodeIndexes : this.#relIndexes)[token] ?? NONE
  }
  constraintsOn(entity: EntityType, token: number): readonly ConstraintDefinition[] {
    return (entity === 'NODE' ? this.#nodeConstraints : this.#relConstraints)[token] ?? NONE
  }

  // ---------------------------------------------------------------- committed changes
  /** Indexes that cover a record with these labels. An index over several labels appears once. */
  indexesOf(rec: Rec, labels: LabelSet): readonly SchemaIndex[] {
    if ('type' in rec) return this.indexesOn('RELATIONSHIP', rec.type)
    const ids = labels.ids
    if (ids.length === 1) return this.indexesOn('NODE', ids[0]!)
    let out: SchemaIndex[] | null = null
    for (const id of ids) for (const index of this.indexesOn('NODE', id)) if (!out?.includes(index)) (out ??= []).push(index)
    return out ?? NONE
  }
  #indexRecord(rec: Rec, labels: LabelSet, shape: Shape, values: unknown[], add: boolean): void {
    for (const index of this.indexesOf(rec, labels)) {
      if (rec.id > index.filled) continue
      const row = indexValues(index, shape, values)
      if (add) index.data.add(rec, row)
      else index.data.remove(rec, row)
    }
  }
  readonly #shapes = new Set<Shape>()
  #lastShape: Shape = Shape.EMPTY
  /** Property keys in the order they first appeared. */
  propertyKeys(): string[] {
    return [...this.keys.names]
  }
  #noteKeys(shape: Shape): void {
    if (shape === this.#lastShape) return
    this.#lastShape = shape
    if (this.#shapes.has(shape)) return
    this.#shapes.add(shape)
    for (const k of shape.keys) this.keys.ensure(k)
  }
  /** Puts a new node into the graph. */
  linkNode(n: NodeRecord): void {
    this.#noteKeys(n.shape)
    n.state = LIVE
    this.nodes.set(n)
    if (n.id >= this.nextNodeId) this.nextNodeId = n.id + 1
    for (const l of n.labels.ids) (this.byLabel[l] ??= new IdBitmap()).add(n.id)
    this.#indexRecord(n, n.labels, n.shape, n.values, true)
  }
  linkRel(r: RelRecord): void {
    this.#noteKeys(r.shape)
    r.state = LIVE
    this.rels.set(r)
    if (r.id >= this.nextRelId) this.nextRelId = r.id + 1
    ;(this.byType[r.type] ??= new IdBitmap()).add(r.id)
    r.outPos = append(r.start, 'outs', r)
    r.inPos = append(r.end, 'ins', r)
    r.start.outMask |= r.end.neighborBit
    r.end.inMask |= r.start.neighborBit
    this.#indexRecord(r, NO_LABELS, r.shape, r.values, true)
  }
  changeNode(n: NodeRecord, labels: LabelSet, shape: Shape, values: unknown[]): void {
    this.#noteKeys(shape)
    this.#reindex(n, n.labels, labels, shape, values)
    if (labels !== n.labels) {
      for (const l of n.labels.ids) if (!labels.has(l)) this.byLabel[l]?.delete(n.id)
      for (const l of labels.ids) if (!n.labels.has(l)) (this.byLabel[l] ??= new IdBitmap()).add(n.id)
    }
    n.labels = labels
    n.shape = shape
    n.values = values
  }
  changeRel(r: RelRecord, shape: Shape, values: unknown[]): void {
    this.#noteKeys(shape)
    this.#reindex(r, NO_LABELS, NO_LABELS, shape, values)
    r.shape = shape
    r.values = values
  }
  #reindex(rec: Rec, before: LabelSet, after: LabelSet, shape: Shape, values: unknown[]): void {
    const old = this.indexesOf(rec, before)
    const now = after === before ? old : this.indexesOf(rec, after)
    if (old.length === 0 && now.length === 0) return
    for (const index of old) {
      if (rec.id > index.filled) continue
      const a = indexValues(index, rec.shape, rec.values)
      if (now.includes(index)) {
        const b = indexValues(index, shape, values)
        if (a.every((x, i) => x === b[i])) continue
        index.data.remove(rec, a)
        index.data.add(rec, b)
      } else index.data.remove(rec, a)
    }
    for (const index of now) if (!old.includes(index) && rec.id <= index.filled) index.data.add(rec, indexValues(index, shape, values))
  }
  unlinkNode(n: NodeRecord): void {
    this.#indexRecord(n, n.labels, n.shape, n.values, false)
    for (const l of n.labels.ids) this.byLabel[l]?.delete(n.id)
    this.nodes.delete(n.id)
    n.state = DEAD
  }
  unlinkRel(r: RelRecord): void {
    this.#indexRecord(r, NO_LABELS, r.shape, r.values, false)
    this.byType[r.type]?.delete(r.id)
    remove(r.start.outs!, r, r.outPos, true)
    remove(r.end.ins!, r, r.inPos, false)
    // Other edges may share a bit. Clear the mask only when the whole side is empty.
    if (r.start.outs!.length === 0) r.start.outMask = 0
    if (r.end.ins!.length === 0) r.end.inMask = 0
    this.rels.delete(r.id)
    r.state = DEAD
  }

  // ---------------------------------------------------------------- statistics for the planner
  labelCount(id: number): number {
    return this.byLabel[id]?.size ?? 0
  }
  typeCount(id: number): number {
    return this.byType[id]?.size ?? 0
  }
}
const NONE: readonly never[] = []

/** Values of an index's properties, `null` where the record has none. */
export function indexValues(index: SchemaIndex, shape: Shape, values: readonly unknown[]): unknown[] {
  return index.def.props.map((p) => {
    const i = shape.slot(p)
    return i < 0 ? null : values[i]
  })
}

/** Adds to the list for the type of `r`. `lists` is replaced rather than extended, which keeps it as small as it can be. */
function append(n: NodeRecord, side: 'outs' | 'ins', r: RelRecord): number {
  const lists = n[side]
  if (lists !== null) for (let i = 0; i < lists.length; i++) if (lists[i]!.type === r.type) return lists[i]!.add(r)
  const list = new RelList(r.type)
  n[side] = lists === null || lists.length === 0 ? [list] : lists.concat([list])
  return list.add(r)
}
function remove(lists: RelList[], r: RelRecord, pos: number, out: boolean): void {
  const at = lists.findIndex((l) => l.type === r.type)
  const list = lists[at]!
  list.items[pos] = null
  list.live--
  if (list.live === 0) {
    lists.splice(at, 1)
    return
  }
  if (list.size > 32 && list.live * 2 < list.size) {
    // A new array, so readers in the middle of the old one are not disturbed.
    const items: RelRecord[] = []
    for (const x of list.items) {
      if (x === null) continue
      if (out) x.outPos = items.length
      else x.inPos = items.length
      items.push(x)
    }
    list.items = items
    list.size = items.length
  }
}

/** Lock key for a value under a uniqueness constraint. */
export function uniqueLockKey(index: SchemaIndex, values: readonly unknown[]): string {
  return `u${index.def.id}:${String(groupKeyOf([null, ...values]))}`
}

export function schemaError(code: string, message: string): Neo4jError {
  return new Neo4jError(`Neo.ClientError.Schema.${code}`, message, { gqlStatus: '22N71' })
}
