import { Packer, Unpacker } from '../bolt/packstream.ts'
import type { Graph } from '../store/graph.ts'
import { type NodeRecord, RelList } from '../store/records.ts'

/*
 * A query without ORDER BY returns relationships in the order in which a node holds them: the order of the commits. A
 * copy of the graph is built in the order of ids. Nodes where the two differ are sent again, so that a query gives the
 * same rows in the same order wherever it runs, which matters to those who read a result in pages.
 */
function inOrder(lists: readonly RelList[]): boolean {
  let before = -1
  for (const l of lists) {
    let last = -1, first = -1
    for (let i = 0; i < l.size; i++) {
      const r = l.items[i]
      if (r == null) continue
      if (r.id < last) return false
      last = r.id
      if (first < 0) first = r.id
    }
    // Types stand in the order in which the node got them.
    if (first < before) return false
    before = first
  }
  return true
}

/** Writes the order of a node's relationships if it is not the order of their ids. */
export function writeOrder(out: Packer, n: NodeRecord): void {
  for (const side of [0, 1] as const) {
    const lists = side === 0 ? n.outs : n.ins
    if (lists === null || inOrder(lists)) continue
    out.varint(n.id)
    out.varint(side)
    out.varint(lists.length)
    for (const l of lists) {
      out.varint(l.type)
      out.varint(l.live)
      for (let i = 0; i < l.size; i++) if (l.items[i] != null) out.varint(l.items[i]!.id)
    }
  }
}
export function applyOrder(graph: Graph, data: Buffer): void {
  const i = new Unpacker(data)
  while (i.pos < i.end) {
    const n = graph.nodes.get(i.varint()), side = i.varint()
    const lists: RelList[] = []
    for (let left = i.varint(); left > 0; left--) {
      const list = new RelList(i.varint())
      for (let count = i.varint(); count > 0; count--) {
        const r = graph.rels.get(i.varint())
        if (!r) throw new Error('A relationship is missing.')
        const at = list.add(r)
        if (side === 0) r.outPos = at
        else r.inPos = at
      }
      lists.push(list)
    }
    if (!n) throw new Error('A node is missing.')
    if (side === 0) n.outs = lists
    else n.ins = lists
  }
}
