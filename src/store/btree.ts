import type { Cursor } from './table.ts'

const MAX = 64

interface Leaf<K, R> {
  leaf: true
  keys: K[]
  recs: R[]
}
interface Inner<K, R> {
  leaf: false
  /** Lowest entry each child may hold. The first one is not used. */
  keys: K[]
  ids: number[]
  children: Tree<K, R>[]
}
type Tree<K, R> = Leaf<K, R> | Inner<K, R>

/** One end of a range. */
export interface Bound<K> {
  key: K
  inclusive: boolean
}

/** B+ tree of (key, record) entries ordered by key and then by record id, so equal keys can repeat. */
export class BTree<K, R extends { id: number }> {
  readonly #compare: (a: K, b: K) => number
  #root: Tree<K, R> = { leaf: true, keys: [], recs: [] }
  size = 0

  constructor(compare: (a: K, b: K) => number) {
    this.#compare = compare
  }

  /** First position in a leaf whose entry is not below (key, id). */
  #leafPos(leaf: Leaf<K, R>, key: K, id: number): number {
    let lo = 0, hi = leaf.keys.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      const c = this.#compare(leaf.keys[mid]!, key) || leaf.recs[mid]!.id - id
      if (c < 0) lo = mid + 1
      else hi = mid
    }
    return lo
  }
  #childPos(node: Inner<K, R>, key: K, id: number): number {
    let lo = 1, hi = node.children.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      const c = this.#compare(node.keys[mid]!, key) || node.ids[mid]! - id
      if (c <= 0) lo = mid + 1
      else hi = mid
    }
    return lo - 1
  }

  add(key: K, rec: R): void {
    const split = this.#insert(this.#root, key, rec)
    if (split) {
      this.#root = { leaf: false, keys: [split.key, split.key], ids: [0, split.id], children: [this.#root, split.node] }
    }
  }
  #insert(node: Tree<K, R>, key: K, rec: R): { key: K; id: number; node: Tree<K, R> } | null {
    if (node.leaf) {
      const pos = this.#leafPos(node, key, rec.id)
      if (pos < node.recs.length && node.recs[pos] === rec && this.#compare(node.keys[pos]!, key) === 0) return null
      const atEnd = pos === node.keys.length
      if (atEnd) {
        node.keys.push(key)
        node.recs.push(rec)
      } else {
        node.keys.splice(pos, 0, key)
        node.recs.splice(pos, 0, rec)
      }
      this.size++
      if (node.keys.length <= MAX) return null
      // Ascending inserts leave full leaves behind instead of half empty ones.
      const half = atEnd ? MAX : MAX >>> 1
      const right: Leaf<K, R> = { leaf: true, keys: node.keys.splice(half), recs: node.recs.splice(half) }
      return { key: right.keys[0]!, id: right.recs[0]!.id, node: right }
    }
    const pos = this.#childPos(node, key, rec.id)
    const split = this.#insert(node.children[pos]!, key, rec)
    if (!split) return null
    node.keys.splice(pos + 1, 0, split.key)
    node.ids.splice(pos + 1, 0, split.id)
    node.children.splice(pos + 1, 0, split.node)
    if (node.children.length <= MAX) return null
    const half = pos + 1 === node.children.length - 1 ? MAX : MAX >>> 1
    const right: Inner<K, R> = { leaf: false, keys: node.keys.splice(half), ids: node.ids.splice(half), children: node.children.splice(half) }
    return { key: right.keys[0]!, id: right.ids[0]!, node: right }
  }

  delete(key: K, rec: R): boolean {
    const found = this.#remove(this.#root, key, rec)
    while (!this.#root.leaf && this.#root.children.length <= 1) this.#root = this.#root.children[0] ?? { leaf: true, keys: [], recs: [] }
    return found
  }
  #remove(node: Tree<K, R>, key: K, rec: R): boolean {
    if (node.leaf) {
      const pos = this.#leafPos(node, key, rec.id)
      if (node.recs[pos] !== rec || this.#compare(node.keys[pos]!, key) !== 0) return false
      node.keys.splice(pos, 1)
      node.recs.splice(pos, 1)
      this.size--
      return true
    }
    const pos = this.#childPos(node, key, rec.id)
    const child = node.children[pos]!
    const found = this.#remove(child, key, rec)
    if (found && (child.leaf ? child.keys.length : child.children.length) === 0) {
      node.children.splice(pos, 1)
      node.keys.splice(pos, 1)
      node.ids.splice(pos, 1)
    }
    return found
  }

  /** Copies entries after (key, id) from one leaf into the cursor's buffers. Returns false at the end. */
  fill(cursor: TreeCursor<K, R>): boolean {
    const { reverse } = cursor
    const out = cursor.buffer
    out.length = 0
    let lastKey: K | undefined
    const visit = (node: Tree<K, R>): boolean => {
      if (node.leaf) {
        const n = node.keys.length
        if (n === 0) return false
        let i: number
        if (reverse) {
          i = cursor.started ? this.#leafPos(node, cursor.key!, cursor.id) - 1 : n - 1
          for (; i >= 0; i--) {
            out.push(node.recs[i]!)
            cursor.keys.push(node.keys[i]!)
          }
        } else {
          i = cursor.started ? this.#leafPos(node, cursor.key!, cursor.id) : 0
          if (cursor.started && i < n && node.recs[i]!.id === cursor.id && this.#compare(node.keys[i]!, cursor.key!) === 0) i++
          for (; i < n; i++) {
            out.push(node.recs[i]!)
            cursor.keys.push(node.keys[i]!)
          }
        }
        if (out.length === 0) return false
        lastKey = cursor.keys.at(-1)
        return true
      }
      const n = node.children.length
      let i = cursor.started ? this.#childPos(node, cursor.key!, cursor.id) : reverse ? n - 1 : 0
      for (; i >= 0 && i < n; i += reverse ? -1 : 1) if (visit(node.children[i]!)) return true
      return false
    }
    cursor.keys.length = 0
    if (!visit(this.#root)) return false
    cursor.started = true
    cursor.key = lastKey
    cursor.id = out.at(-1)!.id
    return true
  }

  /** Entries between two bounds. Safe to keep open while the tree changes. */
  range(lo: Bound<K> | null, hi: Bound<K> | null, reverse = false): TreeCursor<K, R> {
    return new TreeCursor(this, this.#compare, lo, hi, reverse)
  }

  /** Records whose key equals `key`, in id order. */
  equal(key: K): R[] {
    const out: R[] = []
    let node = this.#root
    while (!node.leaf) {
      const pos = this.#childPos(node, key, -1)
      const child: Tree<K, R> = node.children[pos]!
      // Equal keys may start in this child and run on; fall back to a cursor when they reach its end.
      if (pos + 1 < node.children.length && this.#compare(node.keys[pos + 1]!, key) <= 0) {
        const c = this.range({ key, inclusive: true }, { key, inclusive: true })
        for (let r = c.next(); r !== null; r = c.next()) out.push(r)
        return out
      }
      node = child
    }
    for (let i = this.#leafPos(node, key, -1); i < node.keys.length && this.#compare(node.keys[i]!, key) === 0; i++) out.push(node.recs[i]!)
    return out
  }

  /** Average number of entries with the same key, from a sample. */
  averageGroup(): number {
    if (this.size === 0) return 0
    let distinct = 0, seen = 0
    const probe = (node: Tree<K, R>, budget: number): void => {
      if (node.leaf) {
        for (let i = 0; i < node.keys.length; i++) {
          seen++
          if (i === 0 || this.#compare(node.keys[i - 1]!, node.keys[i]!) !== 0) distinct++
        }
        return
      }
      const step = Math.max(1, Math.floor(node.children.length / budget))
      for (let i = 0; i < node.children.length; i += step) probe(node.children[i]!, Math.max(1, budget >> 1))
    }
    probe(this.#root, 4)
    return Math.max(1, seen / Math.max(1, distinct))
  }
}

export class TreeCursor<K, R extends { id: number }> implements Cursor<R> {
  readonly buffer: R[] = []
  readonly keys: K[] = []
  readonly reverse: boolean
  started = false
  key: K | undefined
  id = 0
  #pos = 0
  #done = false
  readonly #tree: BTree<K, R>
  readonly #compare: (a: K, b: K) => number
  readonly #stop: Bound<K> | null

  constructor(tree: BTree<K, R>, compare: (a: K, b: K) => number, lo: Bound<K> | null, hi: Bound<K> | null, reverse: boolean) {
    this.#tree = tree
    this.#compare = compare
    this.reverse = reverse
    const from = reverse ? hi : lo
    this.#stop = reverse ? lo : hi
    if (from) {
      this.started = true
      this.key = from.key
      // Start before or after all entries with the bound's key.
      this.id = from.inclusive !== reverse ? -1 : Infinity
    }
  }
  next(): R | null {
    if (this.#done) return null
    if (this.#pos >= this.buffer.length) {
      this.#pos = 0
      if (!this.#tree.fill(this)) {
        this.#done = true
        return null
      }
    }
    if (this.#stop) {
      const c = this.#compare(this.keys[this.#pos]!, this.#stop.key)
      if (this.reverse ? c < 0 || (c === 0 && !this.#stop.inclusive) : c > 0 || (c === 0 && !this.#stop.inclusive)) {
        this.#done = true
        return null
      }
    }
    return this.buffer[this.#pos++]!
  }
}
