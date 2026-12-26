import { matchesType, scalarTypeOf, typeSpecName } from '../cypher/types.ts'
import { Neo4jError, entityNotFound } from '../errors.ts'
import { equals } from '../values/compare.ts'
import { formatValue } from '../values/format.ts'
import { FullTextIndex } from './fulltext.ts'
import { type ConstraintDefinition, type Graph, type IndexDefinition, indexValues, type IndexData, RangeData, type SchemaIndex, TextData, uniqueLockKey } from './graph.ts'
import type { LockHolder, LockMode } from './locks.ts'
import { DEAD, type LabelSet, LIVE, NEW, NO_LABELS, NodeRecord, Pending, type RelList, RelRecord, Shape } from './records.ts'
import { BitmapCursor, type Cursor } from './table.ts'

type Rec = NodeRecord | RelRecord

/** Counters reported in a query summary. */
export class WriteCounters {
  nodesCreated = 0
  nodesDeleted = 0
  relationshipsCreated = 0
  relationshipsDeleted = 0
  propertiesSet = 0
  labelsAdded = 0
  labelsRemoved = 0
  indexesAdded = 0
  indexesRemoved = 0
  constraintsAdded = 0
  constraintsRemoved = 0
  systemUpdates = 0
}

interface Added {
  outs: RelRecord[] | null
  ins: RelRecord[] | null
}

/** Index content for records this transaction has changed. */
class Overlay {
  readonly data: IndexData
  readonly #rows = new Map<Rec, unknown[]>()
  constructor(data: IndexData) {
    this.data = data
  }
  set(rec: Rec, row: unknown[] | null): void {
    const old = this.#rows.get(rec)
    if (old) {
      this.data.remove(rec, old)
      this.#rows.delete(rec)
    }
    if (row) {
      this.data.add(rec, row)
      this.#rows.set(rec, row)
    }
  }
}

const SCHEMA_LOCK = 'schema'

export type SchemaChange =
  /** `built` holds the content when it was needed to check a constraint. */
  | { k: 'addIndex'; def: IndexDefinition; built?: SchemaIndex }
  | { k: 'dropIndex'; name: string }
  | { k: 'addConstraint'; def: ConstraintDefinition }
  | { k: 'dropConstraint'; name: string }

/**
 * A unit of work with read committed isolation. Changes stay in the transaction until commit;
 * reads see committed data plus the transaction's own changes.
 */
export class Transaction implements LockHolder {
  readonly graph: Graph
  readonly lockKeys: unknown[] = []
  waitingFor: Set<object> | null = null
  state: 'open' | 'committing' | 'committed' | 'rolledBack' = 'open'

  /** Nodes and relationships created here, in order. Entries turn DEAD when deleted again. */
  readonly newNodes: NodeRecord[] = []
  readonly newRels: RelRecord[] = []
  /** Committed records with pending changes. */
  readonly dirtyNodes = new Set<NodeRecord>()
  readonly dirtyRels = new Set<RelRecord>()
  readonly #added = new Map<NodeRecord, Added>()
  readonly #overlays = new Map<SchemaIndex, Overlay>()
  #labelSets: Map<number, Set<NodeRecord>> | null = null
  hasChanges = false
  /** Counts changes, to notice whether something that was read before still holds. */
  changes = 0
  counters = new WriteCounters()
  /** Set for read-only access. */
  readOnly = false

  constructor(graph: Graph) {
    this.graph = graph
  }

  // ---------------------------------------------------------------- reading records
  /** Pending state of a record if this transaction has one. */
  #own(rec: Rec): Pending | null {
    const p = rec.pending
    return p !== null && p.tx === this ? p : null
  }
  /** Whether the record exists for this transaction. */
  exists(rec: Rec): boolean {
    if (rec.state === DEAD) return false
    const p = rec.pending
    return p === null || p.tx !== this || !p.deleted
  }
  /** Whether this transaction deleted the record. Setting its properties is then ignored, as Neo4j does; reading it fails. */
  #deletedHere(rec: Rec): boolean {
    if (rec.pending !== null) return rec.pending.tx === this && rec.pending.deleted
    return rec.state === DEAD && ('type' in rec ? this.#droppedRels.has(rec) : this.#removedNodes.has(rec))
  }
  #gone(rec: Rec): Neo4jError {
    return entityNotFound(`${'type' in rec ? 'Relationship' : 'Node'} with id ${rec.id} has been deleted in this transaction`)
  }
  labels(n: NodeRecord): LabelSet {
    if (n.pending === null && n.state !== DEAD) return n.labels
    if (!this.exists(n)) throw this.#gone(n)
    return this.#own(n)?.labels ?? n.labels
  }
  /** Value of a property, or `null`. */
  prop(rec: Rec, key: string): unknown {
    const p = rec.pending
    if (p !== null && p.tx === this) {
      if (p.deleted) throw this.#gone(rec)
      const i = p.shape.slot(key)
      return i < 0 ? null : p.values[i]
    }
    if (rec.state === DEAD) {
      if (this.hasChanges) throw this.#gone(rec)
      return null
    }
    const i = rec.shape.slot(key)
    return i < 0 ? null : rec.values[i]
  }
  /** Keys and values of all properties. */
  props(rec: Rec): { shape: Shape; values: readonly unknown[] } {
    if (rec.pending === null && rec.state !== DEAD) return rec
    if (!this.exists(rec)) throw this.#gone(rec)
    return this.#own(rec) ?? rec
  }

  // ---------------------------------------------------------------- scans
  allNodes(): Cursor<NodeRecord> {
    const base = this.graph.nodes.cursor()
    return this.hasChanges ? new OwnCursor(this, base, this.newNodes) : base
  }
  allRels(): Cursor<RelRecord> {
    const base = this.graph.rels.cursor()
    return this.hasChanges ? new OwnCursor(this, base, this.newRels) : base
  }
  nodesByLabel(label: number): Cursor<NodeRecord> {
    const bits = this.graph.byLabel[label]
    const base: Cursor<NodeRecord> = bits ? new BitmapCursor(bits, this.graph.nodes) : EMPTY
    if (!this.hasChanges) return base
    if (!this.#labelSets) {
      this.#labelSets = new Map()
      for (const n of this.newNodes) if (n.state === NEW) this.#trackLabels(n, NO_LABELS, n.labels)
      for (const n of this.dirtyNodes) if (!n.pending!.deleted) this.#trackLabels(n, NO_LABELS, n.pending!.labels)
    }
    // Changed nodes come from the transaction's own sets, unchanged ones from the graph.
    return new OwnCursor(this, base, [...(this.#labelSets.get(label) ?? [])], true)
  }
  relsByType(type: number): Cursor<RelRecord> {
    const bits = this.graph.byType[type]
    const base: Cursor<RelRecord> = bits ? new BitmapCursor(bits, this.graph.rels) : EMPTY
    return this.hasChanges ? new OwnCursor(this, base, this.newRels.filter((r) => r.type === type)) : base
  }
  node(id: number): NodeRecord | null {
    let n: NodeRecord | null | undefined = this.graph.nodes.get(id)
    if (!n && this.newNodes.length > 0) n = findById(this.newNodes, id)
    return n && this.exists(n) ? n : null
  }
  rel(id: number): RelRecord | null {
    let r: RelRecord | null | undefined = this.graph.rels.get(id)
    if (!r && this.newRels.length > 0) r = findById(this.newRels, id)
    return r && this.exists(r) ? r : null
  }

  // ---------------------------------------------------------------- relationships of a node
  /** Relationships this transaction added to a node. */
  added(n: NodeRecord): Added | undefined {
    return this.#added.size === 0 ? undefined : this.#added.get(n)
  }
  /** Number of relationships, without reading them when nothing is pending. */
  degree(n: NodeRecord, dir: 'out' | 'in' | 'both', types: readonly number[] | null): number {
    if (dir !== 'both' && !this.hasChanges) return countLists(dir === 'out' ? n.outs : n.ins, types)
    let count = 0
    const c = new RelCursor(this)
    c.open(n, dir, types)
    while (c.next() !== null) count++
    return count
  }

  // ---------------------------------------------------------------- indexes
  /** Index content for this transaction's own changes. */
  #overlay(index: SchemaIndex): Overlay {
    let o = this.#overlays.get(index)
    if (!o) {
      this.#overlays.set(index, (o = new Overlay(index.newData())))
      const fill = (rec: Rec): void => {
        if (this.exists(rec)) this.#place(o!, index, rec)
      }
      if (index.def.entity === 'NODE') {
        this.newNodes.forEach(fill)
        this.dirtyNodes.forEach(fill)
      } else {
        this.newRels.forEach(fill)
        this.dirtyRels.forEach(fill)
      }
    }
    return o
  }
  #covers(index: SchemaIndex, rec: Rec, labels: LabelSet): boolean {
    return 'type' in rec ? index.tokenIds.includes(rec.type) : index.tokenIds.some((t) => labels.has(t))
  }
  #place(o: Overlay, index: SchemaIndex, rec: Rec): void {
    const own = rec.pending ?? rec
    const labels = 'type' in rec ? NO_LABELS : (own as NodeRecord).labels
    o.set(rec, this.#covers(index, rec, labels) ? indexValues(index, own.shape, own.values) : null)
  }
  /** Reads an index: committed content without the records changed here, then their current state. */
  readIndex<T extends Rec>(index: SchemaIndex, read: (data: IndexData) => Cursor<T>): Cursor<T> {
    index.touch()
    const base = read(index.data)
    if (!this.hasChanges) return base
    return new IndexCursor(this, base, read(this.#overlay(index).data))
  }
  /** Committed and own data of an index that ranks its results. */
  rankedIndex(index: SchemaIndex): { base: IndexData; own: IndexData | null; hides: (rec: Rec) => boolean } {
    index.touch()
    if (!this.hasChanges) return { base: index.data, own: null, hides: () => false }
    return { base: index.data, own: this.#overlay(index).data, hides: (rec) => this.#own(rec) !== null }
  }

  // ---------------------------------------------------------------- writing
  lock(key: unknown, mode: LockMode): void {
    this.graph.locks.acquire(this, key, mode)
  }
  #begin(): void {
    if (this.readOnly) {
      throw new Neo4jError('Neo.ClientError.Statement.AccessMode', 'Writing in read access mode not allowed. Attempted write to neo4j', { gqlStatus: '25N02' })
    }
    // Schema changes that must see all data wait for writers, and writers for them.
    if (!this.hasChanges) this.lock(SCHEMA_LOCK, 'use')
    this.hasChanges = true
    this.changes++
  }
  /** Schema changes made at commit. */
  readonly schema: SchemaChange[] = []
  /** Keeps every other transaction from writing until this one ends. */
  lockSchema(): void {
    this.lock(SCHEMA_LOCK, 'own')
  }

  /** Locks a record for a change that depends on its current state. */
  claim(rec: Rec): void {
    this.#begin()
    if (!this.#deletedHere(rec)) this.#hold(rec, 'write')
  }

  createNode(labels: LabelSet, shape: Shape, values: unknown[]): NodeRecord {
    this.#begin()
    const n = new NodeRecord(this.graph.nextNodeId, labels, shape, values)
    this.#checkUnique(n, labels, shape, values)
    this.graph.nextNodeId++
    this.newNodes.push(n)
    this.#changed(n)
    if (this.#labelSets) this.#trackLabels(n, NO_LABELS, labels)
    this.counters.nodesCreated++
    this.counters.labelsAdded += labels.ids.length
    this.counters.propertiesSet += values.length
    return n
  }
  createRel(type: number, start: NodeRecord, end: NodeRecord, shape: Shape, values: unknown[]): RelRecord {
    this.#begin()
    this.#hold(start, 'use')
    this.#hold(end, 'use')
    const r = new RelRecord(this.graph.nextRelId, type, start, end, shape, values)
    this.#checkUnique(r, NO_LABELS, shape, values)
    this.graph.nextRelId++
    this.newRels.push(r)
    const from = this.#addedOf(start)
    if (from.outs === null) from.outs = [r]
    else from.outs.push(r)
    const to = this.#addedOf(end)
    if (to.ins === null) to.ins = [r]
    else to.ins.push(r)
    this.#changed(r)
    this.counters.relationshipsCreated++
    this.counters.propertiesSet += values.length
    return r
  }
  #addedOf(n: NodeRecord): Added {
    let a = this.#added.get(n)
    if (!a) this.#added.set(n, (a = { outs: null, ins: null }))
    return a
  }
  /** Locks a committed record and checks that it is still there. */
  #hold(rec: Rec, mode: LockMode): void {
    if (rec.state === LIVE) this.lock(rec, mode)
    if (!this.exists(rec)) throw this.#gone(rec)
  }
  #pend(rec: Rec): Pending | NodeRecord | RelRecord {
    if (rec.state === NEW) return rec
    if (rec.pending) return rec.pending
    const labels = 'type' in rec ? NO_LABELS : rec.labels
    rec.pending = new Pending(this, labels, rec.shape, rec.values)
    if ('type' in rec) this.dirtyRels.add(rec)
    else {
      this.dirtyNodes.add(rec)
      if (this.#labelSets) this.#trackLabels(rec, NO_LABELS, labels)
    }
    return rec.pending
  }
  #changed(rec: Rec): void {
    for (const [index, overlay] of this.#overlays) {
      if ((index.def.entity === 'NODE') === !('type' in rec)) this.#place(overlay, index, rec)
    }
  }
  #trackLabels(n: NodeRecord, before: LabelSet, after: LabelSet): void {
    for (const l of before.ids) if (!after.has(l)) this.#labelSets!.get(l)?.delete(n)
    for (const l of after.ids) {
      let s = this.#labelSets!.get(l)
      if (!s) this.#labelSets!.set(l, (s = new Set()))
      s.add(n)
    }
  }

  /** Sets one property, or removes it when the value is `null`. With `count`, removing nothing counts as a change. */
  setProp(rec: Rec, key: string, value: unknown, count = false): void {
    this.#begin()
    if (this.#deletedHere(rec)) {
      if (value !== null || count) this.counters.propertiesSet++
      return
    }
    this.#hold(rec, 'write')
    const now = this.props(rec)
    const at = now.shape.slot(key)
    if (value === null) {
      if (at < 0) {
        if (count) this.counters.propertiesSet++
        return
      }
      const values = now.values.slice()
      values.splice(at, 1)
      this.#write(rec, null, now.shape.without(at), values)
    } else {
      // `concat` makes the new array just large enough, `push` would not.
      const values = at < 0 ? now.values.concat([value]) : now.values.slice()
      const shape = at < 0 ? now.shape.with(key) : now.shape
      if (at >= 0) values[at] = value
      this.#write(rec, null, shape, values, [key])
    }
    this.counters.propertiesSet++
  }
  /** Replaces all properties, or merges them in. `null` values remove. */
  setProps(rec: Rec, entries: Iterable<readonly [string, unknown]>, merge: boolean): void {
    this.#begin()
    if (this.#deletedHere(rec)) {
      for (const _ of entries) this.counters.propertiesSet++
      return
    }
    this.#hold(rec, 'write')
    const now = this.props(rec)
    const next = new Map<string, unknown>()
    if (merge) now.shape.keys.forEach((k, i) => next.set(k, now.values[i]))
    // Every entry counts, also a null for a property that is not there, as in Neo4j.
    let count = 0
    const keys: string[] = [], given = new Set<string>()
    for (const [k, v] of entries) {
      count++
      given.add(k)
      if (v === null) next.delete(k)
      else {
        next.set(k, v)
        keys.push(k)
      }
    }
    if (!merge) for (const k of now.shape.keys) if (!given.has(k)) count++
    let shape = Shape.EMPTY
    const values = [...next.values()]
    for (const k of next.keys()) shape = shape.with(k)
    this.#write(rec, null, shape, values, keys)
    this.counters.propertiesSet += count
  }
  addLabels(n: NodeRecord, ids: readonly number[]): void {
    this.#begin()
    this.#hold(n, 'write')
    const now = this.labels(n)
    const fresh = [...new Set(ids)].filter((i) => !now.has(i))
    if (fresh.length === 0) return
    const { shape, values } = this.props(n)
    this.#write(n, this.graph.labelSet([...now.ids, ...fresh]), shape, values.slice())
    this.counters.labelsAdded += fresh.length
  }
  removeLabels(n: NodeRecord, ids: readonly number[]): void {
    this.#begin()
    this.#hold(n, 'write')
    const now = this.labels(n)
    const rest = now.ids.filter((i) => !ids.includes(i))
    if (rest.length === now.ids.length) return
    const { shape, values } = this.props(n)
    this.#write(n, this.graph.labelSet(rest), shape, values.slice())
    this.counters.labelsRemoved += now.ids.length - rest.length
  }
  #write(rec: Rec, labels: LabelSet | null, shape: Shape, values: unknown[], changedKeys: readonly string[] | null = null): void {
    const before = 'type' in rec ? NO_LABELS : this.labels(rec)
    const after = labels ?? before
    if (labels || changedKeys) this.#checkUnique(rec, after, shape, values, labels ? null : changedKeys)
    const own = this.#pend(rec)
    own.shape = shape
    own.values = values
    if (!('type' in rec) && after !== before) {
      ;(own as NodeRecord).labels = after
      if (this.#labelSets) this.#trackLabels(rec, before, after)
    }
    this.#changed(rec)
  }

  deleteRel(r: RelRecord): void {
    if (!this.exists(r)) return
    this.#begin()
    if (r.state === LIVE) this.lock(r, 'own')
    this.#dropRel(r)
  }
  #dropRel(r: RelRecord): void {
    if (!this.exists(r)) return
    if (r.state === NEW) {
      r.state = DEAD
      this.#droppedRels.add(r)
    } else {
      this.#pend(r)
      r.pending!.deleted = true
    }
    for (const [index, o] of this.#overlays) if (index.def.entity === 'RELATIONSHIP') o.set(r, null)
    this.counters.relationshipsDeleted++
  }
  /** Deletes a node; its relationships too when `detach` is set. Otherwise commit checks that none are left. */
  deleteNode(n: NodeRecord, detach: boolean): void {
    if (!this.exists(n)) return
    this.#begin()
    if (n.state === LIVE) this.lock(n, 'own')
    if (detach) {
      const rels: RelRecord[] = []
      const c = new RelCursor(this)
      c.open(n, 'both', null)
      for (let r = c.next(); r !== null; r = c.next()) {
        if (r.state === LIVE) this.lock(r, 'own')
        rels.push(r)
      }
      for (const r of rels) this.#dropRel(r)
    }
    if (n.state === NEW) {
      if (this.#labelSets) this.#trackLabels(n, n.labels, NO_LABELS)
      n.state = DEAD
      this.#removedNodes.add(n)
    } else {
      this.#pend(n)
      if (this.#labelSets) this.#trackLabels(n, n.pending!.labels, NO_LABELS)
      n.pending!.deleted = true
      this.#removedNodes.add(n)
    }
    for (const [index, o] of this.#overlays) if (index.def.entity === 'NODE') o.set(n, null)
    this.counters.nodesDeleted++
  }
  readonly #removedNodes = new Set<NodeRecord>()
  readonly #droppedRels = new Set<RelRecord>()

  // ---------------------------------------------------------------- constraints
  /** Checks uniqueness for a record's next state, and claims the values so no other transaction can take them. */
  #checkUnique(rec: Rec, labels: LabelSet, shape: Shape, values: unknown[], changedKeys: readonly string[] | null = null): void {
    for (const index of this.graph.indexesOf(rec, labels)) {
      if (!index.unique || (changedKeys && !index.def.props.some((p) => changedKeys.includes(p)))) continue
      const row = indexValues(index, shape, values)
      const key = (index.data as RangeData).key(row)
      if (key === undefined) continue
      this.lock(uniqueLockKey(index, row), 'own')
      const found =
        (index.data as RangeData).tree.equal(key).find((r) => r !== rec && this.#own(r) === null) ??
        (this.hasChanges ? (this.#overlay(index).data as RangeData).tree.equal(key).find((r) => r !== rec) : undefined)
      if (found) throw uniqueViolation(index, found, row)
    }
  }

  /** Checks everything that only has to hold at commit. */
  validate(): void {
    for (const n of this.#removedNodes) {
      const c = new RelCursor(this)
      c.open(n, 'both', null)
      if (c.next() !== null) {
        throw new Neo4jError(
          'Neo.ClientError.Schema.ConstraintValidationFailed',
          `Cannot delete node<${n.id}>, because it still has relationships. To delete this node, you must first delete its relationships.`,
          { gqlStatus: 'G1001', detail: 'DeleteConnectedNode' },
        )
      }
    }
    if (this.graph.constraints.size === 0) return
    for (const n of this.newNodes) if (n.state === NEW) this.#checkRequired(n, n.labels, n.shape, n.values)
    for (const n of this.dirtyNodes) if (!n.pending!.deleted) this.#checkRequired(n, n.pending!.labels, n.pending!.shape, n.pending!.values)
    for (const r of this.newRels) if (r.state === NEW) this.#checkRequired(r, NO_LABELS, r.shape, r.values)
    for (const r of this.dirtyRels) if (!r.pending!.deleted) this.#checkRequired(r, NO_LABELS, r.pending!.shape, r.pending!.values)
  }
  #checkRequired(rec: Rec, labels: LabelSet, shape: Shape, values: unknown[]): void {
    const rel = 'type' in rec
    for (const token of rel ? [rec.type] : labels.ids) {
      for (const c of this.graph.constraintsOn(rel ? 'RELATIONSHIP' : 'NODE', token)) {
        checkConstraint(c, rec, shape, values)
      }
    }
  }

  // ---------------------------------------------------------------- end
  /** Moves the changes into the graph. Runs in one go, so other transactions see all of them or none. */
  apply(): void {
    const g = this.graph
    for (const r of this.dirtyRels) if (r.pending!.deleted) g.unlinkRel(r)
    for (const n of this.newNodes) if (n.state === NEW) g.linkNode(n)
    for (const n of this.dirtyNodes) {
      const p = n.pending!
      if (p.deleted) g.unlinkNode(n)
      else g.changeNode(n, p.labels, p.shape, p.values)
      n.pending = null
    }
    for (const r of this.dirtyRels) {
      const p = r.pending!
      if (!p.deleted) g.changeRel(r, p.shape, p.values)
      r.pending = null
    }
    for (const r of this.newRels) if (r.state === NEW) g.linkRel(r)
    for (const c of this.schema) {
      if (c.k === 'addIndex') {
        if (c.built) g.addIndex(c.def, c.built)
        else g.addIndex(c.def).filled = -1
      }
      else if (c.k === 'dropIndex') g.dropIndex(c.name)
      else if (c.k === 'addConstraint') g.addConstraint(c.def)
      else g.dropConstraint(c.name)
    }
    this.state = 'committed'
    g.commits++
    g.locks.releaseAll(this)
  }
  rollback(): void {
    if (this.state === 'committed' || this.state === 'rolledBack') return
    for (const n of this.dirtyNodes) n.pending = null
    for (const r of this.dirtyRels) r.pending = null
    for (const n of this.newNodes) n.state = DEAD
    for (const r of this.newRels) r.state = DEAD
    this.state = 'rolledBack'
    this.graph.locks.releaseAll(this)
  }
}

export function checkConstraint(c: { kind: string; props: string[]; type: import('../cypher/types.ts').TypeSpec | null; token: string; entity: string }, rec: Rec, shape: Shape, values: readonly unknown[]): void {
  if (c.kind === 'UNIQUE') return
  const what = c.entity === 'NODE' ? `Node(${rec.id}) with label` : `Relationship(${rec.id}) with type`
  for (const p of c.props) {
    const at = shape.slot(p)
    if (c.kind === 'TYPE') {
      if (at >= 0 && !matchesType(values[at], c.type!)) {
        throw new Neo4jError('Neo.ClientError.Schema.ConstraintValidationFailed', `${what} \`${c.token}\` must have the property \`${p}\` with value type ${typeSpecName(c.type!)}, but has ${scalarTypeOf(values[at])}`, { gqlStatus: '22N78' })
      }
    } else if (at < 0) {
      throw new Neo4jError('Neo.ClientError.Schema.ConstraintValidationFailed', `${what} \`${c.token}\` must have the ${c.props.length > 1 ? 'properties' : 'property'} ${c.props.map((x) => `\`${x}\``).join(', ')}`, { gqlStatus: '22N77' })
    }
  }
}

export function uniqueViolation(index: SchemaIndex, found: Rec, row: readonly unknown[]): Neo4jError {
  const { props, tokens, entity } = index.def
  const what = props.map((p, i) => `\`${p}\` = ${formatValue(row[i])}`).join(' and ')
  const message = `${entity === 'NODE' ? 'Node' : 'Relationship'}(${found.id}) already exists with ${entity === 'NODE' ? 'label' : 'type'} \`${tokens[0]}\` and propert${props.length > 1 ? 'ies' : 'y'} ${what}`
  return new Neo4jError('Neo.ClientError.Schema.ConstraintValidationFailed', message, {
    gqlStatus: '22N79',
    description: `error: data exception - property uniqueness constraint violated. Property uniqueness constraint violated: ${message}.`,
    gqlCause: { gqlStatus: '22N80', description: `error: data exception - index entry conflict. Index entry conflict: ${message}.` },
  })
}

const EMPTY: Cursor<never> = { next: () => null }

function findById<T extends { id: number }>(list: readonly T[], id: number): T | undefined {
  let lo = 0, hi = list.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const d = list[mid]!.id - id
    if (d === 0) return list[mid]
    if (d < 0) lo = mid + 1
    else hi = mid - 1
  }
  return undefined
}
function countLists(lists: RelList[] | null, types: readonly number[] | null): number {
  if (lists === null) return 0
  let n = 0
  for (const l of lists) if (types === null || types.includes(l.type)) n += l.live
  return n
}

/** Committed records first, then the transaction's own. Skips what the transaction has deleted. */
class OwnCursor<T extends Rec> implements Cursor<T> {
  readonly #tx: Transaction
  readonly #base: Cursor<T>
  readonly #own: readonly T[]
  /** `true` when `own` also lists changed committed records. */
  readonly #split: boolean
  #inOwn = false
  #pos = 0
  readonly #end: number
  constructor(tx: Transaction, base: Cursor<T>, own: readonly T[], split = false) {
    this.#tx = tx
    this.#base = base
    this.#own = own
    this.#split = split
    this.#end = own.length
  }
  next(): T | null {
    if (!this.#inOwn) {
      for (;;) {
        const r = this.#base.next()
        if (r === null) break
        const p = r.pending
        if (p === null || p.tx !== this.#tx || (!this.#split && !p.deleted)) return r
      }
      this.#inOwn = true
    }
    while (this.#pos < this.#end) {
      const r = this.#own[this.#pos++]!
      if (this.#tx.exists(r)) return r
    }
    return null
  }
}

class IndexCursor<T extends Rec> implements Cursor<T> {
  readonly #tx: Transaction
  readonly #base: Cursor<T>
  readonly #own: Cursor<T>
  #inOwn = false
  constructor(tx: Transaction, base: Cursor<T>, own: Cursor<T>) {
    this.#tx = tx
    this.#base = base
    this.#own = own
  }
  next(): T | null {
    if (!this.#inOwn) {
      for (;;) {
        const r = this.#base.next()
        if (r === null) break
        if (r.pending === null || r.pending.tx !== this.#tx) return r
      }
      this.#inOwn = true
    }
    return this.#own.next()
  }
}

/** Walks the relationships of one node. One cursor can be opened again and again. */
export class RelCursor implements Cursor<RelRecord> {
  readonly #tx: Transaction
  #node: NodeRecord | null = null
  #types: readonly number[] | null = null
  #both = false
  #target: NodeRecord | null = null
  /** Lists still to visit. */
  readonly #lists: (readonly (RelRecord | null)[])[] = []
  readonly #lengths: number[] = []
  readonly #incoming: boolean[] = []
  #list = 0
  #pos = 0

  constructor(tx: Transaction) {
    this.#tx = tx
  }
  /** With a `target`, most relationships that lead elsewhere are left out here, which is quicker than doing it later. */
  open(node: NodeRecord, dir: 'out' | 'in' | 'both', types: readonly number[] | null, target: NodeRecord | null = null): void {
    this.#node = node
    this.#target = target
    this.#types = types
    this.#both = dir === 'both'
    this.#list = this.#pos = 0
    const added = this.#tx.added(node)
    if (dir !== 'in') {
      this.#addLists(node.outs, false)
      if (added && added.outs !== null) this.#addList(added.outs, added.outs.length, false)
    }
    if (dir !== 'out') {
      this.#addLists(node.ins, true)
      if (added && added.ins !== null) this.#addList(added.ins, added.ins.length, true)
    }
    // Reuse the slots across nodes, releasing any old lists we didn't overwrite.
    if (this.#list < this.#lists.length) this.#lists.length = this.#list
    this.#list = 0
  }
  #addLists(lists: RelList[] | null, incoming: boolean): void {
    if (lists === null) return
    for (let i = 0; i < lists.length; i++) {
      const l = lists[i]!
      if (this.#types === null || this.#types.includes(l.type)) this.#addList(l.items, l.size, incoming)
    }
  }
  #addList(items: readonly (RelRecord | null)[], size: number, incoming: boolean): void {
    const i = this.#list++
    this.#lists[i] = items
    this.#lengths[i] = size
    this.#incoming[i] = incoming
  }
  next(): RelRecord | null {
    const target = this.#target
    while (this.#list < this.#lists.length) {
      const items = this.#lists[this.#list]!
      const end = this.#lengths[this.#list]!
      while (this.#pos < end) {
        const r = items[this.#pos++]
        if (r === null || r === undefined) continue
        if (target !== null && r.start !== target && r.end !== target) continue
        // A loop is in both lists; report it once.
        if (this.#both && this.#incoming[this.#list] && r.start === r.end) continue
        if (r.state === NEW && this.#types !== null && !this.#types.includes(r.type)) continue
        if ((r.pending !== null || r.state !== LIVE) && !this.#tx.exists(r)) continue
        return r
      }
      this.#list++
      this.#pos = 0
    }
    return null
  }
  /** The node at the other end of a relationship from {@link next}. */
  other(r: RelRecord): NodeRecord {
    return r.start === this.#node ? r.end : r.start
  }
}

/** Reads an index for records whose values equal `row`. */
export function seekEqual<T extends Rec>(tx: Transaction, index: SchemaIndex, row: readonly unknown[]): Cursor<T> {
  return tx.readIndex<T>(index, (data) => {
    if (data instanceof TextData) return listCursor([...data.equal(row[0] as string)] as T[])
    if (data instanceof FullTextIndex) return EMPTY
    const { tree } = data as RangeData
    return listCursor(tree.equal(index.def.props.length > 1 ? row : row[0]) as T[])
  })
}
export function listCursor<T>(items: readonly T[]): Cursor<T> {
  let i = 0
  return { next: () => (i < items.length ? items[i++]! : null) }
}
/** Exact equality for index results, since index order treats NaN as equal to itself. */
export function sameValue(a: unknown, b: unknown): boolean {
  return equals(a, b) === true
}
