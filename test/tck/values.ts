import { CypherDate, Duration, isTemporal } from '../../src/values/temporal.ts'
import { Float } from '../../src/values/int.ts'
import { NodeRecord, PathRecord, RelRecord } from '../../src/store/records.ts'
import type { Transaction } from '../../src/store/transaction.ts'

/** A value in a form that does not depend on ids or on the order of map keys. */
export type Shown = string | Shown[]

const LONG = /^-?\d+$/
/** Times without seconds, zones without a name and the like print differently in the TCK and in Neo4j. */
function plainTime(s: string): string {
  return s.replace(/^(\d{4,}-\d\d-\d\dT)?(\d\d:\d\d):00(?![.\d])/, '$1$2')
}
export function show(v: unknown, tx: Transaction, anyOrder = false): string {
  const go = (x: unknown): string => show(x, tx, anyOrder)
  const entries = (e: Iterable<readonly [string, unknown]>): string => {
    const all = [...e].map(([k, x]) => `${k}: ${go(x)}`).sort()
    return `{${all.join(', ')}}`
  }
  const props = (r: NodeRecord | RelRecord): string => {
    const { shape, values } = tx.props(r)
    return shape.keys.length === 0 ? '' : entries(shape.keys.map((k, i) => [k, values[i]] as const))
  }
  const node = (n: NodeRecord): string => `(${[...tx.labels(n).names].sort().map((l) => `:${l}`).join('')}${props(n)})`
  const rel = (r: RelRecord): string => `[:${tx.graph.types.names[r.type]!}${props(r)}]`
  if (v === null) return 'null'
  if (typeof v === 'string') return `'${plainTime(v)}'`
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : `float ${v}`
  if (v instanceof Float) return `float ${Object.is(v.value, -0) ? 0 : v.value}`
  if (typeof v === 'bigint' || typeof v === 'boolean') return String(v)
  if (Array.isArray(v)) {
    const items = v.map(go)
    return `[${(anyOrder ? items.sort() : items).join(', ')}]`
  }
  if (v instanceof Map) return entries(v as Map<string, unknown>)
  if (v instanceof NodeRecord) return node(v)
  if (v instanceof RelRecord) return rel(v)
  if (v instanceof PathRecord) {
    let s = node(v.nodes[0]!)
    v.rels.forEach((r, i) => {
      s += (r.start === v.nodes[i] ? `-${rel(r)}->` : `<-${rel(r)}-`) + node(v.nodes[i + 1]!)
    })
    return `<${s}>`
  }
  if (isTemporal(v) || v instanceof Duration || v instanceof CypherDate) return `'${plainTime(v.toString())}'`
  return String(v)
}

/** Reads a value as the TCK writes it and gives the same text as {@link show}. */
export function readExpected(text: string, anyOrder = false): string {
  let i = 0
  const space = (): void => {
    while (text[i] === ' ') i++
  }
  const fail = (): never => {
    throw new Error(`Cannot read the expected value at ${i}: ${text}`)
  }
  const eat = (s: string): boolean => {
    space()
    if (!text.startsWith(s, i)) return false
    i += s.length
    return true
  }
  const need = (s: string): void => {
    if (!eat(s)) fail()
  }
  const name = (): string => {
    space()
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1)
      const s = text.slice(i + 1, end)
      i = end + 1
      return s
    }
    const m = /^[\p{L}\p{N}_]+/u.exec(text.slice(i))
    if (!m) return fail()
    i += m[0].length
    return m[0]
  }
  const map = (): string => {
    need('{')
    const out: string[] = []
    while (!eat('}')) {
      const k = name()
      need(':')
      out.push(`${k}: ${value()}`)
      eat(',')
    }
    return `{${out.sort().join(', ')}}`
  }
  const node = (): string => {
    need('(')
    const labels: string[] = []
    while (eat(':')) labels.push(name())
    space()
    const props = text[i] === '{' ? map() : ''
    need(')')
    return `(${labels.sort().map((l) => `:${l}`).join('')}${props})`
  }
  const rel = (): string => {
    need('[')
    need(':')
    const type = name()
    space()
    const props = text[i] === '{' ? map() : ''
    need(']')
    return `[:${type}${props}]`
  }
  const value = (): string => {
    space()
    const c = text[i]!
    if (c === "'") {
      let s = ''
      for (i++; text[i] !== "'"; i++) {
        if (text[i] === '\\') i++
        if (i >= text.length) fail()
        s += text[i]
      }
      i++
      return `'${plainTime(s)}'`
    }
    if (c === '[') {
      if (/^\[\s*:/.test(text.slice(i))) return rel()
      i++
      const items: string[] = []
      while (!eat(']')) {
        items.push(value())
        eat(',')
      }
      return `[${(anyOrder ? items.sort() : items).join(', ')}]`
    }
    if (c === '{') return map()
    if (c === '(') return node()
    if (c === '<') {
      i++
      let s = node()
      while (!eat('>')) {
        const back = eat('<')
        need('-')
        const r = rel()
        need('-')
        if (!back) need('>')
        s += (back ? `<-${r}-` : `-${r}->`) + node()
      }
      return `<${s}>`
    }
    const m = /^[^,\]}\s]+/.exec(text.slice(i))
    if (!m) return fail()
    i += m[0].length
    const w = m[0]
    if (w === 'null' || w === 'true' || w === 'false') return w
    if (LONG.test(w)) return String(BigInt(w))
    const x = w === 'NaN' ? NaN : /^-?Inf/.test(w) ? (w[0] === '-' ? -Infinity : Infinity) : Number(w)
    if (Number.isNaN(x) && w !== 'NaN') return fail()
    return `float ${Object.is(x, -0) ? 0 : x}`
  }
  const v = value()
  space()
  if (i < text.length) fail()
  return v
}
