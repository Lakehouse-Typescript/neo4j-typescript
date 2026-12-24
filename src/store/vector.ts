import { argumentError } from '../errors.ts'
import { isNumber, toDouble } from '../values/int.ts'
import { Vector, type NodeRecord, type RelRecord } from './records.ts'

type Rec = NodeRecord | RelRecord
export type Similarity = 'cosine' | 'euclidean'

/** Numbers of a list or vector value, or `null` when it holds anything else. */
export function toFloats(v: unknown): Float32Array | null {
  if (v instanceof Vector) return Float32Array.from(v.values)
  if (!Array.isArray(v)) return null
  const out = new Float32Array(v.length)
  for (let i = 0; i < v.length; i++) {
    if (!isNumber(v[i])) return null
    out[i] = toDouble(v[i])
    if (!Number.isFinite(out[i]!)) return null
  }
  return out
}

function dot(a: Float32Array, b: Float32Array): number {
  let s0 = 0, s1 = 0, s2 = 0, s3 = 0
  const n = a.length & ~3
  for (let i = 0; i < n; i += 4) {
    s0 += a[i]! * b[i]!
    s1 += a[i + 1]! * b[i + 1]!
    s2 += a[i + 2]! * b[i + 2]!
    s3 += a[i + 3]! * b[i + 3]!
  }
  for (let i = n; i < a.length; i++) s0 += a[i]! * b[i]!
  return s0 + s1 + s2 + s3
}
function squaredDistance(a: Float32Array, b: Float32Array): number {
  let s0 = 0, s1 = 0
  const n = a.length & ~1
  for (let i = 0; i < n; i += 2) {
    const x = a[i]! - b[i]!, y = a[i + 1]! - b[i + 1]!
    s0 += x * x
    s1 += y * y
  }
  if (n < a.length) s0 += (a[n]! - b[n]!) ** 2
  return s0 + s1
}
function normalize(v: Float32Array): Float32Array | null {
  const len = Math.sqrt(dot(v, v))
  if (len === 0 || !Number.isFinite(len)) return null
  const out = new Float32Array(v.length)
  for (let i = 0; i < v.length; i++) out[i] = v[i]! / len
  return out
}

/** Similarity between 0 and 1, as Neo4j reports it. */
export function similarity(kind: Similarity, a: Float32Array, b: Float32Array): number | null {
  if (kind === 'euclidean') return 1 / (1 + squaredDistance(a, b))
  const x = normalize(a), y = normalize(b)
  return x && y ? (1 + dot(x, y)) / 2 : null
}

interface Entry {
  rec: Rec
  vec: Float32Array
  /** Neighbours on each level. */
  links: Entry[][]
  dead: boolean
  /** Last search that reached the entry. */
  seen: number
}
interface Hit {
  e: Entry
  d: number
}

/** Below this size every vector is compared, which is exact and fast enough. */
const EXACT_LIMIT = 2000

/** Nearest neighbour index: a hierarchical small-world graph, with exact search for small sets. */
export class VectorIndex {
  readonly dimensions: number | null
  readonly kind: Similarity
  readonly #m: number
  readonly #efConstruction: number
  readonly #entries = new Map<Rec, Entry>()
  /** Entries that are stored but not yet part of the graph. */
  readonly #queue = new Set<Entry>()
  #entry: Entry | null = null
  #dead = 0
  #search = 0
  #seed = 42

  constructor(dimensions: number | null, kind: Similarity, m = 16, efConstruction = 100) {
    this.dimensions = dimensions
    this.kind = kind
    this.#m = m
    this.#efConstruction = efConstruction
  }
  /** Vectors not linked into the search graph yet. They are still found, by comparing them one by one. */
  get pending(): number {
    return this.#entries.size <= EXACT_LIMIT ? 0 : this.#queue.size
  }
  get size(): number {
    return this.#entries.size
  }
  #random(): number {
    this.#seed = (Math.imul(this.#seed, 1664525) + 1013904223) >>> 0
    return (this.#seed + 1) / 4294967297
  }
  #prepare(v: Float32Array): Float32Array | null {
    return this.kind === 'cosine' ? normalize(v) : v
  }
  #distance(a: Float32Array, b: Float32Array): number {
    return this.kind === 'cosine' ? -dot(a, b) : squaredDistance(a, b)
  }

  add(rec: Rec, values: readonly unknown[]): void {
    const raw = toFloats(values[0])
    if (!raw || raw.length === 0 || (this.dimensions !== null && raw.length !== this.dimensions)) return
    const vec = this.#prepare(raw)
    if (!vec) return
    const entry: Entry = { rec, vec, links: [], dead: false, seen: 0 }
    this.#entries.set(rec, entry)
    this.#queue.add(entry)
  }
  remove(rec: Rec): void {
    const e = this.#entries.get(rec)
    if (!e) return
    this.#entries.delete(rec)
    e.dead = true
    if (!this.#queue.delete(e) && ++this.#dead > Math.max(1000, this.#entries.size / 2)) {
      // Too many dead entries slow the graph down, so build it again.
      this.#entry = null
      this.#dead = 0
      for (const x of this.#entries.values()) {
        x.links = []
        this.#queue.add(x)
      }
    }
  }

  /** Adds queued entries to the graph for about `ms` milliseconds. Returns `true` while there is more to do. */
  work(ms: number): boolean {
    if (this.#entries.size <= EXACT_LIMIT) return false
    const end = performance.now() + ms
    for (const e of this.#queue) {
      this.#link(e)
      this.#queue.delete(e)
      if (performance.now() > end) return this.#queue.size > 0
    }
    return false
  }

  #link(e: Entry): void {
    const level = Math.floor(-Math.log(this.#random()) / Math.log(this.#m))
    e.links = Array.from({ length: level + 1 }, () => [])
    const top = this.#entry
    if (!top) {
      this.#entry = e
      return
    }
    let at: Hit = { e: top, d: this.#distance(e.vec, top.vec) }
    for (let l = top.links.length - 1; l > level; l--) at = this.#greedy(e.vec, at, l)
    let starts = [at]
    for (let l = Math.min(level, top.links.length - 1); l >= 0; l--) {
      const found = this.#layer(e.vec, starts, this.#efConstruction, l)
      const max = l === 0 ? this.#m * 2 : this.#m
      for (const { e: n } of this.#select(found, this.#m)) {
        e.links[l]!.push(n)
        const back = n.links[l]!
        back.push(e)
        if (back.length > max) {
          const hits = back.map((x) => ({ e: x, d: this.#distance(n.vec, x.vec) })).sort((a, b) => a.d - b.d)
          n.links[l] = this.#select(hits, max).map((h) => h.e)
        }
      }
      starts = found
    }
    if (level >= top.links.length) this.#entry = e
  }
  /** Keeps neighbours that are closer to the point than to each other, which keeps clusters connected. */
  #select(hits: Hit[], count: number): Hit[] {
    if (hits.length <= count) return hits
    const kept: Hit[] = [], rest: Hit[] = []
    for (const h of hits) {
      if (kept.length >= count) break
      if (kept.every((k) => this.#distance(h.e.vec, k.e.vec) > h.d)) kept.push(h)
      else rest.push(h)
    }
    for (const h of rest) {
      if (kept.length >= count) break
      kept.push(h)
    }
    return kept
  }
  #greedy(q: Float32Array, from: Hit, level: number): Hit {
    let best = from
    for (;;) {
      let next = best
      for (const n of best.e.links[level] ?? []) {
        const d = this.#distance(q, n.vec)
        if (d < next.d) next = { e: n, d }
      }
      if (next === best) return best
      best = next
    }
  }
  /** Closest `ef` entries reachable on a level, nearest first. */
  #layer(q: Float32Array, starts: Hit[], ef: number, level: number): Hit[] {
    const mark = ++this.#search
    const found = new Heap((a, b) => b.d - a.d)
    const open = new Heap((a, b) => a.d - b.d)
    for (const s of starts) {
      s.e.seen = mark
      open.push(s)
      found.push(s)
    }
    while (found.size > ef) found.pop()
    while (open.size > 0) {
      const c = open.pop()!
      if (found.size >= ef && c.d > found.peek()!.d) break
      for (const n of c.e.links[level] ?? []) {
        if (n.seen === mark) continue
        n.seen = mark
        const d = this.#distance(q, n.vec)
        if (found.size < ef || d < found.peek()!.d) {
          open.push({ e: n, d })
          found.push({ e: n, d })
          if (found.size > ef) found.pop()
        }
      }
    }
    return found.drain().reverse()
  }

  /** The `k` records most similar to `query`, best first. `exact` compares all, for when `accept` may refuse most of them. */
  nearest(query: Float32Array, k: number, accept: (rec: Rec) => boolean = () => true, exact = false): { rec: Rec; score: number }[] {
    if (this.dimensions !== null && query.length !== this.dimensions) {
      throw argumentError(`Index query vector has ${query.length} dimensions, but indexed vectors have ${this.dimensions}.`)
    }
    const q = this.#prepare(query)
    if (!q) throw argumentError('Index query vector must contain finite values and have a positive and finite l2-norm.')
    const score = (d: number): number => Math.fround(this.kind === 'cosine' ? (1 - d) / 2 : 1 / (1 + d))
    const heap = new Heap((a, b) => b.d - a.d || b.e.rec.id - a.e.rec.id)
    const compareAll = (entries: Iterable<Entry>): void => {
      for (const e of entries) {
        if (e.vec.length !== q.length || !accept(e.rec)) continue
        heap.push({ e, d: this.#distance(q, e.vec) })
        if (heap.size > k) heap.pop()
      }
    }
    // Entries still in the queue are always compared, so results never miss a committed vector.
    if (exact || this.#entry === null || this.#queue.size > Math.max(EXACT_LIMIT, this.#entries.size / 10) || k * 4 >= this.#entries.size) compareAll(this.#entries.values())
    else {
      let at: Hit = { e: this.#entry, d: this.#distance(q, this.#entry.vec) }
      for (let l = this.#entry.links.length - 1; l > 0; l--) at = this.#greedy(q, at, l)
      for (const h of this.#layer(q, [at], Math.max(128, k * 3), 0)) {
        if (h.e.dead || !accept(h.e.rec)) continue
        heap.push(h)
        if (heap.size > k) heap.pop()
      }
      compareAll(this.#queue)
    }
    const hits = heap.drain().reverse()
    return hits.map((h) => ({ rec: h.e.rec, score: score(h.d) }))
  }
}

class Heap {
  readonly #items: Hit[] = []
  readonly #cmp: (a: Hit, b: Hit) => number
  constructor(cmp: (a: Hit, b: Hit) => number) {
    this.#cmp = cmp
  }
  get size(): number {
    return this.#items.length
  }
  peek(): Hit | undefined {
    return this.#items[0]
  }
  push(h: Hit): void {
    const a = this.#items
    let i = a.push(h) - 1
    while (i > 0) {
      const p = (i - 1) >> 1
      if (this.#cmp(a[i]!, a[p]!) >= 0) break
      ;[a[i], a[p]] = [a[p]!, a[i]!]
      i = p
    }
  }
  pop(): Hit | undefined {
    const a = this.#items
    const top = a[0]
    const last = a.pop()
    if (a.length > 0 && last) {
      a[0] = last
      let i = 0
      for (;;) {
        let m = i
        const l = i * 2 + 1
        if (l < a.length && this.#cmp(a[l]!, a[m]!) < 0) m = l
        if (l + 1 < a.length && this.#cmp(a[l + 1]!, a[m]!) < 0) m = l + 1
        if (m === i) break
        ;[a[i], a[m]] = [a[m]!, a[i]!]
        i = m
      }
    }
    return top
  }
  drain(): Hit[] {
    const out: Hit[] = []
    for (let h = this.pop(); h; h = this.pop()) out.push(h)
    return out
  }
}
