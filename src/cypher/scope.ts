import type { InputPosition } from '../errors.ts'
import type { Graph } from '../store/graph.ts'
import { failAt } from './lexer.ts'
import { ANY, T } from './functions.ts'
import type { NameUse } from './warnings.ts'

export interface Variable {
  name: string
  slot: number
  /** Possible types as a bit set. */
  type: number
}

/** Names visible at one point of a query. */
export class Scope {
  readonly vars: Map<string, Variable>
  constructor(vars: Iterable<readonly [string, Variable]> = []) {
    this.vars = new Map(vars)
  }
  get(name: string): Variable | undefined {
    return this.vars.get(name)
  }
  copy(): Scope {
    return new Scope(this.vars)
  }
  lookup(name: string, pos: number): Variable {
    const v = this.vars.get(name)
    if (!v) throw failAt(pos, `Variable \`${name}\` not defined`, 'UndefinedVariable')
    return v
  }
}

/** The error for a name that already stands for something. `outside` holds what a subquery sees of the query around it. */
export function nameTaken(name: string, pos: number, outside?: ReadonlyMap<string, unknown>): Error {
  const message = outside?.has(name) ? `The variable \`${name}\` is shadowing a variable with the same name from the outer scope and needs to be renamed` : `Variable \`${name}\` already declared`
  return failAt(pos, message, 'VariableAlreadyBound')
}

/** Shared by everything compiled for one statement. */
export class CompileContext {
  readonly graph: Graph
  readonly text: string
  /** Parameters the statement needs. */
  readonly params = new Set<string>()
  slots = 0
  /** Set when the plan holds decisions based on the data, so it should be planned again when the data changes. */
  estimated = false
  /** Property names read from nodes and relationships, by their place in the text. */
  readonly names = new Map<number, NameUse>()

  constructor(graph: Graph, text: string) {
    this.graph = graph
    this.text = text
  }
  slot(): number {
    return this.slots++
  }
  declare(scope: Scope, name: string, type = ANY): Variable {
    const v = { name, slot: this.slot(), type }
    scope.vars.set(name, v)
    return v
  }
  /** Notes that a property is read, unless the value cannot be a node or relationship. */
  reads(name: string, pos: number, type: number): void {
    // Conditions such as `{name: 1}` in a pattern were rewritten and have no place of their own.
    if (!this.text.startsWith(name, pos) && !'`\'"'.includes(this.text[pos] ?? ' ')) return
    if ((type & (T.NODE | T.REL)) !== 0 && (type & ~(T.NODE | T.REL | T.NULL)) === 0) this.names.set(pos, { kind: 'key', name, pos })
  }
  position(offset: number): InputPosition {
    return positionOf(this.text, offset)
  }
}

export function positionOf(text: string, offset: number): InputPosition {
  let line = 1, start = 0
  for (let i = text.indexOf('\n'); i >= 0 && i < offset; i = text.indexOf('\n', i + 1)) {
    line++
    start = i + 1
  }
  return { offset, line, column: offset - start + 1 }
}
