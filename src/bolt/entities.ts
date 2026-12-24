import { fromEngine, Node, Path, type Properties, Relationship } from '../values/js.ts'
import { TAG } from './messages.ts'
import { Structure } from './packstream.ts'

/** Turns the structures that stand for nodes, relationships and paths into those. */
export function readEntity(v: object): unknown {
  if (!(v instanceof Structure)) return v
  const f = v.fields
  const props = (x: unknown): Properties => fromEngine(x, readEntity) as Properties
  // Servers before 5.0 only have numbers for ids. As text they work with elementId() there, too.
  const id = (long: unknown, element: unknown): string => (typeof element === 'string' ? element : String(long))
  switch (v.tag) {
    case TAG.NODE:
      return new Node(id(f[0], f[3]), f[1] as string[], props(f[2]))
    case TAG.RELATIONSHIP:
      return new Relationship(id(f[0], f[5]), f[3] as string, id(f[1], f[6]), id(f[2], f[7]), props(f[4]))
    case TAG.PATH: {
      const nodes = (f[0] as object[]).map((n) => readEntity(n) as Node)
      const rels = f[1] as Structure[]
      const steps = f[2] as number[]
      const walk = [nodes[0]!]
      const out: Relationship[] = []
      for (let i = 0; i < steps.length; i += 2) {
        const at = steps[i]!, to = nodes[steps[i + 1]!]!, from = walk[walk.length - 1]!
        const r = rels[Math.abs(at) - 1]!.fields
        const [start, end] = at > 0 ? [from, to] : [to, from]
        out.push(new Relationship(id(r[0], r[3]), r[1] as string, start.elementId, end.elementId, props(r[2])))
        walk.push(to)
      }
      return new Path(walk, out)
    }
  }
  return v
}
