import { Packer, Unpacker } from '../bolt/packstream.ts'
import type { ConstraintDefinition, Graph, IndexDefinition, Tokens } from '../store/graph.ts'
import { type LabelSet, NEW, NodeRecord, RelRecord, Shape } from '../store/records.ts'
import type { SchemaChange, Transaction } from '../store/transaction.ts'

/** Shared by all records without properties. */
const NO_VALUES: unknown[] = []

/*
 * Changes are written as a row of operations. Each one can be applied again without harm, because a snapshot is
 * taken while the graph changes: it may already hold what the log still repeats.
 */
const TOKEN = 1
const NODE = 2
const REL = 3
const NODE_CHANGE = 4
const REL_CHANGE = 5
const NODE_DELETE = 6
const REL_DELETE = 7
const SCHEMA = 8
const COMMIT = 9
const HEAD = 10

/** Pieces of a long transaction. */
const PART_SIZE = 4 << 20
const SLICE_MS = 8

/** First operation of every file. */
export interface FileHead {
  format: 1
  kind: 'log' | 'snapshot'
  segment: number
  /** Id and name of the database. */
  id: string
  name: string
  created: number
  indexes?: IndexDefinition[]
  constraints?: ConstraintDefinition[]
  nextNodeId?: number
  nextRelId?: number
  nextSchemaId?: number
  lastTxId?: number
}

const pause = (): Promise<void> => new Promise((r) => setImmediate(r))

/** Numbers of the property keys of shapes. */
class ShapeKeys {
  readonly #graph: Graph
  readonly #ids = new WeakMap<Shape, readonly number[]>()
  constructor(graph: Graph) {
    this.#graph = graph
  }
  of(shape: Shape): readonly number[] {
    let ids = this.#ids.get(shape)
    if (!ids) this.#ids.set(shape, (ids = shape.keys.map((k) => this.#graph.keys.ensure(k))))
    return ids
  }
}

/** Whether applying only the differences would leave the properties in another order, which `keys(n)` shows. */
function reordered(before: Shape, after: Shape): boolean {
  if (after === before) return false
  let shape = before
  for (const k of after.keys) if (before.slot(k) < 0) shape = shape.with(k)
  for (const k of before.keys) if (after.slot(k) < 0) shape = shape.without(shape.slot(k))
  return shape !== after
}

export class ChangeEncoder {
  readonly #keys: ShapeKeys
  readonly #out = new Packer(64 << 10)

  constructor(graph: Graph) {
    this.#keys = new ShapeKeys(graph)
  }

  /** The operations of a transaction, in pieces when it is long. */
  async transaction(tx: Transaction): Promise<Buffer[]> {
    const parts: Buffer[] = []
    // Other transactions encode while a long one pauses, so a long one needs an output of its own.
    let out = this.#out
    out.reset()
    const count = tx.newNodes.length + tx.newRels.length + tx.dirtyNodes.size + tx.dirtyRels.size
    if (count > 512) out = new Packer(256 << 10)
    let started = performance.now()
    let n = 0
    const step = (): Promise<void> | null => {
      if (out.pos >= PART_SIZE) {
        parts.push(Buffer.from(out.bytes()))
        out.reset()
      }
      if ((++n & 63) !== 0 || count <= 512 || performance.now() - started < SLICE_MS) return null
      return pause().then(() => void (started = performance.now()))
    }
    for (const r of tx.dirtyRels) {
      if (!r.pending!.deleted) continue
      out.u8(REL_DELETE)
      out.varint(r.id)
      const w = step()
      if (w) await w
    }
    for (const r of tx.newNodes) {
      if (r.state !== NEW) continue
      this.node(out, r)
      const w = step()
      if (w) await w
    }
    for (const r of tx.dirtyNodes) {
      const p = r.pending!
      if (p.deleted) {
        out.u8(NODE_DELETE)
        out.varint(r.id)
      } else if (reordered(r.shape, p.shape)) {
        out.u8(NODE)
        out.varint(r.id)
        this.#labels(out, p.labels)
        this.#props(out, p.shape, p.values)
      } else {
        out.u8(NODE_CHANGE)
        out.varint(r.id)
        if (p.labels === r.labels) out.varint(0)
        else {
          out.varint(1)
          this.#labels(out, p.labels)
        }
        this.#delta(out, r.shape, r.values, p.shape, p.values)
      }
      const w = step()
      if (w) await w
    }
    for (const r of tx.dirtyRels) {
      const p = r.pending!
      if (p.deleted) continue
      if (reordered(r.shape, p.shape)) this.#rel(out, r, p.shape, p.values)
      else {
        out.u8(REL_CHANGE)
        out.varint(r.id)
        this.#delta(out, r.shape, r.values, p.shape, p.values)
      }
      const w = step()
      if (w) await w
    }
    for (const r of tx.newRels) {
      if (r.state !== NEW) continue
      this.rel(out, r)
      const w = step()
      if (w) await w
    }
    for (const c of tx.schema) {
      out.u8(SCHEMA)
      out.string(JSON.stringify(c.k === 'addIndex' ? { k: c.k, def: c.def } : c))
    }
    out.u8(COMMIT)
    parts.push(Buffer.from(out.bytes()))
    if (out.buf.length > 4 << 20) out.buf = Buffer.allocUnsafe(64 << 10)
    return parts
  }
  #labels(out: Packer, l: LabelSet): void {
    out.varint(l.ids.length)
    for (const i of l.ids) out.varint(i)
  }
  #props(out: Packer, shape: Shape, values: readonly unknown[]): void {
    const keys = this.#keys.of(shape)
    out.varint(keys.length)
    for (let i = 0; i < keys.length; i++) {
      out.varint(keys[i]!)
      out.value(values[i])
    }
  }
  /** Only what is different, so that a counter next to a large value costs little. */
  #delta(out: Packer, before: Shape, old: readonly unknown[], after: Shape, now: readonly unknown[]): void {
    const keys = this.#keys.of(after)
    const set: number[] = []
    for (let i = 0; i < keys.length; i++) {
      const j = after === before ? i : before.slot(after.keys[i]!)
      if (j < 0 || !Object.is(old[j], now[i])) set.push(i)
    }
    out.varint(set.length)
    for (const i of set) {
      out.varint(keys[i]!)
      out.value(now[i])
    }
    const gone = after === before ? [] : this.#keys.of(before).filter((_, i) => after.slot(before.keys[i]!) < 0)
    out.varint(gone.length)
    for (const k of gone) out.varint(k)
  }
  node(out: Packer, n: NodeRecord): void {
    out.u8(NODE)
    out.varint(n.id)
    this.#labels(out, n.labels)
    this.#props(out, n.shape, n.values)
  }
  rel(out: Packer, r: RelRecord): void {
    this.#rel(out, r, r.shape, r.values)
  }
  #rel(out: Packer, r: RelRecord, shape: Shape, values: readonly unknown[]): void {
    out.u8(REL)
    out.varint(r.id)
    out.varint(r.type)
    out.varint(r.start.id)
    out.varint(r.end.id)
    this.#props(out, shape, values)
  }
  head(out: Packer, h: FileHead): void {
    out.u8(HEAD)
    out.string(JSON.stringify(h))
  }
}

/** Writes names of labels, types and keys before the first operation that uses their numbers. One per file. */
export class TokenWriter {
  readonly #tables: readonly Tokens[]
  readonly #done = [0, 0, 0]
  readonly #out = new Packer(1024)
  constructor(graph: Graph) {
    this.#tables = [graph.labels, graph.types, graph.keys]
  }
  /** Names added since the last call, or `null`. */
  fresh(): Buffer | null {
    this.#out.reset()
    this.write(this.#out)
    return this.#out.pos === 0 ? null : Buffer.from(this.#out.bytes())
  }
  write(out: Packer): void {
    this.#tables.forEach(({ names }, table) => {
      for (let i = this.#done[table]!; i < names.length; i++) {
        out.u8(TOKEN)
        out.u8(table)
        out.varint(i)
        out.string(names[i]!)
      }
      this.#done[table] = names.length
    })
  }
}

const CHUNK = 256 << 10

/**
 * Hands out the whole graph in pieces while it is in use. What is committed meanwhile may be missing, or be there
 * already: applying those changes again afterwards makes the copy complete.
 */
export async function writeSnapshot(graph: Graph, encoder: ChangeEncoder, head: FileHead, write: (payload: Buffer[], last: boolean) => Promise<void>): Promise<void> {
  const out = new Packer(CHUNK * 2)
  const tokens = new TokenWriter(graph)
  const maxNode = graph.nextNodeId, maxRel = graph.nextRelId
  encoder.head(out, {
    ...head, nextNodeId: maxNode, nextRelId: maxRel, nextSchemaId: graph.nextSchemaId, lastTxId: graph.lastTxId,
    indexes: [...graph.indexes.values()].map((i) => i.def), constraints: [...graph.constraints.values()],
  })
  const flush = async (last: boolean): Promise<void> => {
    // Names come first: the numbers in this piece may be newer than the ones before it.
    const names = tokens.fresh()
    const payload = [...(names ? [names] : []), Buffer.from(out.bytes())]
    out.reset()
    await write(payload, last)
  }
  await flush(false)
  for (const [table, end] of [[graph.nodes, maxNode], [graph.rels, maxRel]] as const) {
    const cursor = table.cursor()
    for (let done = false; !done; ) {
      const turn = performance.now() + 5
      for (let i = 1; out.pos < CHUNK && !((i & 63) === 0 && performance.now() > turn); i++) {
        const r = cursor.next()
        if (r === null || r.id >= end) {
          done = true
          break
        }
        if ('type' in r) encoder.rel(out, r)
        else encoder.node(out, r)
      }
      if (out.pos > 0) await flush(false)
      await pause()
    }
  }
  await flush(true)
}

/** Applies operations to a graph. */
export class ChangeDecoder {
  readonly #graph: Graph
  readonly #tables: readonly Tokens[]
  readonly indexes = new Map<string, IndexDefinition>()
  readonly constraints = new Map<string, ConstraintDefinition>()
  head: FileHead | null = null
  /** Changes whose node or relationship was not there. A later operation has to explain why. */
  readonly #openNodes = new Set<number>()
  readonly #openRels = new Set<number>()
  #labelIds: number[] = []

  /** Called for each change of the schema. */
  readonly #schema: ((c: SchemaChange) => void) | null

  constructor(graph: Graph, schema: ((c: SchemaChange) => void) | null = null) {
    this.#graph = graph
    this.#schema = schema
    this.#tables = [graph.labels, graph.types, graph.keys]
  }
  /** What could not be applied and was never explained. */
  get unexplained(): string | null {
    const n = this.#openNodes.values().next(), r = this.#openRels.values().next()
    return !n.done ? `node ${n.value}` : !r.done ? `relationship ${r.value}` : null
  }

  apply(payload: Buffer): void {
    const g = this.#graph
    const i = new Unpacker(payload)
    while (i.pos < i.end) {
      const op = i.u8()
      switch (op) {
        case TOKEN: {
          const table = this.#tables[i.u8()]!
          const id = i.varint()
          table.restore(id, i.value() as string)
          break
        }
        case NODE: {
          const id = i.varint()
          const labels = this.#labels(i)
          const [shape, values] = this.#props(i)
          const n = g.nodes.get(id)
          if (n) g.changeNode(n, labels, shape, values)
          else g.linkNode(new NodeRecord(id, labels, shape, values))
          this.#openNodes.delete(id)
          break
        }
        case REL: {
          const id = i.varint(), type = i.varint()
          const start = g.nodes.get(i.varint()), end = g.nodes.get(i.varint())
          const [shape, values] = this.#props(i)
          const r = g.rels.get(id)
          if (r) g.changeRel(r, shape, values)
          else if (start && end) g.linkRel(new RelRecord(id, type, start, end, shape, values))
          else {
            this.#openRels.add(id)
            break
          }
          this.#openRels.delete(id)
          break
        }
        case NODE_CHANGE: {
          const id = i.varint()
          const n = g.nodes.get(id)
          const labels = i.varint() === 1 ? this.#labels(i) : null
          const [shape, values] = this.#delta(i, n)
          if (n) g.changeNode(n, labels ?? n.labels, shape, values)
          else this.#openNodes.add(id)
          break
        }
        case REL_CHANGE: {
          const id = i.varint()
          const r = g.rels.get(id)
          const [shape, values] = this.#delta(i, r)
          if (r) g.changeRel(r, shape, values)
          else this.#openRels.add(id)
          break
        }
        case NODE_DELETE: {
          const id = i.varint()
          const n = g.nodes.get(id)
          if (n) g.unlinkNode(n)
          this.#openNodes.delete(id)
          break
        }
        case REL_DELETE: {
          const id = i.varint()
          const r = g.rels.get(id)
          if (r) g.unlinkRel(r)
          this.#openRels.delete(id)
          break
        }
        case SCHEMA: {
          const c = JSON.parse(i.value() as string) as SchemaChange
          if (c.k === 'addIndex') this.indexes.set(c.def.name, c.def)
          else if (c.k === 'dropIndex') this.indexes.delete(c.name)
          else if (c.k === 'addConstraint') this.constraints.set(c.def.name, c.def)
          else this.constraints.delete(c.name)
          this.#schema?.(c)
          break
        }
        case COMMIT:
          g.lastTxId++
          break
        case HEAD: {
          const h = JSON.parse(i.value() as string) as FileHead
          this.head = h
          if (h.kind !== 'snapshot') break
          for (const d of h.indexes!) this.indexes.set(d.name, d)
          for (const d of h.constraints!) this.constraints.set(d.name, d)
          g.nextNodeId = h.nextNodeId!
          g.nextRelId = h.nextRelId!
          g.nextSchemaId = h.nextSchemaId!
          g.lastTxId = h.lastTxId!
          break
        }
        default:
          throw new Error(`unknown operation ${op}`)
      }
    }
  }
  #labels(i: Unpacker): LabelSet {
    const n = i.varint()
    const ids = this.#labelIds
    ids.length = 0
    for (let k = 0; k < n; k++) ids.push(i.varint())
    return this.#graph.labelSet(ids)
  }
  #props(i: Unpacker): [Shape, unknown[]] {
    const n = i.varint()
    if (n === 0) return [Shape.EMPTY, NO_VALUES]
    const { names } = this.#graph.keys
    let shape = Shape.EMPTY
    const values = new Array<unknown>(n)
    for (let k = 0; k < n; k++) {
      shape = shape.with(names[i.varint()]!)
      values[k] = i.value()
    }
    return [shape, values]
  }
  #delta(i: Unpacker, rec: NodeRecord | RelRecord | null): [Shape, unknown[]] {
    const { names } = this.#graph.keys
    let shape = rec?.shape ?? Shape.EMPTY
    const values = rec?.values.slice() ?? []
    for (let n = i.varint(); n > 0; n--) {
      const key = names[i.varint()]!
      const v = i.value()
      const at = shape.slot(key)
      if (at < 0) {
        shape = shape.with(key)
        values.push(v)
      } else values[at] = v
    }
    for (let n = i.varint(); n > 0; n--) {
      const at = shape.slot(names[i.varint()]!)
      if (at < 0) continue
      shape = shape.without(at)
      values.splice(at, 1)
    }
    return [shape, values.slice()]
  }
}
