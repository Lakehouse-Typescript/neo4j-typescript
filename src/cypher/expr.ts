import { argumentError, Neo4jError, syntaxError, typeError } from '../errors.ts'
import { countList } from '../memory.ts'
import type { Transaction } from '../store/transaction.ts'
import { NodeRecord, RelRecord, Vector } from '../store/records.ts'
import { compareValues, equals, groupKey, listContains } from '../values/compare.ts'
import { debugValue } from '../values/format.ts'
import { iadd, idiv, imod, imul, ineg, isInt, isNumber, isub, mkFloat, toDouble, type Int } from '../values/int.ts'
import { Point, pointField } from '../values/spatial.ts'
import { addDuration, Duration, durationField, isTemporal, minusDuration, negateDuration, plusDuration, scaleDuration, temporalField } from '../values/temporal.ts'
import type { Expr, LabelExpr, PathPattern, Query } from './ast.ts'
import type { Exec, Fn, Row } from './exec.ts'
import { AGGREGATES, ANY, describe, FUNCTIONS, NUM, propertiesOf, T, TEMPORAL, toText, typeNames, whole, type FunctionSpec } from './functions.ts'
import { gqlTypes } from '../gql-status.ts'
import { matchesWhole } from './regex.ts'
import { failAt } from './lexer.ts'
import type { CompileContext, Scope } from './scope.ts'
import { matchesType } from './types.ts'

export interface Compiled {
  f: Fn
  /** Possible result types. */
  t: number
}

/** What the planner adds: expressions that hold a query of their own. */
export interface SubqueryCompiler {
  subquery(type: 'exists' | 'count' | 'collect', query: Query, scope: Scope, pos: number): Compiled
  pattern(pattern: PathPattern, scope: Scope): Fn
  patternComprehension(e: Extract<Expr, { k: 'patComp' }>, scope: Scope): Compiled
  shortest(pattern: PathPattern, scope: Scope): Compiled
}

const PROP_BASE = T.NODE | T.REL | T.MAP | TEMPORAL | T.DUR | T.POINT

const named = (e: Expr): string => (e.k === 'var' ? `\`${e.name}\`` : 'the expression')

/** `what` names the value that has the wrong type, such as an argument of a function. */
export function mismatch(expected: number, actual: number, pos: number, what?: string): Neo4jError {
  const want = typeNames(expected), was = typeNames(actual & ~T.NULL || actual)
  const got = was.includes(' or ') ? 'ANY' : gqlTypes(was, false)
  const at = { offset: pos, line: 0, column: 0 }
  return new Neo4jError('Neo.ClientError.Statement.SyntaxError', `Type mismatch: expected ${want} but was ${was}`, {
    position: at, compileTime: true, detail: 'InvalidArgumentType', gqlStatus: what === undefined ? '42001' : '22G03',
    gqlCause: what === undefined
      ? { gqlStatus: '22NB1', description: `error: data exception - type mismatch. Type mismatch: expected to be ${gqlTypes(want)} but was '${got}'.` }
      : { gqlStatus: '22N27', description: `error: data exception - invalid entity type. Invalid input '${got}' for ${what}. Expected to be ${gqlTypes(want)}.` },
  })
}

/** Reads one property. Remembers where the last record's shape keeps it, since neighbours tend to share shapes. */
export function propertyReader(key: string): (v: NodeRecord | RelRecord, tx: Transaction) => unknown {
  let shape: unknown = null
  let slot = -1
  return (v, tx) => {
    if (v.pending === null && v.state !== 2) {
      if (v.shape !== shape) {
        shape = v.shape
        slot = v.shape.slot(key)
      }
      return slot < 0 ? null : v.values[slot]
    }
    return tx.prop(v, key)
  }
}

export function getProperty(v: unknown, key: string, tx: Transaction): unknown {
  if (v === null) return null
  if (v instanceof NodeRecord || v instanceof RelRecord) return tx.prop(v, key)
  if (v instanceof Map) return v.get(key) ?? null
  if (isTemporal(v)) {
    const x = temporalField(v, key)
    if (x === undefined) throw typeError(`No such field: ${key}`)
    return x
  }
  if (v instanceof Duration) {
    const x = durationField(v, key)
    if (x === undefined) throw typeError(`No such field: ${key}`)
    return x
  }
  if (v instanceof Point) {
    const x = pointField(v, key)
    if (x === undefined) throw argumentError(`Field: ${key} is not available on ${v.crs} point: ${v.toString()}`)
    return x
  }
  throw typeError(`Type mismatch: expected a map but was ${describe(v)}`, 'InvalidArgumentType')
}

export class ExprCompiler {
  readonly cc: CompileContext
  subs!: SubqueryCompiler
  constructor(cc: CompileContext) {
    this.cc = cc
  }

  /** Compiles and checks the static type. */
  typed(e: Expr, scope: Scope, expected: number): Fn {
    const c = this.compile(e, scope)
    if ((c.t & expected) === 0 && c.t !== T.NULL) throw mismatch(expected, c.t, e.pos)
    return c.f
  }

  /** A condition: `true`, `false` or `null`. Patterns are allowed here. */
  predicate(e: Expr, scope: Scope): Fn {
    switch (e.k) {
      case 'pattern': return this.subs.pattern(e.pattern, scope)
      case 'not': {
        const f = this.predicate(e.expr, scope)
        return (row, ctx) => {
          const v = f(row, ctx)
          return v === null ? null : !v
        }
      }
      case 'and': return and(e.items.map((x) => this.predicate(x, scope)))
      case 'or': return or(e.items.map((x) => this.predicate(x, scope)))
      case 'bin':
        if (e.op === 'xor') {
          const a = this.predicate(e.l, scope), b = this.predicate(e.r, scope)
          return (row, ctx) => {
            const x = a(row, ctx), y = b(row, ctx)
            return x === null || y === null ? null : x !== y
          }
        }
    }
    const c = this.compile(e, scope)
    if (c.t === T.LIST) throw syntaxError('Coercion of list to boolean is not allowed. Please use `NOT isEmpty(...)` instead.', { offset: e.pos, line: 0, column: 0 }, 'InvalidArgumentType')
    if (c.t !== T.NULL && (c.t & T.BOOL) === 0) throw mismatch(T.BOOL, c.t, e.pos)
    if (c.t === T.BOOL || c.t === (T.BOOL | T.NULL)) return c.f
    return (row, ctx) => {
      const v = c.f(row, ctx)
      if (v === null || typeof v === 'boolean') return v
      throw typeError(`Type mismatch: expected a boolean but was ${describe(v)}`)
    }
  }

  compile(e: Expr, scope: Scope): Compiled {
    switch (e.k) {
      case 'lit': {
        const v = e.value
        return { f: () => v, t: v === null ? T.NULL : typeof v === 'boolean' ? T.BOOL : typeof v === 'string' ? T.STR : isInt(v) ? T.INT : T.FLOAT }
      }
      case 'param': {
        this.cc.params.add(e.name)
        const name = e.name
        return { f: (_, ctx) => ctx.params.get(name), t: ANY }
      }
      case 'var': {
        const { slot, type } = scope.lookup(e.name, e.pos)
        return { f: (row) => row[slot], t: type }
      }
      case 'slot': {
        const { slot } = e
        return { f: (row) => row[slot], t: ANY }
      }
      case 'prop': return this.property(e, scope)
      case 'index': return this.index(e, scope)
      case 'slice': {
        const list = this.typed(e.expr, scope, T.LIST)
        const from = e.from ? this.typed(e.from, scope, T.INT) : null
        const to = e.to ? this.typed(e.to, scope, T.INT) : null
        return {
          t: T.LIST | T.NULL,
          f: (row, ctx) => {
            const l = list(row, ctx)
            const a = from ? from(row, ctx) : 0, b = to ? to(row, ctx) : undefined
            if (l === null || a === null || b === null) return null
            if (!Array.isArray(l)) throw typeError(`Type mismatch: expected List<T> but was ${describe(l)}`)
            const i = whole(a), j = b === undefined ? undefined : whole(b)
            if (i === null || j === null) throw typeError('Slice bounds must be integers')
            const part = l.slice(Number(i), j === undefined ? undefined : Number(j))
            countList(part.length)
            return part
          },
        }
      }
      case 'list': {
        const items = e.items.map((x) => this.compile(x, scope).f)
        if (e.items.every((x) => x.k === 'lit')) {
          const value = Object.freeze(items.map((f) => f([], undefined as unknown as Exec)))
          return { f: () => value, t: T.LIST }
        }
        return { f: (row, ctx) => items.map((f) => f(row, ctx)), t: T.LIST }
      }
      case 'map': {
        const entries = e.entries.map(([k, x]) => [k, this.compile(x, scope).f] as const)
        return {
          t: T.MAP,
          f: (row, ctx) => {
            const m = new Map<string, unknown>()
            for (const [k, f] of entries) m.set(k, f(row, ctx))
            return m
          },
        }
      }
      case 'mapProj': return this.mapProjection(e, scope)
      case 'fn': return this.call(e, scope)
      case 'countStar': throw this.misplacedAggregate('count(*)', e.pos)
      case 'and': case 'or': case 'not': return { f: this.predicate(e, scope), t: T.BOOL | T.NULL }
      case 'neg': case 'plus': {
        const x = this.compile(e.expr, scope)
        if ((x.t & (NUM | T.DUR)) === 0 && x.t !== T.NULL) throw mismatch(NUM | T.DUR, x.t, e.expr.pos)
        const { f } = x
        const t = (x.t & (NUM | T.DUR)) | T.NULL
        if (e.k === 'plus') return { f, t }
        return {
          t,
          f: (row, ctx) => {
            const v = f(row, ctx)
            if (v === null) return null
            if (isInt(v)) return ineg(v)
            if (isNumber(v)) return mkFloat(-toDouble(v))
            if (v instanceof Duration) return negateDuration(v)
            throw typeError(`Cannot negate ${describe(v)}`)
          },
        }
      }
      case 'bin': return this.binary(e, scope)
      case 'isNull': {
        const { f } = this.compile(e.expr, scope)
        return e.not ? { f: (row, ctx) => f(row, ctx) !== null, t: T.BOOL } : { f: (row, ctx) => f(row, ctx) === null, t: T.BOOL }
      }
      case 'isTyped': {
        const { f } = this.compile(e.expr, scope)
        const { type, not } = e
        return { f: (row, ctx) => matchesType(f(row, ctx), type) !== not, t: T.BOOL }
      }
      case 'isNorm': {
        const { f } = this.compile(e.expr, scope)
        const { form, not } = e
        return {
          t: T.BOOL | T.NULL,
          f: (row, ctx) => {
            const v = f(row, ctx)
            return typeof v === 'string' ? (v.normalize(form) === v) !== not : null
          },
        }
      }
      case 'labels': {
        const base = this.compile(e.expr, scope)
        if ((base.t & (T.NODE | T.REL)) === 0 && base.t !== T.NULL) throw mismatch(T.NODE | T.REL, base.t, e.expr.pos)
        const test = this.labelTest(e.label, scope)
        const f = base.f
        return {
          t: T.BOOL | T.NULL,
          f: (row, ctx) => {
            const v = f(row, ctx)
            if (v === null) return null
            if (v instanceof NodeRecord || v instanceof RelRecord) return test(v, row, ctx)
            throw typeError(`Type mismatch: expected Node or Relationship but was ${describe(v)}`)
          },
        }
      }
      case 'case': {
        const whens = e.whens.map((w) => ({ cond: w.conds.length === 1 ? this.predicate(w.conds[0]!, scope) : or(w.conds.map((c) => this.predicate(c, scope))), then: this.compile(w.then, scope) }))
        const other = e.else ? this.compile(e.else, scope) : null
        return {
          t: whens.reduce((m, w) => m | w.then.t, other ? other.t : T.NULL),
          f: (row, ctx) => {
            for (const w of whens) if (w.cond(row, ctx) === true) return w.then.f(row, ctx)
            return other ? other.f(row, ctx) : null
          },
        }
      }
      case 'listComp': {
        const list = this.typed(e.list, scope, T.LIST)
        const inner = scope.copy()
        const { slot } = this.cc.declare(inner, e.name, this.itemType(e.list, scope))
        const where = e.where ? this.predicate(e.where, inner) : null
        const map = e.map ? this.compile(e.map, inner).f : null
        return {
          t: T.LIST | T.NULL,
          f: (row, ctx) => {
            const l = asList(list(row, ctx))
            if (l === null) return null
            const out: unknown[] = []
            for (const x of l) {
              ctx.tick()
              row[slot] = x
              if (where === null || where(row, ctx) === true) out.push(map === null ? x : map(row, ctx))
            }
            return out
          },
        }
      }
      case 'quant': {
        const list = this.typed(e.list, scope, T.LIST)
        const inner = scope.copy()
        const { slot } = this.cc.declare(inner, e.name, this.itemType(e.list, scope))
        if (!e.where) throw failAt(e.pos, `${e.type}(...) requires a WHERE predicate`)
        const where = this.predicate(e.where, inner)
        const { type } = e
        return {
          t: T.BOOL | T.NULL,
          f: (row, ctx) => {
            const l = asList(list(row, ctx))
            if (l === null) return null
            let yes = 0, unknown = false
            for (const x of l) {
              ctx.tick()
              row[slot] = x
              const v = where(row, ctx)
              if (v === null) unknown = true
              else if (v) {
                if (type === 'any') return true
                if (type === 'none') return false
                if (++yes > 1 && type === 'single') return false
              } else if (type === 'all') return false
            }
            if (unknown) return null
            return type === 'all' || type === 'none' ? true : type === 'any' ? false : yes === 1
          },
        }
      }
      case 'reduce': {
        const list = this.typed(e.list, scope, T.LIST)
        const init = this.compile(e.init, scope).f
        const inner = scope.copy()
        const acc = this.cc.declare(inner, e.acc).slot
        const { slot } = this.cc.declare(inner, e.name)
        const step = this.compile(e.expr, inner).f
        const until = e.until ? this.predicate(e.until, inner) : null
        return {
          t: until ? T.BOOL : ANY,
          f: (row, ctx) => {
            const l = asList(list(row, ctx))
            if (l === null) return null
            let a = init(row, ctx)
            for (const x of l) {
              ctx.tick()
              row[acc] = a
              row[slot] = x
              a = step(row, ctx)
              if (until) {
                row[acc] = a
                if (until(row, ctx) !== true) return false
              }
            }
            return until ? true : a
          },
        }
      }
      case 'patComp': return this.subs.patternComprehension(e, scope)
      case 'pattern':
        throw failAt(e.pos, 'A pattern expression should only be used in order to test the existence of a pattern. It should therefore only be used in contexts that evaluate to a boolean, e.g. inside the function exists() or in a WHERE-clause. No other uses are allowed, instead they should be replaced by a pattern comprehension.')
      case 'shortest': return this.subs.shortest(e.pattern, scope)
      case 'subquery': return this.subs.subquery(e.type, e.query, scope, e.pos)
    }
  }

  misplacedAggregate(name: string, pos: number): Neo4jError {
    return failAt(pos, `Invalid use of aggregating function ${name}(...) in this context`, 'InvalidAggregation')
  }

  /** Type of the items of a list written out in the query. */
  itemType(list: Expr, scope: Scope): number {
    if (list.k !== 'list' || list.items.length === 0 || list.items.length > 100) return ANY
    return list.items.reduce((t, x) => t | (x.k === 'lit' || x.k === 'neg' ? this.compile(x, scope).t : ANY), 0)
  }
  property(e: Extract<Expr, { k: 'prop' }>, scope: Scope): Compiled {
    const base = this.compile(e.expr, scope)
    if ((base.t & PROP_BASE) === 0 && base.t !== T.NULL) throw mismatch(T.MAP | T.NODE | T.REL | T.POINT | T.DUR | TEMPORAL, base.t, e.expr.pos, named(e.expr))
    const { f } = base
    const { key } = e
    const dot = /\S/.exec(this.cc.text.slice(e.pos + 1, e.pos + 100))
    this.cc.reads(key, e.pos + 1 + (dot?.index ?? 0), base.t)
    const read = propertyReader(key)
    return {
      t: ANY,
      f: (row, ctx) => {
        const v = f(row, ctx)
        if (v instanceof NodeRecord || v instanceof RelRecord) return read(v, ctx.tx)
        return getProperty(v, key, ctx.tx)
      },
    }
  }

  index(e: Extract<Expr, { k: 'index' }>, scope: Scope): Compiled {
    const base = this.compile(e.expr, scope), at = this.compile(e.index, scope)
    if ((base.t & (T.LIST | T.MAP | T.NODE | T.REL)) === 0 && base.t !== T.NULL) throw mismatch(T.LIST, base.t, e.expr.pos, named(e.expr))
    if (base.t === T.LIST && (at.t & T.INT) === 0 && at.t !== T.NULL) {
      const was = typeNames(at.t & ~T.NULL)
      throw syntaxError(`Type mismatch: list index must be given as Integer, but was ${was}`, { offset: e.index.pos, line: 0, column: 0 }, 'InvalidArgumentType')
    }
    if (e.index.k === 'lit' && typeof e.index.value === 'string') this.cc.reads(e.index.value, e.index.pos, base.t)
    return {
      t: ANY,
      f: (row, ctx) => {
        const v = base.f(row, ctx), i = at.f(row, ctx)
        if (v === null || i === null) return null
        if (Array.isArray(v)) {
          if (!isInt(i)) throw typeError(`Cannot access a list using an non-integer number index, got ${debugValue(i)}`)
          const n = Number(i)
          return v[n < 0 ? v.length + n : n] ?? null
        }
        if (v instanceof Map || v instanceof NodeRecord || v instanceof RelRecord) {
          if (typeof i !== 'string') throw typeError(`Cannot access a map '${debugValue(v)}' by key '${debugValue(i)}': the key must be a String`, v instanceof Map ? 'MapElementAccessByNonString' : 'InvalidArgumentType')
          return getProperty(v, i, ctx.tx)
        }
        throw typeError(`${describe(v)} is not a collection or a map. Element access is only possible by performing a collection lookup using an integer index, or by performing a map lookup using a string key`)
      },
    }
  }

  mapProjection(e: Extract<Expr, { k: 'mapProj' }>, scope: Scope): Compiled {
    const { slot, type } = scope.lookup(e.name, e.pos)
    if ((type & (T.NODE | T.REL | T.MAP)) === 0 && type !== T.NULL) throw mismatch(T.MAP | T.NODE | T.REL, type, e.pos)
    const items = e.items.map((i): ((m: Map<string, unknown>, v: unknown, row: Row, ctx: Exec) => void) => {
      switch (i.k) {
        case 'all': return (m, v, _, ctx) => {
          const all = v instanceof Map ? (v as Map<string, unknown>) : propertiesOf(ctx.tx, v as NodeRecord)
          for (const [k, x] of all) m.set(k, x)
        }
        case 'prop':
          this.cc.reads(i.key, i.pos, type)
          return (m, v, _, ctx) => m.set(i.key, getProperty(v, i.key, ctx.tx))
        case 'var': {
          const s = scope.lookup(i.name, i.pos).slot
          return (m, _, row) => m.set(i.name, row[s])
        }
        case 'entry': {
          const { f } = this.compile(i.expr, scope)
          return (m, _, row, ctx) => m.set(i.key, f(row, ctx))
        }
      }
    })
    return {
      t: T.MAP | T.NULL,
      f: (row, ctx) => {
        const v = row[slot]
        if (v === null) return null
        if (!(v instanceof Map || v instanceof NodeRecord || v instanceof RelRecord)) throw typeError(`Type mismatch: expected a map but was ${describe(v)}`)
        const m = new Map<string, unknown>()
        for (const put of items) put(m, v, row, ctx)
        return m
      },
    }
  }

  call(e: Extract<Expr, { k: 'fn' }>, scope: Scope): Compiled {
    const lower = e.name.toLowerCase()
    if (AGGREGATES[lower]) throw this.misplacedAggregate(e.name, e.pos)
    if (lower === 'exists' && e.args.length === 1) {
      const a = e.args[0]!
      if (a.k === 'pattern') return { f: this.subs.pattern(a.pattern, scope), t: T.BOOL }
      if (a.k !== 'prop' && a.k !== 'index') throw failAt(e.pos, 'Argument to exists(...) is not a property or pattern', 'InvalidArgumentType')
      const { f } = this.compile(a, scope)
      return { f: (row, ctx) => f(row, ctx) !== null, t: T.BOOL }
    }
    if (lower === 'property_exists' && e.args.length === 2 && e.args[1]!.k === 'var') {
      return this.compile({ k: 'isNull', not: true, pos: e.pos, expr: { k: 'prop', expr: e.args[0]!, key: e.args[1]!.name, pos: e.pos } }, scope)
    }
    const spec = FUNCTIONS.get(lower)
    if (!spec) {
      const message = `Unknown function '${e.name}'`
      throw syntaxError(message, { offset: e.pos, line: 0, column: 0 }, 'UnknownFunction', { gqlStatus: '42N48', description: `error: syntax error or access rule violation - no such function. The function ${e.name}() was not found. Verify that the spelling is correct.` })
    }
    if (e.distinct) throw failAt(e.pos, `Invalid use of DISTINCT with function '${e.name}'`)
    if (e.args.length < spec.min || (!spec.variadic && e.args.length > spec.args.length)) {
      const need = spec.min === spec.args.length ? String(spec.min) : `${spec.min} to ${spec.args.length}`
      throw failAt(e.pos, `${e.args.length < spec.min ? 'Insufficient' : 'Too many'} parameters for function '${e.name}': expected ${need}, got ${e.args.length}`, 'InvalidNumberOfArguments')
    }
    const args = e.args.map((a, i) => {
      if (a.k === 'pattern' && lower !== 'exists') throw failAt(a.pos, 'A pattern expression should only be used in order to test the existence of a pattern. It can no longer be used inside the function size(), an alternative is to replace size() with COUNT {}.')
      const c = this.compile(a, scope)
      const want = spec.args[Math.min(i, spec.args.length - 1)]!
      if ((c.t & want) === 0 && c.t !== T.NULL) throw mismatch(want, c.t, a.pos, `argument at index ${i} of function ${e.name}()`)
      return c
    })
    return this.apply(spec, args)
  }

  apply(spec: FunctionSpec, args: Compiled[]): Compiled {
    const { nulls } = spec
    const fn: FunctionSpec['fn'] = spec.ret !== T.LIST ? spec.fn : (values, ctx) => {
      const l = spec.fn(values, ctx)
      if (l !== null) countList((l as unknown[]).length)
      return l
    }
    const fs = args.map((a) => a.f)
    const t = spec.name === 'coalesce' ? args.reduce((m, a) => m | a.t, 0) : spec.ret | T.NULL
    if (fs.length === 1 && !nulls) {
      const f = fs[0]!
      return {
        t,
        f: (row, ctx) => {
          const v = f(row, ctx)
          return v === null ? null : fn([v], ctx)
        },
      }
    }
    return {
      t,
      f: (row, ctx) => {
        const values = new Array<unknown>(fs.length)
        for (let i = 0; i < fs.length; i++) {
          const v = fs[i]!(row, ctx)
          if (v === null && !nulls) return null
          values[i] = v
        }
        return fn(values, ctx)
      },
    }
  }

  binary(e: Extract<Expr, { k: 'bin' }>, scope: Scope): Compiled {
    if (e.op === 'xor') return { f: this.predicate(e, scope), t: T.BOOL | T.NULL }
    const l = this.compile(e.l, scope), r = this.compile(e.r, scope)
    const a = l.f, b = r.f
    const bool = T.BOOL | T.NULL
    const check = (c: Compiled, mask: number, at: Expr): void => {
      if ((c.t & mask) === 0 && c.t !== T.NULL) throw mismatch(mask, c.t, at.pos)
    }
    switch (e.op) {
      case '=': return { t: bool, f: (row, ctx) => equals(a(row, ctx), b(row, ctx)) }
      case '<>': return {
        t: bool,
        f: (row, ctx) => {
          const v = equals(a(row, ctx), b(row, ctx))
          return v === null ? null : !v
        },
      }
      case '<': return { t: bool, f: (row, ctx) => { const c = compareValues(a(row, ctx), b(row, ctx)); return c === null ? null : c < 0 } }
      case '<=': return { t: bool, f: (row, ctx) => { const x = a(row, ctx), y = b(row, ctx), c = compareValues(x, y); return c === null ? sameAmount(x, y) : c <= 0 } }
      case '>': return { t: bool, f: (row, ctx) => { const c = compareValues(a(row, ctx), b(row, ctx)); return c === null ? null : c > 0 } }
      case '>=': return { t: bool, f: (row, ctx) => { const x = a(row, ctx), y = b(row, ctx), c = compareValues(x, y); return c === null ? sameAmount(x, y) : c >= 0 } }
      case 'in': {
        check(r, T.LIST, e.r)
        return { t: bool, f: membership(a, b) }
      }
      case 'startsWith': return { t: bool, f: text(a, b, (x, y) => x.startsWith(y)) }
      case 'endsWith': return { t: bool, f: text(a, b, (x, y) => x.endsWith(y)) }
      case 'contains': return { t: bool, f: text(a, b, (x, y) => x.includes(y)) }
      case '=~': {
        check(l, T.STR, e.l)
        check(r, T.STR, e.r)
        return { t: bool, f: text(a, b, matchesWhole) }
      }
      case '||': {
        check(l, T.STR | T.LIST | T.BYTES, e.l)
        check(r, T.STR | T.LIST | T.BYTES, e.r)
        return {
          t: (l.t | r.t) & (T.STR | T.LIST) | T.NULL,
          f: (row, ctx) => {
            const x = a(row, ctx), y = b(row, ctx)
            if (x === null || y === null) return null
            if (typeof x === 'string' && typeof y === 'string') return x + y
            if (Array.isArray(x) && Array.isArray(y)) {
              countList(x.length + y.length)
              return x.concat(y)
            }
            throw typeError(`Cannot concatenate ${describe(x)} and ${describe(y)}`)
          },
        }
      }
      case '+': {
        const lt = l.t & ~T.NULL, rt = r.t & ~T.NULL
        let t: number = ANY
        if (lt && rt && ((lt | rt) & T.LIST) === 0) {
          // Text takes truth values, too, and two maps are merged.
          const plain = NUM | T.STR | T.DUR | TEMPORAL | (lt === T.STR || rt === T.STR ? T.BOOL : 0) | (lt === T.MAP && rt === T.MAP ? T.MAP : 0)
          if ((lt & plain) === 0) throw mismatch(NUM | T.STR | T.DUR | TEMPORAL | T.LIST, l.t, e.l.pos)
          if ((rt & plain) === 0) throw mismatch(NUM | T.STR | T.DUR | TEMPORAL | T.LIST, r.t, e.r.pos)
          t = ((lt | rt) & ~NUM) === 0 ? ((lt | rt) & T.FLOAT ? ((lt === T.FLOAT || rt === T.FLOAT) ? T.FLOAT : NUM) : T.INT) : lt === T.STR || rt === T.STR ? T.STR : ANY
        } else if (lt === T.LIST || rt === T.LIST) t = T.LIST
        return { t: t | T.NULL, f: (row, ctx) => add(a(row, ctx), b(row, ctx)) }
      }
      case '-': {
        check(l, NUM | T.DUR | TEMPORAL, e.l)
        check(r, NUM | T.DUR, e.r)
        return { t: numeric(l.t, r.t) || NUM | T.DUR | TEMPORAL | T.NULL, f: (row, ctx) => subtract(a(row, ctx), b(row, ctx)) }
      }
      case '*': {
        check(l, NUM | T.DUR, e.l)
        check(r, NUM | T.DUR, e.r)
        return { t: numeric(l.t, r.t) || NUM | T.DUR | T.NULL, f: (row, ctx) => multiply(a(row, ctx), b(row, ctx)) }
      }
      case '/': {
        check(l, NUM | T.DUR, e.l)
        check(r, NUM, e.r)
        return { t: numeric(l.t, r.t) || NUM | T.DUR | T.NULL, f: (row, ctx) => divide(a(row, ctx), b(row, ctx)) }
      }
      case '%': {
        check(l, NUM, e.l)
        check(r, NUM, e.r)
        return {
          t: numeric(l.t, r.t) || NUM | T.NULL,
          f: (row, ctx) => {
            const x = a(row, ctx), y = b(row, ctx)
            if (x === null || y === null) return null
            if (isInt(x) && isInt(y)) return imod(x, y)
            return mkFloat(num(x, '%', y) % num(y, '%', x))
          },
        }
      }
      case '^': {
        check(l, NUM, e.l)
        check(r, NUM, e.r)
        return {
          t: T.FLOAT | T.NULL,
          f: (row, ctx) => {
            const x = a(row, ctx), y = b(row, ctx)
            if (x === null || y === null) return null
            return mkFloat(num(x, '^', y) ** num(y, '^', x))
          },
        }
      }
    }
  }

  /** Test for a label expression on a node, or a type expression on a relationship. */
  labelTest(e: LabelExpr, scope: Scope): (v: NodeRecord | RelRecord, row: Row, ctx: Exec) => boolean {
    switch (e.k) {
      case 'name': {
        const { graph } = this.cc
        const { name } = e
        let label = -1, type = -1
        return (v, _, ctx) => {
          if (v instanceof NodeRecord) {
            if (label < 0 && (label = graph.labels.id(name)) < 0) return false
            return ctx.tx.labels(v).has(label)
          }
          if (type < 0 && (type = graph.types.id(name)) < 0) return false
          return v.type === type
        }
      }
      case 'any': return (v, _, ctx) => v instanceof RelRecord || ctx.tx.labels(v).ids.length > 0
      case 'not': {
        const f = this.labelTest(e.e, scope)
        return (v, row, ctx) => !f(v, row, ctx)
      }
      case 'and': case 'or': {
        const l = this.labelTest(e.l, scope), r = this.labelTest(e.r, scope)
        return e.k === 'and' ? (v, row, ctx) => l(v, row, ctx) && r(v, row, ctx) : (v, row, ctx) => l(v, row, ctx) || r(v, row, ctx)
      }
      case 'dynamic': {
        const names = this.dynamicNames(e, scope)
        const { any } = e
        return (v, row, ctx) => {
          const list = names(row, ctx)
          const has = (n: string): boolean => (v instanceof NodeRecord ? ctx.tx.labels(v).names.includes(n) : ctx.tx.graph.types.names[v.type] === n)
          return any ? list.some(has) : list.every(has)
        }
      }
    }
  }
  /** Names given by `$(expr)`: a string or a list of strings. */
  dynamicNames(e: Extract<LabelExpr, { k: 'dynamic' }>, scope: Scope): (row: Row, ctx: Exec) => string[] {
    const { f } = this.compile(e.expr, scope)
    return (row, ctx) => {
      const v = f(row, ctx)
      const list = Array.isArray(v) ? v : [v]
      for (const x of list) if (typeof x !== 'string') throw typeError(`Expected a string or a list of strings for a dynamic label or type, but was ${describe(x)}`)
      return list as string[]
    }
  }
}

export function and(fs: Fn[]): Fn {
  if (fs.length === 1) return fs[0]!
  if (fs.length === 2) {
    const [a, b] = fs as [Fn, Fn]
    return (row, ctx) => {
      const x = a(row, ctx)
      if (x === false) return false
      const y = b(row, ctx)
      return y === false ? false : x === null || y === null ? null : true
    }
  }
  return (row, ctx) => {
    let unknown = false
    for (const f of fs) {
      const v = f(row, ctx)
      if (v === false) return false
      if (v === null) unknown = true
    }
    return unknown ? null : true
  }
}
function or(fs: Fn[]): Fn {
  return (row, ctx) => {
    let unknown = false
    for (const f of fs) {
      const v = f(row, ctx)
      if (v === true) return true
      if (v === null) unknown = true
    }
    return unknown ? null : false
  }
}
function text(a: Fn, b: Fn, test: (x: string, y: string) => boolean): Fn {
  return (row, ctx) => {
    const x = a(row, ctx), y = b(row, ctx)
    return typeof x === 'string' && typeof y === 'string' ? test(x, y) : null
  }
}
/** `x IN list`. A list that stays the same between rows is turned into a set once. */
function membership(a: Fn, b: Fn): Fn {
  let last: unknown = null
  let set: Set<unknown> | null = null
  return (row, ctx) => {
    const l = b(row, ctx)
    if (l === null) return null
    if (!Array.isArray(l)) throw typeError(`Type mismatch: expected List<T> but was ${describe(l)}`)
    const x = a(row, ctx)
    if (l.length <= 8) return listContains(l, x)
    if (l !== last) {
      last = l
      set = l.every((v) => typeof v === 'string' || (typeof v === 'number' && v === v)) ? new Set(l.map(groupKey)) : null
    }
    if (set === null || (typeof x !== 'string' && typeof x !== 'number')) return listContains(l, x)
    return set.has(groupKey(x))
  }
}
function asList(v: unknown): readonly unknown[] | null {
  if (v === null) return null
  if (Array.isArray(v)) return v
  if (v instanceof Vector) return [...v.values]
  throw typeError(`Type mismatch: expected List<T> but was ${describe(v)}`)
}
function numeric(l: number, r: number): number {
  const m = (l | r) & ~T.NULL
  if ((m & ~NUM) !== 0 || m === 0) return 0
  return (m === T.INT ? T.INT : (l & ~T.NULL) === T.FLOAT || (r & ~T.NULL) === T.FLOAT ? T.FLOAT : NUM) | T.NULL
}
function num(v: unknown, op: string, other: unknown): number {
  if (isNumber(v)) return toDouble(v)
  throw typeError(`Cannot apply \`${op}\` to ${describe(v)} and ${describe(other)}`)
}

/** Durations and points have no order, but equal ones are both `<=` and `>=`. */
function sameAmount(x: unknown, y: unknown): true | null {
  return (x instanceof Duration || x instanceof Point) && equals(x, y) === true ? true : null
}
export function add(x: unknown, y: unknown): unknown {
  if (typeof x === 'number' && typeof y === 'number' && Number.isInteger(x) && Number.isInteger(y)) return iadd(x, y)
  if (x === null || y === null) return null
  if (Array.isArray(x)) {
    countList(x.length + (Array.isArray(y) ? y.length : 1))
    return Array.isArray(y) ? x.concat(y) : [...x, y]
  }
  if (Array.isArray(y)) return [x, ...y]
  if (isInt(x) && isInt(y)) return iadd(x, y)
  if (isNumber(x) && isNumber(y)) return mkFloat(toDouble(x) + toDouble(y))
  if (typeof x === 'string' || typeof y === 'string') {
    const s = toText(x), t = toText(y)
    if (s !== undefined && t !== undefined) return `${s}${t}`
  }
  if (x instanceof Duration) {
    if (y instanceof Duration) return plusDuration(x, y)
    if (isTemporal(y)) return addDuration(y, x)
  }
  if (y instanceof Duration && isTemporal(x)) return addDuration(x, y)
  if (x instanceof Map && y instanceof Map) return new Map([...x, ...y] as [string, unknown][])
  throw typeError(`Cannot add \`${describe(x)}\` and \`${describe(y)}\``)
}
function subtract(x: unknown, y: unknown): unknown {
  if (x === null || y === null) return null
  if (isInt(x) && isInt(y)) return isub(x, y)
  if (isNumber(x) && isNumber(y)) return mkFloat(toDouble(x) - toDouble(y))
  if (y instanceof Duration) {
    if (x instanceof Duration) return minusDuration(x, y)
    if (isTemporal(x)) return addDuration(x, negateDuration(y))
  }
  throw typeError(`Cannot subtract \`${describe(y)}\` from \`${describe(x)}\``)
}
function multiply(x: unknown, y: unknown): unknown {
  if (x === null || y === null) return null
  if (isInt(x) && isInt(y)) return imul(x, y)
  if (isNumber(x) && isNumber(y)) return mkFloat(toDouble(x) * toDouble(y))
  if (x instanceof Duration && isNumber(y)) return scaleDuration(x, y, false)
  if (y instanceof Duration && isNumber(x)) return scaleDuration(y, x, false)
  throw typeError(`Cannot multiply \`${describe(x)}\` and \`${describe(y)}\``)
}
function divide(x: unknown, y: unknown): unknown {
  if (x === null || y === null) return null
  if (isInt(x) && isInt(y)) return idiv(x as Int, y as Int)
  if (isNumber(x) && isNumber(y)) return mkFloat(toDouble(x) / toDouble(y))
  if (x instanceof Duration && isNumber(y)) return scaleDuration(x, y, true)
  throw typeError(`Cannot divide \`${describe(x)}\` by \`${describe(y)}\``)
}
