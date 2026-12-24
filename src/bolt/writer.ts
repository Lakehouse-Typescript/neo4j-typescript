import type { Exec } from '../cypher/exec.ts'
import { elementIdOf } from '../cypher/functions.ts'
import { NodeRecord, PathRecord, RelRecord } from '../store/records.ts'
import { MSG, TAG } from './messages.ts'
import { Packer } from './packstream.ts'

/** Writes Bolt messages, each cut into chunks. */
export class MessageWriter {
  readonly packer: Packer
  #start = 0
  /** Statement whose values are being written. */
  #ctx: Exec | null = null

  /** `utc`: zoned date times count from the UTC epoch, as they always do from version 5 on. */
  constructor(major: number, utc: boolean) {
    this.packer = new Packer(4096, { utc, vectors: major >= 6, other: (p, v) => this.#ctx !== null && writeEntity(p, v, this.#ctx, major >= 5) })
  }
  begin(tag: number, fields: number): void {
    const p = this.packer
    p.need(2)
    this.#start = p.pos
    p.pos += 2
    p.struct(tag, fields)
  }
  finish(): void {
    const p = this.packer
    const size = p.pos - this.#start - 2
    if (size <= 65535) {
      p.buf.writeUInt16BE(size, this.#start)
      p.need(2)
      p.pos = p.buf.writeUInt16BE(0, p.pos)
      return
    }
    // Make room for the other chunk headers, starting with the last chunk.
    const extra = Math.ceil(size / 65535) - 1
    p.need(extra * 2 + 2)
    const from = this.#start + 2
    for (let i = extra; i > 0; i--) {
      const n = Math.min(65535, size - i * 65535)
      p.buf.copy(p.buf, from + i * 65535 + i * 2, from + i * 65535, from + i * 65535 + n)
      p.buf.writeUInt16BE(n, from + i * 65535 + (i - 1) * 2)
    }
    p.buf.writeUInt16BE(65535, this.#start)
    p.pos = p.buf.writeUInt16BE(0, p.pos + extra * 2)
  }
  /** One row of a result. */
  record(values: readonly unknown[], ctx: Exec): void {
    this.begin(MSG.RECORD, 1)
    this.packer.list(values.length)
    this.#ctx = ctx
    try {
      for (const v of values) this.packer.value(v)
    } catch (e) {
      // Nothing of a row that cannot be sent may stay behind.
      this.packer.pos = this.#start
      throw e
    } finally {
      this.#ctx = null
    }
    this.finish()
  }
  /** Hands over what was written, or `null` when there is nothing. The next messages go to a new buffer, which is not much larger than `size`. */
  take(size: number): Buffer | null {
    const p = this.packer
    if (p.pos === 0) return null
    const data = p.bytes()
    p.buf = Buffer.allocUnsafe(p.buf.length > 4 * size ? size : p.buf.length)
    p.reset()
    return data
  }
}

/** Writes a node, relationship or path in the form of Bolt. `ids`: with element ids, which came with version 5. */
export function writeEntity(p: Packer, v: object, ctx: Exec, ids: boolean): boolean {
  const props = (r: NodeRecord | RelRecord): void => {
    if (!ctx.tx.exists(r)) {
      p.map(0)
      return
    }
    const { shape, values } = ctx.tx.props(r)
    p.map(values.length)
    for (let i = 0; i < values.length; i++) {
      p.string(shape.keys[i]!)
      p.value(values[i])
    }
  }
  if (v instanceof NodeRecord) {
    p.struct(TAG.NODE, ids ? 4 : 3)
    p.int(v.id)
    const labels = ctx.tx.exists(v) ? ctx.tx.labels(v).names : []
    p.list(labels.length)
    for (const l of labels) p.string(l)
    props(v)
    if (ids) p.string(elementIdOf(ctx, v))
    return true
  }
  if (v instanceof RelRecord) {
    p.struct(TAG.RELATIONSHIP, ids ? 8 : 5)
    p.int(v.id)
    p.int(v.start.id)
    p.int(v.end.id)
    p.string(ctx.tx.graph.types.names[v.type]!)
    props(v)
    if (ids) for (const x of [v, v.start, v.end]) p.string(elementIdOf(ctx, x))
    return true
  }
  if (v instanceof PathRecord) {
    const nodes = [...new Set(v.nodes)], rels = [...new Set(v.rels)]
    const nodeAt = new Map(nodes.map((n, i) => [n, i])), relAt = new Map(rels.map((r, i) => [r, i + 1]))
    p.struct(TAG.PATH, 3)
    p.list(nodes.length)
    for (const n of nodes) writeEntity(p, n, ctx, ids)
    p.list(rels.length)
    for (const r of rels) {
      p.struct(TAG.UNBOUND_RELATIONSHIP, ids ? 4 : 3)
      p.int(r.id)
      p.string(ctx.tx.graph.types.names[r.type]!)
      props(r)
      if (ids) p.string(elementIdOf(ctx, r))
    }
    p.list(v.rels.length * 2)
    v.rels.forEach((r, i) => {
      // Negative when the path follows the relationship backwards.
      p.int(r.start === v.nodes[i] ? relAt.get(r)! : -relAt.get(r)!)
      p.int(nodeAt.get(v.nodes[i + 1]!)!)
    })
    return true
  }
  return false
}
