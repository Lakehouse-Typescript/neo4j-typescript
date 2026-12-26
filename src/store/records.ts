import type { Transaction } from './transaction.ts'

/** Property keys of an entity, shared by all entities with the same keys in the same order. */
export class Shape {
  static readonly EMPTY = new Shape([])
  readonly keys: readonly string[]
  #index: Map<string, number> | undefined
  #next: Map<string, Shape> | undefined

  private constructor(keys: readonly string[]) {
    this.keys = keys
  }
  /** Position of a key, or -1. */
  slot(key: string): number {
    const keys = this.keys
    if (keys.length <= 8) {
      for (let i = 0; i < keys.length; i++) if (keys[i] === key) return i
      return -1
    }
    let index = this.#index
    if (!index) {
      index = new Map()
      for (let i = 0; i < keys.length; i++) index.set(keys[i]!, i)
      this.#index = index
    }
    return index.get(key) ?? -1
  }
  /** Shape with one more key at the end. */
  with(key: string): Shape {
    let next = this.#next?.get(key)
    if (!next) {
      next = new Shape([...this.keys, key])
      ;(this.#next ??= new Map()).set(key, next)
    }
    return next
  }
  without(position: number): Shape {
    let shape = Shape.EMPTY
    this.keys.forEach((k, i) => {
      if (i !== position) shape = shape.with(k)
    })
    return shape
  }
}

/** Interned set of labels, in the order they are reported. */
export class LabelSet {
  readonly ids: readonly number[]
  readonly names: readonly string[]
  constructor(ids: readonly number[], names: readonly string[]) {
    this.ids = ids
    this.names = names
  }
  has(id: number): boolean {
    const ids = this.ids
    for (let i = 0; i < ids.length; i++) if (ids[i] === id) return true
    return false
  }
}

/** Life cycle of a record. */
export const LIVE = 0
/** Created by a transaction that has not committed. */
export const NEW = 1
export const DEAD = 2
export type RecordState = 0 | 1 | 2

/** Uncommitted state of a record. Only the transaction that holds the write lock can have one. */
export class Pending {
  readonly tx: Transaction
  labels: LabelSet
  shape: Shape
  values: unknown[]
  deleted = false
  constructor(tx: Transaction, labels: LabelSet, shape: Shape, values: unknown[]) {
    this.tx = tx
    this.labels = labels
    this.shape = shape
    this.values = values
  }
}

/** Relationships of one type on one side of a node. Removed entries leave `null` until the list is compacted. */
export class RelList {
  readonly type: number
  /** Only the first `size` places are in use. Arrays that grow by themselves would leave 16 more empty. */
  items: (RelRecord | null)[] = []
  size = 0
  live = 0
  constructor(type: number) {
    this.type = type
  }
  /** Returns the place it got. */
  add(r: RelRecord): number {
    if (this.size === this.items.length) {
      const items = new Array<RelRecord | null>(this.size === 0 ? 1 : this.size < 8 ? this.size * 2 : this.size + (this.size >> 1)).fill(null)
      for (let i = 0; i < this.size; i++) items[i] = this.items[i]!
      this.items = items
    }
    this.items[this.size] = r
    this.live++
    return this.size++
  }
}

export const NO_LABELS = new LabelSet([], [])

export class NodeRecord {
  readonly id: number
  state: RecordState = NEW
  labels: LabelSet
  shape: Shape
  values: unknown[]
  outs: RelList[] | null = null
  ins: RelList[] | null = null
  /** One bit per neighbor id modulo 32. Only a missing bit rules out a committed edge. */
  outMask = 0
  inMask = 0
  pending: Pending | null = null
  constructor(id: number, labels: LabelSet, shape: Shape, values: unknown[]) {
    this.id = id
    this.labels = labels
    this.shape = shape
    this.values = values
  }
  get neighborBit(): number {
    return 1 << (this.id & 31)
  }
  mayConnectTo(other: NodeRecord): boolean {
    return (this.outMask & other.neighborBit) !== 0 && (other.inMask & this.neighborBit) !== 0
  }
}

export class RelRecord {
  readonly id: number
  state: RecordState = NEW
  readonly type: number
  readonly start: NodeRecord
  readonly end: NodeRecord
  shape: Shape
  values: unknown[]
  outPos = -1
  inPos = -1
  pending: Pending | null = null
  constructor(id: number, type: number, start: NodeRecord, end: NodeRecord, shape: Shape, values: unknown[]) {
    this.id = id
    this.type = type
    this.start = start
    this.end = end
    this.shape = shape
    this.values = values
  }
}

/** Alternating nodes and relationships. `nodes` has one entry more than `rels`. */
export class PathRecord {
  readonly nodes: readonly NodeRecord[]
  readonly rels: readonly RelRecord[]
  constructor(nodes: readonly NodeRecord[], rels: readonly RelRecord[]) {
    this.nodes = nodes
    this.rels = rels
  }
}

/** A vector value, as made by `vector()`. */
export class Vector {
  /** `FLOAT64`, `FLOAT32`, `INTEGER64`, `INTEGER32`, `INTEGER16` or `INTEGER8`. */
  readonly type: VectorType
  readonly values: readonly number[] | Float32Array | Float64Array
  constructor(type: VectorType, values: readonly number[] | Float32Array | Float64Array) {
    this.type = type
    // The same kind of array wherever the vector comes from, and the smallest one.
    this.values = type === 'FLOAT32' && !(values instanceof Float32Array) ? Float32Array.from(values) : type === 'FLOAT64' && !(values instanceof Float64Array) ? Float64Array.from(values) : values
  }
  get length(): number {
    return this.values.length
  }
  [Symbol.iterator](): Iterator<number> {
    return this.values[Symbol.iterator]()
  }
  toJSON(): number[] {
    return Array.from(this.values)
  }
}
export type VectorType = 'FLOAT64' | 'FLOAT32' | 'INTEGER64' | 'INTEGER32' | 'INTEGER16' | 'INTEGER8'
