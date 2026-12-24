import type { Neo4jError } from '../errors.ts'
import type {
  BinaryOp, Branch, Clause, Command, Direction, Expr, Hint, IndexKind, InTransactions, LabelExpr, MapProjectionItem, NodePattern, PathPattern, PathSelector,
  PatternElement, Projection, Query, RelPattern, RemoveItem, ReturnItem, SchemaEntity, Search, SetItem, SingleQuery, SortItem, Statement, YieldItem,
} from './ast.ts'
import { failAt, integerLiteral, tokenize, type Token } from './lexer.ts'
import type { ScalarName, TypeSpec } from './types.ts'

const CLAUSE_WORDS = [
  'CALL', 'CREATE', 'LOAD CSV', 'DELETE', 'DETACH', 'FILTER', 'FINISH', 'FOREACH', 'INSERT', 'LET', 'LIMIT', 'MATCH', 'MERGE', 'NODETACH', 'OFFSET',
  'OPTIONAL', 'ORDER BY', 'REMOVE', 'RETURN', 'SET', 'SHOW', 'SKIP', 'UNWIND', 'USE', 'WITH',
]
/** How deep expressions, patterns and subqueries may nest. Keeps hostile input from overflowing the stack. */
const MAX_DEPTH = 500

export function parse(src: string): Statement {
  return new Parser(src).statement()
}

/** The two ways to repeat a relationship, `-[*]->` and `-->+`, may not meet in one MATCH. */
function noMix(patterns: readonly PathPattern[]): void {
  let long: number | null = null, quantified = false
  const visit = (elements: readonly PatternElement[], repeated: boolean): void => {
    for (const e of elements) {
      if (e.k === 'group') {
        quantified = true
        visit(e.elements, true)
      } else if (e.k === 'rel') {
        if (e.quantifier) quantified = true
        if (e.length && repeated) throw failAt(e.pos, 'Variable length relationships cannot be part of a quantified path pattern.')
        if (e.length) long ??= e.pos
      }
    }
  }
  for (const p of patterns) visit(p.elements, false)
  if (long !== null && quantified) throw failAt(long, "Mixing variable-length relationships ('-[*]-') with quantified relationships ('()-->*()') or quantified path patterns ('(()-->())*') is not allowed.")
}

class Parser {
  readonly src: string
  readonly toks: Token[]
  p = 0
  depth = 0
  /** What was used in the query being read that `CALL { ... }` without parentheses does not take. */
  composed: 'NEXT' | 'WHEN ... THEN ...' | null = null
  /** Set where `|` ends the expression, as in list comprehensions. */
  barEnds = false

  constructor(src: string) {
    this.src = src
    this.toks = tokenize(src)
  }

  // ------------------------------------------------------------ token helpers
  get t(): Token {
    return this.toks[this.p]!
  }
  peek(n = 1): Token {
    return this.toks[Math.min(this.p + n, this.toks.length - 1)]!
  }
  isOp(text: string, n = 0): boolean {
    const t = this.peek(n)
    return t.kind === 'op' && t.text === text
  }
  isKw(word: string, n = 0): boolean {
    const t = this.peek(n)
    return t.kind === 'id' && t.upper === word
  }
  /** Checks for several keywords in a row. */
  isKws(...words: string[]): boolean {
    return words.every((w, i) => this.isKw(w, i))
  }
  op(text: string): boolean {
    if (!this.isOp(text)) return false
    this.p++
    return true
  }
  kw(...words: string[]): boolean {
    if (!this.isKws(...words)) return false
    this.p += words.length
    return true
  }
  expectOp(text: string): Token {
    if (!this.isOp(text)) throw this.unexpected([`'${text}'`])
    return this.toks[this.p++]!
  }
  expectKw(...words: string[]): void {
    for (const w of words) {
      if (!this.isKw(w)) throw this.unexpected([`'${w}'`])
      this.p++
    }
  }
  unexpected(expected: string[]): Neo4jError {
    const t = this.t
    const found = t.kind === 'eof' ? '' : this.src.slice(t.start, t.end)
    const list = expected.length < 2 ? expected.join('') : `${expected.slice(0, -1).join(', ')} or ${expected.at(-1)}`
    return failAt(t.start, `Invalid input '${found}'${list ? `: expected ${list}` : ''}`)
  }
  nested<T>(f: () => T): T {
    if (++this.depth > MAX_DEPTH) throw failAt(this.t.start, 'The query is nested too deeply')
    try {
      return f()
    } finally {
      this.depth--
    }
  }
  /** Tries a parse and steps back when it fails. */
  attempt<T>(f: () => T | null): T | null {
    const at = this.p, depth = this.depth, bar = this.barEnds
    try {
      const r = f()
      if (r !== null) return r
    } catch (e) {
      // Only syntax problems mean "not this alternative".
      if (!(e instanceof Error && 'compileTime' in e)) throw e
    }
    this.p = at
    this.depth = depth
    this.barEnds = bar
    return null
  }
  name(what = 'an identifier'): string {
    const t = this.t
    if (t.kind !== 'id' && t.kind !== 'quoted') throw this.unexpected([what])
    this.p++
    return t.text
  }
  variable(): string {
    return this.name('a variable name')
  }

  // ------------------------------------------------------------ statements
  statement(): Statement {
    let mode: Statement['mode'] = 'run'
    for (;;) {
      if (this.isKw('CYPHER')) {
        this.p++
        if (this.t.kind === 'number') this.p++
        while (this.t.kind === 'id' && this.isOp('=', 1)) this.p += 3
      } else if (this.kw('EXPLAIN')) mode = 'explain'
      else if (this.kw('PROFILE')) mode = 'profile'
      else break
    }
    if (this.t.kind === 'eof') throw failAt(0, 'Unexpected end of input: expected CYPHER, EXPLAIN, PROFILE or Query')
    const command = this.command()
    if (command) {
      this.end()
      return { mode, k: 'command', command }
    }
    const query = this.nextQuery()
    this.end()
    return { mode, k: 'query', query }
  }
  end(): void {
    this.op(';')
    if (this.t.kind !== 'eof') throw this.unexpected(CLAUSE_WORDS.map((w) => `'${w}'`).concat('<EOF>'))
  }

  /** Queries joined by NEXT, where each reads the columns of the one before. */
  nextQuery(): Query {
    let q = this.query()
    while (this.isKw('NEXT')) {
      const pos = this.t.start
      this.p++
      this.composed ??= 'NEXT'
      const next = this.query()
      q = { all: true, parts: [{ pos: q.parts[0]!.pos, clauses: [...this.steps(q, pos, false), ...this.steps(next, pos, true)] }] }
    }
    return q
  }
  /** The clauses of a query that is a part of another. A plain one works on all rows, others run once for each row. */
  steps(q: Query, pos: number, last: boolean): Clause[] {
    const only = q.parts.length === 1 && !q.parts[0]!.branches ? q.parts[0]!.clauses : null
    if (last) return only ?? [{ k: 'next', query: q, pos }]
    if (only === null) return [{ k: 'next', query: q, pos }]
    const end = only.at(-1)!
    if (end.k === 'return') return [...only.slice(0, -1), { k: 'with', proj: end.proj, where: null, pos: end.pos, next: true }]
    return end.k === 'next' ? only : [...only, { k: 'once', pos }]
  }

  query(): Query {
    return this.nested(() => {
      if (this.isKw('WHEN')) return { all: true, parts: [this.conditional()] }
      const parts = [this.singleQuery()]
      let all: boolean | null = null
      while (this.isKw('UNION')) {
        const pos = this.t.start
        this.p++
        const isAll = this.kw('ALL')
        if (!isAll) this.kw('DISTINCT')
        if (all !== null && all !== isAll) throw failAt(pos, 'Invalid combination of UNION and UNION ALL', 'InvalidClauseComposition')
        all = isAll
        parts.push({ ...this.singleQuery(), unionPos: pos })
      }
      return { parts, all: all ?? true }
    })
  }

  conditional(): SingleQuery {
    const { start } = this.t
    this.composed ??= 'WHEN ... THEN ...'
    const branches: Branch[] = []
    while (this.isKw('WHEN')) {
      const pos = this.t.start
      this.p++
      const when = this.expr()
      this.expectKw('THEN')
      branches.push({ when, query: this.singleQuery(), pos })
    }
    const pos = this.t.start
    if (this.kw('ELSE')) branches.push({ when: null, query: this.singleQuery(), pos })
    return { clauses: [], branches, pos: start }
  }

  singleQuery(): SingleQuery {
    const pos = this.t.start
    if (this.isOp('{')) {
      this.p++
      const q = this.nextQuery()
      this.expectOp('}')
      return q.parts.length === 1 ? q.parts[0]! : { pos, clauses: [{ k: 'next', query: q, pos }] }
    }
    const clauses: Clause[] = []
    for (;;) {
      const c = this.clause()
      if (!c) break
      clauses.push(c)
    }
    if (clauses.length === 0) throw this.unexpected(CLAUSE_WORDS.map((w) => `'${w}'`))
    return { clauses, pos }
  }

  clause(): Clause | null {
    const t = this.t
    if (t.kind !== 'id') return null
    const pos = t.start
    switch (t.upper) {
      case 'MATCH':
        this.p++
        return this.match(false, pos)
      case 'OPTIONAL':
        this.p++
        if (this.kw('CALL')) return this.call(true, pos)
        this.expectKw('MATCH')
        return this.match(true, pos)
      case 'UNWIND': {
        this.p++
        const expr = this.expr()
        this.expectKw('AS')
        const at = this.t.start
        return { k: 'unwind', expr, name: this.variable(), at, pos }
      }
      case 'FOR': {
        this.p++
        const at = this.t.start
        const name = this.variable()
        this.expectKw('IN')
        return { k: 'unwind', expr: this.expr(), name, at, pos }
      }
      case 'WITH': {
        this.p++
        const proj = this.projection()
        const where = this.kw('WHERE') ? this.expr() : null
        return { k: 'with', proj, where, pos }
      }
      case 'RETURN':
        this.p++
        return { k: 'return', proj: this.projection(), pos }
      case 'FINISH':
        this.p++
        return { k: 'finish', pos }
      case 'LET': {
        this.p++
        const items: ReturnItem[] = []
        do {
          const at = this.t.start
          const name = this.variable()
          this.expectOp('=')
          items.push({ expr: this.expr(), name, aliased: true, pos: at })
        } while (this.op(','))
        return { k: 'with', proj: { distinct: false, star: true, items, groupBy: null, orderBy: [], skip: null, limit: null }, where: null, pos, extend: true }
      }
      case 'FILTER':
        this.p++
        this.kw('WHERE')
        return { k: 'with', proj: { distinct: false, star: true, items: [], groupBy: null, orderBy: [], skip: null, limit: null }, where: this.expr(), pos }
      case 'ORDER': case 'SKIP': case 'OFFSET': case 'LIMIT': {
        const tail = this.orderSkipLimit()
        return { k: 'with', proj: { distinct: false, star: true, items: [], groupBy: null, ...tail }, where: null, pos }
      }
      case 'CREATE': case 'INSERT':
        this.p++
        return { k: 'create', patterns: this.patternList(), pos }
      case 'MERGE': {
        this.p++
        const pattern = this.pathPattern()
        const onCreate: SetItem[][] = [], onMatch: SetItem[][] = []
        while (this.isKw('ON')) {
          this.p++
          const target = this.kw('CREATE') ? onCreate : this.kw('MATCH') ? onMatch : null
          if (!target) throw this.unexpected(["'CREATE'", "'MATCH'"])
          this.expectKw('SET')
          target.push(this.setItems())
        }
        return { k: 'merge', pattern, onCreate, onMatch, pos }
      }
      case 'SET':
        this.p++
        return { k: 'set', items: this.setItems(), pos }
      case 'REMOVE':
        this.p++
        return { k: 'remove', items: this.removeItems(), pos }
      case 'DETACH': case 'NODETACH': case 'DELETE': {
        const detach = this.kw('DETACH')
        if (!detach) this.kw('NODETACH')
        this.expectKw('DELETE')
        const exprs = [this.expr()]
        while (this.op(',')) exprs.push(this.expr())
        return { k: 'delete', detach, exprs, pos }
      }
      case 'FOREACH': {
        this.p++
        this.expectOp('(')
        const name = this.variable()
        this.expectKw('IN')
        const saved = this.barEnds
        this.barEnds = true
        const list = this.expr()
        this.barEnds = saved
        this.expectOp('|')
        const clauses: Clause[] = []
        for (;;) {
          const at = this.t.start
          const c = this.nested(() => this.clause())
          if (!c) break
          if (!['create', 'merge', 'set', 'remove', 'delete', 'foreach'].includes(c.k)) {
            throw failAt(at, `Invalid use of ${this.src.slice(at, at + 12).split(/\s/)[0]} inside FOREACH`, 'InvalidClauseComposition')
          }
          clauses.push(c)
        }
        if (clauses.length === 0) throw this.unexpected(["'CREATE'", "'DELETE'", "'FOREACH'", "'MERGE'", "'REMOVE'", "'SET'"])
        this.expectOp(')')
        return { k: 'foreach', name, list, clauses, pos }
      }
      case 'CALL':
        this.p++
        return this.call(false, pos)
      case 'LOAD': {
        this.p++
        this.expectKw('CSV')
        let headers = false
        if (this.kw('WITH')) {
          this.expectKw('HEADERS')
          headers = true
        }
        this.expectKw('FROM')
        const url = this.expr()
        this.expectKw('AS')
        const at = this.t.start
        const name = this.variable()
        let separator = ','
        if (this.kw('FIELDTERMINATOR')) {
          if (this.t.kind !== 'string') throw this.unexpected(['a string value'])
          separator = this.t.text
          if (separator.length !== 1) throw failAt(this.t.start, 'CSV field terminator can only be one character wide')
          this.p++
        }
        return { k: 'loadCsv', headers, url, name, at, separator, pos }
      }
      case 'USE': {
        this.p++
        this.kw('GRAPH')
        let graph = this.name()
        while (this.op('.')) graph += `.${this.name()}`
        return { k: 'use', graph, pos }
      }
      case 'SHOW': case 'TERMINATE':
        return this.show(pos)
    }
    return null
  }

  match(optional: boolean, pos: number): Clause {
    let repeatable = false
    if (this.kw('REPEATABLE')) {
      if (!this.kw('ELEMENTS')) this.kw('ELEMENT', 'BINDINGS') || this.expectKw('ELEMENT')
      repeatable = true
    } else if (this.isKw('DIFFERENT') && (this.isKw('RELATIONSHIPS', 1) || this.isKw('RELATIONSHIP', 1) || this.isKw('EDGES', 1) || this.isKw('EDGE', 1))) {
      this.p += 2
      this.kw('BINDINGS')
    }
    const patterns = this.patternList()
    const end = this.t.start
    const hints: Hint[] = []
    while (this.isKw('USING')) {
      const at = this.t.start
      this.p++
      if (this.kw('SCAN')) {
        const name = this.variable()
        this.expectOp(':')
        hints.push({ k: 'scan', name, label: this.name(), props: [], pos: at })
      } else if (this.kw('JOIN')) {
        this.expectKw('ON')
        do hints.push({ k: 'join', name: this.variable(), label: null, props: [], pos: at })
        while (this.op(','))
      } else {
        for (const kind of ['RANGE', 'TEXT', 'POINT']) this.kw(kind)
        this.expectKw('INDEX')
        this.kw('SEEK')
        const name = this.variable()
        this.expectOp(':')
        const label = this.name()
        const props: string[] = []
        this.expectOp('(')
        do props.push(this.name())
        while (this.op(','))
        this.expectOp(')')
        hints.push({ k: 'index', name, label, props, pos: at })
      }
    }
    noMix(patterns)
    let where = this.kw('WHERE') ? this.expr() : null
    const search = this.isKw('SEARCH') ? this.search(patterns) : null
    if (search && this.isKw('WHERE')) {
      const at = this.t.start
      this.p++
      const more = this.expr()
      where = where ? { k: 'and', items: [where, more], pos: at } : more
    }
    return { k: 'match', optional, patterns, where, hints, repeatable, search, pos, end }
  }
  search(patterns: readonly PathPattern[]): Search {
    const pos = this.t.start
    this.p++
    const at = this.t.start
    const name = this.variable()
    this.expectKw('IN')
    this.expectOp('(')
    const kind = this.kw('VECTOR') ? 'VECTOR' : (this.expectKw('FULLTEXT'), 'FULLTEXT')
    this.expectKw('INDEX')
    if (this.t.kind === 'param') throw failAt(this.t.start, `Parameter cannot be used in a ${kind} INDEX clause.`)
    const index = this.name('an index name')
    this.expectKw('FOR')
    const query = this.expr()
    /** Refuses what only the other kind of index has. */
    const only = (what: string, on: Search['kind']): void => {
      if (kind !== on) throw failAt(this.t.start, `${what} cannot be used together with ${kind} INDEX.`)
    }
    let analyzer: Expr | null = null, where: Expr | null = null, skip: Expr | null = null
    if (this.isKws('WITH', 'ANALYZER')) {
      only('WITH ANALYZER', 'FULLTEXT')
      this.p += 2
      analyzer = this.expr()
    }
    if (this.isKw('WHERE')) {
      only('WHERE', 'VECTOR')
      this.p++
      where = this.expr()
    }
    if (this.isKw('SKIP') || this.isKw('OFFSET')) {
      only(this.t.upper, 'FULLTEXT')
      this.p++
      skip = this.expr()
    }
    this.expectKw('LIMIT')
    const limit = this.expr()
    this.expectOp(')')
    let score: string | null = null, scorePos = this.t.start
    if (this.kw('SCORE')) {
      this.expectKw('AS')
      scorePos = this.t.start
      score = this.variable()
    }
    const [p, second] = patterns
    const { elements } = p!
    const target = elements.find((e) => e.k === (elements.length === 1 ? 'node' : 'rel'))
    if (second || p!.selector || !target || target.k === 'group' || ![1, 3].includes(elements.length) || elements.some((e) => e.k === 'group' || (e.k === 'rel' && (e.length || e.quantifier)))) {
      throw failAt(second?.elements[0]?.pos ?? elements[0]!.pos, 'In order to have a search clause, a MATCH statement can only have a single node or relationship pattern and no selectors.')
    }
    const other = elements.find((e) => e !== target && e.k !== 'group' && e.name !== null)
    if (other || p!.name !== null) throw failAt(other?.pos ?? p!.pos, 'In order to have a search clause, a MATCH statement can only have one bound variable.')
    if (target.name !== name) throw failAt(at, `Variable \`${name}\` not defined`, 'UndefinedVariable')
    return { kind, name, index, query, analyzer, where, skip, limit, score, scorePos, pos }
  }

  call(optional: boolean, pos: number): Clause {
    if (this.isOp('{') || this.isOp('(')) {
      let imports: string[] | '*' | null = null
      if (this.op('(')) {
        if (this.op('*')) imports = '*'
        else {
          imports = []
          if (!this.isOp(')')) {
            do imports.push(this.variable())
            while (this.op(','))
          }
        }
        this.expectOp(')')
      }
      this.expectOp('{')
      const outside = this.composed, start = this.t.start
      this.composed = null
      const query = this.nested(() => this.nextQuery())
      if (this.composed && imports === null) throw failAt(start, `Not possible to enclose ${this.composed} in 'CALL { ... }'. Use 'CALL () { ... }' instead.`, 'InvalidClauseComposition')
      this.composed = outside
      this.expectOp('}')
      let transactions: InTransactions | null = null
      if (this.isKw('IN')) {
        this.p++
        if (!this.isKw('TRANSACTIONS') && !this.isKw('CONCURRENT')) this.primary()
        this.kw('CONCURRENT')
        this.expectKw('TRANSACTIONS')
        transactions = { size: null, onError: 'fail', report: null }
        for (;;) {
          if (this.kw('OF')) {
            transactions.size = this.primary()
            if (!this.kw('ROWS')) this.expectKw('ROW')
          } else if (this.kw('ON', 'ERROR')) {
            transactions.onError = this.kw('CONTINUE') ? 'continue' : this.kw('BREAK') ? 'break' : (this.expectKw('FAIL'), 'fail')
          } else if (this.kw('REPORT', 'STATUS')) {
            this.expectKw('AS')
            transactions.report = this.variable()
          } else break
        }
      }
      return { k: 'subquery', query, imports, optional, transactions, pos }
    }
    let proc = this.name('a procedure name')
    while (this.op('.')) proc += `.${this.name()}`
    let args: Expr[] | null = null
    if (this.op('(')) {
      args = []
      if (!this.isOp(')')) {
        do args.push(this.expr())
        while (this.op(','))
      }
      this.expectOp(')')
    }
    const { yields, where } = this.yields()
    return { k: 'call', proc, args, yields, where, optional, pos }
  }
  yields(): { yields: YieldItem[] | '*' | null; where: Expr | null } {
    let yields: YieldItem[] | '*' | null = null
    let where: Expr | null = null
    if (this.kw('YIELD')) {
      if (this.op('*')) yields = '*'
      else if (this.isOp('-')) {
        this.p++
        yields = []
      } else {
        yields = []
        do {
          const at = this.t.start
          const field = this.name()
          const renamed = this.kw('AS') ? this.t.start : null
          yields.push({ field, alias: renamed === null ? field : this.variable(), at: renamed ?? at, pos: at })
        } while (this.op(','))
      }
      if (this.kw('WHERE')) where = this.expr()
    }
    return { yields, where }
  }

  projection(): Projection {
    const distinct = this.kw('DISTINCT')
    if (!distinct && this.isKw('ALL') && !this.isOp('(', 1) && !this.isOp('.', 1) && !this.isOp(',', 1) && !this.isKw('AS', 1) && this.peek().kind !== 'eof') this.p++
    let star = false
    const items: ReturnItem[] = []
    if (this.op('*')) star = true
    if (!star || this.op(',')) {
      do {
        const start = this.t.start
        const expr = this.expr()
        const end = this.toks[this.p - 1]!.end
        const aliased = this.kw('AS')
        const named = aliased ? this.t.start : expr.pos
        const name = aliased ? this.variable() : expr.k === 'var' ? expr.name : this.src.slice(start, end)
        items.push({ expr, name, aliased, pos: start, named })
      } while (this.op(','))
    }
    let groupBy: Expr[] | null = null
    if (this.isKw('GROUP') && this.isKw('BY', 1)) {
      this.p += 2
      groupBy = []
      if (this.isOp('(') && this.isOp(')', 1)) this.p += 2
      else {
        do groupBy.push(this.expr())
        while (this.op(','))
      }
    }
    return { distinct, star, items, groupBy, ...this.orderSkipLimit() }
  }
  orderSkipLimit(): { orderBy: SortItem[]; skip: Expr | null; limit: Expr | null } {
    const orderBy: SortItem[] = []
    if (this.kw('ORDER')) {
      this.expectKw('BY')
      do {
        const expr = this.expr()
        const desc = this.kw('DESC') || this.kw('DESCENDING')
        if (!desc) this.kw('ASC') || this.kw('ASCENDING')
        orderBy.push({ expr, desc })
      } while (this.op(','))
    }
    const skip = this.kw('SKIP') || this.kw('OFFSET') ? this.expr() : null
    const limit = this.kw('LIMIT') ? this.expr() : null
    return { orderBy, skip, limit }
  }

  setItems(): SetItem[] {
    const items: SetItem[] = []
    do {
      const pos = this.t.start
      const start = this.p
      if ((this.t.kind === 'id' || this.t.kind === 'quoted') && (this.isOp('=', 1) || this.isOp('+=', 1) || this.isOp(':', 1) || this.isKw('IS', 1))) {
        const name = this.variable()
        if (this.isOp(':') || this.isKw('IS')) {
          items.push({ k: 'labels', name, labels: this.setLabels(), pos })
          continue
        }
        const merge = this.op('+=')
        if (!merge) this.expectOp('=')
        items.push({ k: 'all', name, value: this.expr(), merge, pos })
        continue
      }
      this.p = start
      const target = this.postfix()
      if (target.k === 'prop') {
        this.expectOp('=')
        items.push({ k: 'prop', target: target.expr, key: target.key, value: this.expr(), pos })
      } else if (target.k === 'index') {
        this.expectOp('=')
        items.push({ k: 'dynProp', target: target.expr, key: target.index, value: this.expr(), pos })
      } else throw this.unexpected(["'.'", "'='", "'+='", "':'"])
    } while (this.op(','))
    return items
  }
  removeItems(): RemoveItem[] {
    const items: RemoveItem[] = []
    do {
      const pos = this.t.start
      if ((this.t.kind === 'id' || this.t.kind === 'quoted') && (this.isOp(':', 1) || this.isKw('IS', 1))) {
        const name = this.variable()
        items.push({ k: 'labels', name, labels: this.setLabels(), pos })
        continue
      }
      const target = this.postfix()
      if (target.k === 'prop') items.push({ k: 'prop', target: target.expr, key: target.key, pos })
      else if (target.k === 'index') items.push({ k: 'dynProp', target: target.expr, key: target.index, pos })
      else throw this.unexpected(["'.'", "':'"])
    } while (this.op(','))
    return items
  }
  setLabels(): LabelExpr {
    this.kw('IS') || this.expectOp(':')
    let e = this.labelName()
    while (this.isOp(':') || this.isOp('&')) {
      const pos = this.t.start
      this.p++
      e = { k: 'and', l: e, r: this.labelName(), pos }
    }
    return e
  }

  // ------------------------------------------------------------ labels
  labelName(): LabelExpr {
    const pos = this.t.start
    if (this.isOp('$') && this.isOp('(', 1)) {
      this.p += 2
      const expr = this.expr()
      this.expectOp(')')
      return { k: 'dynamic', expr, any: false, pos }
    }
    if (this.op('$')) {
      const any = this.kw('ANY')
      if (!any) this.expectKw('ALL')
      this.expectOp('(')
      const expr = this.expr()
      this.expectOp(')')
      return { k: 'dynamic', expr, any, pos }
    }
    // `$any(...)` reads as a parameter token followed by a parenthesis.
    if (this.t.kind === 'param' && /^(any|all)$/i.test(this.t.text) && this.isOp('(', 1)) {
      const any = this.t.text.toLowerCase() === 'any'
      this.p += 2
      const expr = this.expr()
      this.expectOp(')')
      return { k: 'dynamic', expr, any, pos }
    }
    return { k: 'name', name: this.name(), pos }
  }
  /** Label expression after the first colon. `colonAnd` allows the older `:A:B`. */
  labelExpr(rel: boolean, inExpr = false): LabelExpr {
    let l = this.labelAnd(rel)
    while (this.isOp('|')) {
      if (inExpr && this.barEnds) break
      const pos = this.t.start
      this.p++
      this.op(':')
      l = { k: 'or', l, r: this.labelAnd(rel), pos }
    }
    return l
  }
  labelAnd(rel: boolean): LabelExpr {
    let l = this.labelNot(rel)
    while (this.isOp('&') || (!rel && this.isOp(':'))) {
      const pos = this.t.start
      this.p++
      l = { k: 'and', l, r: this.labelNot(rel), pos }
    }
    return l
  }
  labelNot(rel: boolean): LabelExpr {
    const pos = this.t.start
    if (this.op('!')) return { k: 'not', e: this.nested(() => this.labelNot(rel)), pos }
    if (this.op('(')) {
      const saved = this.barEnds
      this.barEnds = false
      const e = this.nested(() => this.labelExpr(rel))
      this.barEnds = saved
      this.expectOp(')')
      return e
    }
    if (this.op('%')) return { k: 'any', pos }
    return this.labelName()
  }

  // ------------------------------------------------------------ patterns
  patternList(): PathPattern[] {
    const out = [this.pathPattern()]
    while (this.op(',')) out.push(this.pathPattern())
    return out
  }

  pathPattern(): PathPattern {
    const pos = this.t.start
    let name: string | null = null
    if ((this.t.kind === 'id' || this.t.kind === 'quoted') && this.isOp('=', 1)) {
      name = this.variable()
      this.p++
    }
    const selector = this.selector()
    const word = this.t.upper
    if ((word === 'SHORTESTPATH' || word === 'ALLSHORTESTPATHS') && this.isOp('(', 1)) {
      const inner = this.shortestPath()
      return { ...inner, name, pos }
    }
    // Parentheses around a whole path: ((a)-->(b) WHERE ...)
    if (this.isOp('(') && (this.isOp('(', 1) || ((this.peek().kind === 'id' || this.peek().kind === 'quoted') && this.isOp('=', 2) && this.isOp('(', 3)))) {
      const whole = this.attempt(() => {
        this.expectOp('(')
        if (this.isOp('=', 1)) this.p += 2
        const elements = this.elements()
        const where = this.kw('WHERE') ? this.expr() : null
        this.expectOp(')')
        if (this.isOp('{') || this.isOp('+') || this.isOp('*') || this.isOp('-') || this.isOp('<') || this.isOp('(')) return null
        return { elements, where }
      })
      if (whole) return { name, selector, shortest: null, ...whole, pos }
    }
    return { name, selector, shortest: null, elements: this.elements(), where: null, pos }
  }

  selector(): PathSelector | null {
    const count = (): Expr | number => (this.t.kind === 'number' || this.t.kind === 'param' ? this.primary() : 1)
    const pathWord = (): void => {
      this.kw('PATHS') || this.kw('PATH')
    }
    if (this.isKw('ALL') && this.isKw('SHORTEST', 1)) {
      this.p += 2
      pathWord()
      return { k: 'allShortest', count: 1 }
    }
    if (this.isKw('ANY') && !this.isOp('=', 1)) {
      this.p++
      const short = this.kw('SHORTEST')
      const k = count()
      pathWord()
      return { k: short ? 'shortest' : 'any', count: k }
    }
    if (this.isKw('SHORTEST') && !this.isOp('=', 1)) {
      this.p++
      const k = count()
      pathWord()
      if (this.kw('GROUPS') || this.kw('GROUP')) return { k: 'shortestGroups', count: k }
      return { k: 'shortest', count: k }
    }
    if (this.isKw('ALL') && (this.isOp('(', 1) || this.isKw('PATHS', 1) || this.isKw('PATH', 1))) {
      this.p++
      pathWord()
    }
    return null
  }

  shortestPath(): PathPattern {
    const pos = this.t.start
    const shortest = this.t.upper === 'SHORTESTPATH' ? 'single' : 'all'
    this.p++
    this.expectOp('(')
    const elements = this.elements()
    this.expectOp(')')
    if (elements.length !== 3 || elements[0]!.k !== 'node' || elements[1]!.k !== 'rel' || elements[2]!.k !== 'node') {
      throw failAt(pos, `${shortest === 'single' ? 'shortestPath' : 'allShortestPaths'}(...) requires a pattern containing a single relationship`)
    }
    return { name: null, selector: null, shortest, elements, where: null, pos }
  }

  elements(): PatternElement[] {
    const out: PatternElement[] = []
    for (;;) {
      if (this.isOp('(')) out.push(this.isOp('(', 1) || this.isGroupStart() ? this.group() : this.nodePattern())
      else if (out.length > 0 && (this.isOp('-') || this.isOp('<'))) out.push(this.relPattern())
      else break
    }
    if (out.length === 0) throw this.unexpected(["'('"])
    const last = out.at(-1)!
    if (last.k === 'rel') throw this.unexpected(["'('"])
    out.forEach((e, i) => {
      if (e.k === 'node' && out[i + 1]?.k === 'node') throw failAt(e.pos, 'Juxtaposition is only supported for quantified path patterns.')
    })
    return out
  }
  /** `(x = (a)-->(b)){2}`: a group whose path has a name. */
  isGroupStart(): boolean {
    return (this.peek().kind === 'id' || this.peek().kind === 'quoted') && this.isOp('=', 2) && this.isOp('(', 3)
  }
  group(): PatternElement {
    const pos = this.t.start
    this.expectOp('(')
    if (this.isOp('=', 1)) throw failAt(pos, 'Assigning a path in a quantified path pattern is not yet supported.')
    const elements = this.nested(() => this.elements())
    const where = this.kw('WHERE') ? this.expr() : null
    this.expectOp(')')
    const q = this.quantifier()
    if (!q) {
      if (elements.length === 1 && elements[0]!.k === 'node' && !where) throw failAt(pos, 'Parenthesized path patterns must contain a relationship')
      return { k: 'group', elements, where, min: 1, max: 1, pos }
    }
    if (elements.length < 3) throw failAt(pos, 'A quantified path pattern needs to have at least one relationship.')
    return { k: 'group', elements, where, ...q, pos }
  }
  quantifier(): { min: number; max: number } | null {
    if (this.op('+')) return { min: 1, max: Infinity }
    if (this.op('*')) return { min: 0, max: Infinity }
    if (!this.isOp('{')) return null
    const pos = this.t.start
    this.p++
    const from = this.uint()
    let min = from ?? 0, max: number
    if (this.op(',')) max = this.uint() ?? Infinity
    else {
      if (from === null) throw this.unexpected(['an integer value'])
      max = min
    }
    this.expectOp('}')
    if (max < min) throw failAt(pos, `A quantifier for a path pattern must not have a lower bound which exceeds its upper bound. In this case, the lower bound is ${min} and the upper bound is ${max}.`)
    if (max === 0) throw failAt(pos, 'A quantifier for a path pattern must not be limited by 0.')
    return { min, max }
  }
  uint(): number | null {
    if (this.t.kind !== 'number' || typeof this.t.value !== 'bigint') return null
    const v = Number(this.t.value)
    this.p++
    return v
  }

  nodePattern(): NodePattern {
    const pos = this.t.start
    this.expectOp('(')
    const at = this.t.start
    const { name, labels, props, where } = this.filler(false)
    this.expectOp(')')
    return { k: 'node', name, labels, props, where, pos, at: name === null ? pos : at }
  }
  /** Variable, labels, properties and WHERE inside a node or relationship pattern. */
  filler(rel: boolean): { name: string | null; labels: LabelExpr | null; props: Expr | null; where: Expr | null; length: RelPattern['length'] } {
    let name: string | null = null
    let labels: LabelExpr | null = null
    let props: Expr | null = null
    let length: RelPattern['length'] = null
    const t = this.t
    if (t.kind === 'quoted' || (t.kind === 'id' && !(t.upper === 'IS' && this.peek().kind === 'id') && !(t.upper === 'WHERE' && !this.isOp(')', 1) && !this.isOp(']', 1) && !this.isOp(':', 1) && !this.isOp('{', 1)))) {
      name = this.variable()
    }
    if (this.op(':') || this.kw('IS')) {
      const saved = this.barEnds
      this.barEnds = false
      labels = this.labelExpr(rel)
      this.barEnds = saved
    }
    if (rel && this.op('*')) {
      const from = this.uint()
      if (this.op('..')) length = { min: from ?? 1, max: this.uint() ?? Infinity }
      else length = from === null ? { min: 1, max: Infinity } : { min: from, max: from }
      if (this.t.kind === 'number' || this.isOp('-')) throw failAt(this.t.start, `Invalid input '${this.t.text}': expected a parameter, '{' or ']'`, 'InvalidRelationshipPattern')
    }
    if (rel && this.isOp('..')) throw failAt(this.t.start, "Invalid input '..': expected a parameter, '&', '*', ':', 'WHERE', ']', '{' or '|'", 'InvalidRelationshipPattern')
    if (this.isOp('{')) props = this.mapLiteral()
    else if (this.t.kind === 'param') {
      props = { k: 'param', name: this.t.text, pos: this.t.start }
      this.p++
    }
    let where: Expr | null = null
    if (this.kw('WHERE')) {
      const saved = this.barEnds
      this.barEnds = false
      where = this.expr()
      this.barEnds = saved
    }
    return { name, labels, props, where, length }
  }
  relPattern(): RelPattern {
    const pos = this.t.start
    const left = this.op('<')
    this.expectOp('-')
    let body: ReturnType<Parser['filler']> = { name: null, labels: null, props: null, where: null, length: null }
    let at = pos
    if (this.op('[')) {
      if (this.t.kind === 'id' || this.t.kind === 'quoted') at = this.t.start
      body = this.filler(true)
      this.expectOp(']')
      this.expectOp('-')
    } else this.expectOp('-')
    const right = this.op('>')
    const dir: Direction = left === right ? 'both' : left ? 'in' : 'out'
    const quantifier = body.length ? null : this.quantifier()
    return { k: 'rel', name: body.name, types: body.labels, props: body.props, where: body.where, dir, length: body.length, quantifier, pos, at: body.name === null ? pos : at }
  }

  // ------------------------------------------------------------ expressions
  expr(): Expr {
    return this.nested(() => this.or())
  }
  /** Parses an expression in which `|` is an operator boundary only outside. */
  inner<T>(barEnds: boolean, f: () => T): T {
    const saved = this.barEnds
    this.barEnds = barEnds
    const r = f()
    this.barEnds = saved
    return r
  }
  or(): Expr {
    const pos = this.t.start
    const first = this.xor()
    if (!this.isKw('OR')) return first
    const items = [first]
    while (this.kw('OR')) items.push(this.xor())
    return { k: 'or', items, pos }
  }
  xor(): Expr {
    let l = this.and()
    while (this.isKw('XOR')) {
      const pos = this.t.start
      this.p++
      l = { k: 'bin', op: 'xor', l, r: this.and(), pos }
    }
    return l
  }
  and(): Expr {
    const pos = this.t.start
    const first = this.not()
    if (!this.isKw('AND')) return first
    const items = [first]
    while (this.kw('AND')) items.push(this.not())
    return { k: 'and', items, pos }
  }
  not(): Expr {
    const pos = this.t.start
    if (this.isKw('NOT')) {
      this.p++
      return { k: 'not', expr: this.nested(() => this.not()), pos }
    }
    return this.comparison()
  }
  comparison(): Expr {
    const pos = this.t.start
    const operands = [this.predicate()]
    const ops: BinaryOp[] = []
    while (this.t.kind === 'op' && ['=', '<>', '<', '<=', '>', '>=', '!='].includes(this.t.text)) {
      if (this.t.text === '!=') throw failAt(this.t.start, "Unknown operation '!=' (you probably meant to use '<>', which is the operator for inequality testing)")
      ops.push(this.t.text as BinaryOp)
      this.p++
      operands.push(this.predicate())
    }
    if (ops.length === 0) return operands[0]!
    const parts = ops.map((op, i): Expr => ({ k: 'bin', op, l: operands[i]!, r: operands[i + 1]!, pos }))
    return parts.length === 1 ? parts[0]! : { k: 'and', items: parts, pos }
  }
  /** String, list, null, type and label predicates. */
  predicate(): Expr {
    let l = this.additive()
    for (;;) {
      const pos = this.t.start
      if (this.op('=~')) l = { k: 'bin', op: '=~', l, r: this.additive(), pos }
      else if (this.kw('IN')) l = { k: 'bin', op: 'in', l, r: this.additive(), pos }
      else if (this.kw('STARTS', 'WITH')) l = { k: 'bin', op: 'startsWith', l, r: this.additive(), pos }
      else if (this.kw('ENDS', 'WITH')) l = { k: 'bin', op: 'endsWith', l, r: this.additive(), pos }
      else if (this.kw('CONTAINS')) l = { k: 'bin', op: 'contains', l, r: this.additive(), pos }
      else if (this.op('::')) l = { k: 'isTyped', expr: l, type: this.typeSpec(), not: false, pos }
      else if (this.isKw('IS')) {
        this.p++
        const not = this.kw('NOT')
        if (this.kw('NULL')) l = { k: 'isNull', expr: l, not, pos }
        else if (this.op('::') || this.kw('TYPED')) l = { k: 'isTyped', expr: l, type: this.typeSpec(), not, pos }
        else {
          const form = ['NFC', 'NFD', 'NFKC', 'NFKD'].find((f) => this.kw(f)) ?? 'NFC'
          this.kw('NORMALIZED') || this.expectKw('NULL')
          l = { k: 'isNorm', expr: l, form, not, pos }
        }
      } else break
    }
    return l
  }
  additive(): Expr {
    let l = this.multiplicative()
    for (;;) {
      const pos = this.t.start
      if (this.op('+')) l = { k: 'bin', op: '+', l, r: this.multiplicative(), pos }
      else if (this.op('-')) l = { k: 'bin', op: '-', l, r: this.multiplicative(), pos }
      else if (this.op('||')) l = { k: 'bin', op: '||', l, r: this.multiplicative(), pos }
      else return l
    }
  }
  multiplicative(): Expr {
    let l = this.power()
    while (this.isOp('*') || this.isOp('/') || this.isOp('%')) {
      const { start: pos, text } = this.t
      this.p++
      l = { k: 'bin', op: text as BinaryOp, l, r: this.power(), pos }
    }
    return l
  }
  power(): Expr {
    let l = this.unary()
    while (this.isOp('^')) {
      const pos = this.t.start
      this.p++
      l = { k: 'bin', op: '^', l, r: this.unary(), pos }
    }
    return l
  }
  unary(): Expr {
    const pos = this.t.start
    if (this.op('-')) {
      // -9223372036854775808 only fits together with its sign.
      const t = this.t
      if (t.kind === 'number' && typeof t.value === 'bigint' && !this.isOp('.', 1) && !this.isOp('[', 1)) {
        this.p++
        return { k: 'lit', value: integerLiteral(-t.value, pos, `-${this.src.slice(t.start, t.end)}`), pos }
      }
      return { k: 'neg', expr: this.nested(() => this.unary()), pos }
    }
    if (this.op('+')) return { k: 'plus', expr: this.nested(() => this.unary()), pos }
    return this.postfix()
  }
  postfix(): Expr {
    let e = this.primary()
    for (;;) {
      const pos = this.t.start
      if (this.op('.')) e = { k: 'prop', expr: e, key: this.name('a property name'), pos }
      else if (this.op('[')) {
        e = this.inner(false, () => {
          if (this.op('..')) {
            const to = this.isOp(']') ? null : this.expr()
            return { k: 'slice', expr: e, from: null, to, pos }
          }
          const index = this.expr()
          if (this.op('..')) return { k: 'slice', expr: e, from: index, to: this.isOp(']') ? null : this.expr(), pos }
          return { k: 'index', expr: e, index, pos }
        })
        this.expectOp(']')
      } else if (this.isOp(':')) {
        this.p++
        e = { k: 'labels', expr: e, label: this.labelExpr(false, true), pos }
      } else return e
    }
  }

  primary(): Expr {
    const t = this.t
    const pos = t.start
    switch (t.kind) {
      case 'number':
        this.p++
        return { k: 'lit', value: typeof t.value === 'bigint' ? integerLiteral(t.value, pos, this.src.slice(t.start, t.end)) : t.value, pos }
      case 'string':
        this.p++
        return { k: 'lit', value: t.text, pos }
      case 'param':
        this.p++
        return { k: 'param', name: t.text, pos }
      case 'quoted':
        if (this.isFunctionCall()) return this.functionCall()
        this.p++
        return { k: 'var', name: t.text, pos }
      case 'op':
        if (t.text === '(') {
          const pattern = this.attempt(() => this.patternExpr())
          if (pattern) return pattern
          this.p++
          const e = this.inner(false, () => this.expr())
          this.expectOp(')')
          return e
        }
        if (t.text === '[') return this.inner(false, () => this.listExpr())
        if (t.text === '{') return this.inner(false, () => this.mapLiteral())
        throw this.unexpected(['an expression'])
      case 'eof':
        throw this.unexpected(['an expression'])
      case 'id':
        return this.word()
    }
  }

  word(): Expr {
    const t = this.t
    const pos = t.start
    const paren = this.isOp('(', 1), brace = this.isOp('{', 1)
    switch (t.upper) {
      case 'TRUE': if (!paren) { this.p++; return { k: 'lit', value: true, pos } } break
      case 'FALSE': if (!paren) { this.p++; return { k: 'lit', value: false, pos } } break
      case 'NULL': if (!paren) { this.p++; return { k: 'lit', value: null, pos } } break
      case 'NAN': if (!paren) { this.p++; return { k: 'lit', value: NaN, pos } } break
      case 'INF': case 'INFINITY': if (!paren) { this.p++; return { k: 'lit', value: Infinity, pos } } break
      case 'CASE':
        if (!this.isOp('.', 1) && !this.isOp(',', 1) && !this.isOp(')', 1)) return this.caseExpr()
        break
      case 'COUNT':
        if (paren && this.isOp('*', 2)) {
          this.p += 3
          this.expectOp(')')
          return { k: 'countStar', pos }
        }
        if (brace) return this.subqueryExpr('count')
        break
      case 'EXISTS':
        if (brace) return this.subqueryExpr('exists')
        break
      case 'COLLECT':
        if (brace) return this.subqueryExpr('collect')
        break
      case 'ALL': case 'ANY': case 'NONE': case 'SINGLE':
        if (paren && this.isKw('IN', 3)) {
          this.p += 2
          const name = this.variable()
          this.expectKw('IN')
          const list = this.inner(false, () => this.expr())
          const where = this.kw('WHERE') ? this.inner(false, () => this.expr()) : null
          this.expectOp(')')
          return { k: 'quant', type: t.upper.toLowerCase() as 'all', name, list, where, pos }
        }
        break
      case 'REDUCE': case 'ALLREDUCE':
        if (paren && this.isOp('=', 3)) {
          this.p += 2
          return this.inner(true, () => {
            const acc = this.variable()
            this.expectOp('=')
            const init = this.expr()
            this.expectOp(',')
            const name = this.variable()
            this.expectKw('IN')
            const list = this.expr()
            this.expectOp('|')
            const expr = this.inner(false, () => this.expr())
            const until = t.upper === 'ALLREDUCE' ? (this.expectOp(','), this.inner(false, () => this.expr())) : undefined
            this.expectOp(')')
            return { k: 'reduce', acc, init, name, list, expr, pos, ...(until ? { until } : {}) }
          })
        }
        break
      case 'SHORTESTPATH': case 'ALLSHORTESTPATHS':
        if (paren) return { k: 'shortest', pattern: this.shortestPath(), pos }
        break
      case 'TRIM':
        if (paren) {
          const special = this.attempt(() => this.trimCall(pos))
          if (special) return special
        }
        break
      case 'NORMALIZE':
        if (paren) {
          const special = this.attempt((): Expr | null => {
            this.p += 2
            const arg = this.inner(false, () => this.expr())
            if (!this.op(',') || !/^NFK?[CD]$/.test(this.t.upper)) return null
            const form: Expr = { k: 'lit', value: this.t.upper, pos: this.t.start }
            this.p++
            this.expectOp(')')
            return { k: 'fn', name: 'normalize', args: [arg, form], distinct: false, pos }
          })
          if (special) return special
        }
        break
      case 'VECTOR': case 'VECTOR_DISTANCE': case 'VECTOR_NORM':
        if (paren) {
          const special = this.attempt(() => this.vectorCall(pos))
          if (special) return special
        }
        break
    }
    if (this.isFunctionCall()) return this.functionCall()
    if (brace) {
      const proj = this.attempt(() => this.mapProjection())
      if (proj) return proj
    }
    this.p++
    return { k: 'var', name: t.text, pos }
  }

  isFunctionCall(): boolean {
    let i = 0
    for (;;) {
      const t = this.peek(i)
      if (t.kind !== 'id' && t.kind !== 'quoted') return false
      if (this.isOp('(', i + 1)) return true
      if (!this.isOp('.', i + 1)) return false
      i += 2
    }
  }
  functionCall(): Expr {
    const pos = this.t.start
    let name = this.name()
    while (this.op('.')) name += `.${this.name()}`
    this.expectOp('(')
    return this.inner(false, () => {
      const distinct = this.kw('DISTINCT') || (this.isKw('ALL') && !this.isOp('(', 1) && !this.isOp(')', 1) && !this.isOp(',', 1) ? (this.p++, false) : false)
      const args: Expr[] = []
      if (!this.isOp(')')) {
        do {
          args.push(this.expr())
        } while (this.op(','))
      }
      this.expectOp(')')
      return { k: 'fn', name, args, distinct, pos }
    })
  }
  /** `trim(BOTH 'x' FROM s)` */
  trimCall(pos: number): Expr | null {
    this.p += 2
    const side = this.kw('BOTH') ? 'btrim' : this.kw('LEADING') ? 'ltrim' : this.kw('TRAILING') ? 'rtrim' : null
    const chars = this.isKw('FROM') ? null : this.inner(false, () => this.expr())
    if (!this.kw('FROM')) return null
    const source = this.inner(false, () => this.expr())
    this.expectOp(')')
    return { k: 'fn', name: side ?? 'btrim', args: chars ? [source, chars] : [source], distinct: false, pos }
  }
  /** `vector(list, 3, FLOAT32)`, `vector_distance(a, b, COSINE)` and `vector_norm(a, EUCLIDEAN)`, whose last argument is a keyword. */
  vectorCall(pos: number): Expr | null {
    const name = this.t.text
    this.p += 2
    const args: Expr[] = []
    for (;;) {
      const t = this.t
      if (t.kind === 'id' && args.length > 0) {
        const words = [t.upper]
        this.p++
        while (this.t.kind === 'id') {
          words.push(this.t.upper)
          this.p++
        }
        if (!this.isOp(')')) return null
        args.push({ k: 'lit', value: words.join(' '), pos: t.start })
      } else args.push(this.inner(false, () => this.expr()))
      if (this.op(')')) return { k: 'fn', name, args, distinct: false, pos }
      this.expectOp(',')
    }
  }

  caseExpr(): Expr {
    const pos = this.t.start
    this.p++
    const subject = this.isKw('WHEN') ? null : this.expr()
    const whens: { conds: Expr[]; then: Expr }[] = []
    while (this.kw('WHEN')) {
      const conds: Expr[] = []
      do conds.push(subject ? this.whenOperand(subject) : this.expr())
      while (this.op(','))
      this.expectKw('THEN')
      whens.push({ conds, then: this.expr() })
    }
    if (whens.length === 0) throw this.unexpected(["'WHEN'"])
    const otherwise = this.kw('ELSE') ? this.expr() : null
    this.expectKw('END')
    return { k: 'case', subject, whens, else: otherwise, pos }
  }
  /** After WHEN in `CASE x`: a value, or a comparison without its left side, such as `> 5` or `IS NULL`. */
  whenOperand(subject: Expr): Expr {
    const pos = this.t.start
    const cmp = this.t.kind === 'op' && ['=', '<>', '<', '<=', '>', '>='].includes(this.t.text) ? (this.t.text as BinaryOp) : null
    if (cmp) {
      this.p++
      return { k: 'bin', op: cmp, l: subject, r: this.predicate(), pos }
    }
    const starts = this.isOp('=~') || this.isOp('::') || this.isKws('STARTS', 'WITH') || this.isKws('ENDS', 'WITH') || this.isKws('IS', 'NULL') || this.isKws('IS', 'NOT') || this.isKws('IS', 'TYPED') || (this.isKw('IS') && this.isOp('::', 1)) || ((this.isKw('IN') || this.isKw('CONTAINS')) && !this.isKw('THEN', 1) && !this.isOp('.', 1) && !this.isOp(',', 1))
    if (starts) {
      // Feed the subject to the predicate parser as its left side.
      const saved = this.additive
      this.additive = () => {
        this.additive = saved
        return subject
      }
      try {
        return this.predicate()
      } finally {
        this.additive = saved
      }
    }
    return { k: 'bin', op: '=', l: subject, r: this.expr(), pos }
  }

  subqueryExpr(type: 'exists' | 'count' | 'collect'): Expr {
    const pos = this.t.start
    this.p++
    this.expectOp('{')
    const outside = this.composed
    const query = this.inner(false, () => this.nested((): Query => {
      const at = this.t.start
      const t = this.t
      const patternStart = this.isOp('(') || ((t.kind === 'id' || t.kind === 'quoted') && this.isOp('=', 1)) || ((t.upper === 'SHORTESTPATH' || t.upper === 'ALLSHORTESTPATHS') && this.isOp('(', 1)) || ['ANY', 'SHORTEST', 'ALL'].includes(t.upper)
      if (type !== 'collect' && patternStart) {
        const patterns = this.patternList()
        const end = this.t.start
        const where = this.kw('WHERE') ? this.expr() : null
        noMix(patterns)
        return { all: true, parts: [{ pos: at, clauses: [{ k: 'match', optional: false, patterns, where, hints: [], repeatable: false, search: null, pos: at, end }] }] }
      }
      return this.nextQuery()
    }))
    this.composed = outside
    this.expectOp('}')
    return { k: 'subquery', type, query, pos }
  }

  patternExpr(): Expr | null {
    const pos = this.t.start
    const elements = this.elements()
    if (elements.length < 2) return null
    return { k: 'pattern', pattern: { name: null, selector: null, shortest: null, elements, where: null, pos }, pos }
  }

  listExpr(): Expr {
    const pos = this.t.start
    this.expectOp('[')
    if ((this.t.kind === 'id' || this.t.kind === 'quoted') && this.isKw('IN', 1)) {
      const comp = this.attempt((): Expr | null => {
        const name = this.variable()
        this.p++
        return this.inner(true, () => {
          const list = this.expr()
          const where = this.kw('WHERE') ? this.expr() : null
          const map = this.op('|') ? this.inner(false, () => this.expr()) : null
          if (!this.op(']')) return null
          return { k: 'listComp', name, list, where, map, pos }
        })
      })
      if (comp) return comp
    }
    const named = (this.t.kind === 'id' || this.t.kind === 'quoted') && this.isOp('=', 1) && this.isOp('(', 2)
    if (named || this.isOp('(')) {
      const comp = this.attempt((): Expr | null => {
        const at = this.t.start
        const name = named ? this.variable() : null
        if (named) this.p++
        return this.inner(true, () => {
          const elements = this.elements()
          if (elements.length < 2) return null
          const where = this.kw('WHERE') ? this.expr() : null
          if (!this.op('|')) return null
          const map = this.inner(false, () => this.expr())
          this.expectOp(']')
          return { k: 'patComp', pattern: { name, selector: null, shortest: null, elements, where: null, pos: at }, where, map, pos }
        })
      })
      if (comp) return comp
    }
    const items: Expr[] = []
    if (!this.isOp(']')) {
      do items.push(this.expr())
      while (this.op(','))
    }
    this.expectOp(']')
    return { k: 'list', items, pos }
  }

  mapLiteral(): Expr {
    const pos = this.t.start
    this.expectOp('{')
    const entries: [string, Expr][] = []
    if (!this.isOp('}')) {
      do {
        const key = this.name('an expression')
        this.expectOp(':')
        entries.push([key, this.expr()])
      } while (this.op(','))
    }
    this.expectOp('}')
    return { k: 'map', entries, pos }
  }
  mapProjection(): Expr {
    const pos = this.t.start
    const name = this.variable()
    this.expectOp('{')
    const items: MapProjectionItem[] = []
    if (!this.isOp('}')) {
      do {
        if (this.op('.')) {
          if (this.op('*')) items.push({ k: 'all' })
          else {
            const { start } = this.t
            items.push({ k: 'prop', key: this.name(), pos: start })
          }
        } else {
          const at = this.t.start
          const key = this.name()
          if (this.op(':')) items.push({ k: 'entry', key, expr: this.inner(false, () => this.expr()) })
          else items.push({ k: 'var', name: key, pos: at })
        }
      } while (this.op(','))
    }
    this.expectOp('}')
    return { k: 'mapProj', name, items, pos }
  }

  // ------------------------------------------------------------ types
  typeSpec(): TypeSpec {
    const types = [this.singleType()]
    while (this.isOp('|') && !this.barEnds) {
      this.p++
      types.push(this.singleType())
    }
    return types.length === 1 ? types[0]! : { k: 'union', types }
  }
  singleType(): TypeSpec {
    let t = this.baseType()
    for (;;) {
      const notNull = this.kw('NOT', 'NULL') || this.op('!')
      if (notNull) t = { ...t, notNull: true } as TypeSpec
      if (this.kw('LIST') || this.kw('ARRAY')) t = { k: 'list', of: t, notNull: false }
      else return t
    }
  }
  baseType(): TypeSpec {
    const s = (name: ScalarName): TypeSpec => ({ k: 'scalar', name, notNull: false })
    const zoneless = (zoned: ScalarName, local: ScalarName): TypeSpec => {
      if (this.kw('WITHOUT', 'TIMEZONE') || this.kw('WITHOUT', 'TIME', 'ZONE')) return s(local)
      this.kw('WITH', 'TIMEZONE') || this.kw('WITH', 'TIME', 'ZONE') || this.expectKw('WITH')
      return s(zoned)
    }
    const at = this.t
    const w = this.name('a type').toUpperCase()
    switch (w) {
      case 'BOOL': case 'BOOLEAN': return s('BOOLEAN')
      case 'STRING': case 'VARCHAR': return s('STRING')
      case 'INT': case 'INTEGER': case 'INT64': case 'INTEGER64': return s('INTEGER')
      case 'SIGNED': this.expectKw('INTEGER'); return s('INTEGER')
      case 'FLOAT': case 'FLOAT64': return s('FLOAT')
      case 'DATE': return s('DATE')
      case 'LOCAL': return this.kw('TIME') ? s('LOCAL TIME') : (this.expectKw('DATETIME'), s('LOCAL DATETIME'))
      case 'ZONED': return this.kw('TIME') ? s('ZONED TIME') : (this.expectKw('DATETIME'), s('ZONED DATETIME'))
      case 'TIME': return zoneless('ZONED TIME', 'LOCAL TIME')
      case 'TIMESTAMP': return zoneless('ZONED DATETIME', 'LOCAL DATETIME')
      case 'DURATION': return s('DURATION')
      case 'POINT': return s('POINT')
      case 'NODE': case 'VERTEX': return s('NODE')
      case 'ANY':
        if (this.kw('NODE') || this.kw('VERTEX')) return s('NODE')
        if (this.kw('RELATIONSHIP') || this.kw('EDGE')) return s('RELATIONSHIP')
        if (this.kw('MAP')) return s('MAP')
        if (this.kw('PROPERTY', 'VALUE')) return s('PROPERTY VALUE')
        this.kw('VALUE')
        if (this.op('<')) {
          const inner = this.inner(false, () => this.typeSpec())
          this.expectOp('>')
          return inner
        }
        return s('ANY')
      case 'RELATIONSHIP': case 'EDGE': return s('RELATIONSHIP')
      case 'MAP': return s('MAP')
      case 'PATH': case 'PATHS': return s('PATH')
      case 'PROPERTY': this.expectKw('VALUE'); return s('PROPERTY VALUE')
      case 'NULL': return s('NULL')
      case 'NOTHING': return s('NOTHING')
      case 'LIST': case 'ARRAY': {
        this.expectOp('<')
        const of = this.inner(false, () => this.typeSpec())
        this.expectOp('>')
        return { k: 'list', of, notNull: false }
      }
      case 'VECTOR': {
        let of: string | null = null, dimension: number | null = null
        if (this.op('<')) {
          of = this.name().toUpperCase()
          if (of === 'INTEGER' || of === 'INT') of = 'INTEGER64'
          if (of === 'FLOAT') of = 'FLOAT64'
          of = of.replace(/^INT(?=\d)/, 'INTEGER')
          this.kw('NOT', 'NULL')
          this.expectOp('>')
        }
        if (this.op('(')) {
          dimension = this.uint()
          this.expectOp(')')
        }
        return { k: 'vector', of, dimension, notNull: false }
      }
    }
    throw failAt(at.start, `Invalid input '${at.text}': expected a type`)
  }

  // ------------------------------------------------------------ schema and administration
  command(): Command | null {
    const pos = this.t.start
    const at = this.p
    if (this.isKw('CREATE')) {
      this.p++
      const orReplace = this.kw('OR', 'REPLACE')
      const w = this.t.upper
      if (w === 'CONSTRAINT') return this.createConstraint(pos)
      const kind = (['RANGE', 'TEXT', 'POINT', 'FULLTEXT', 'VECTOR', 'LOOKUP'] as const).find((k) => w === k && this.isKw('INDEX', 1))
      if (kind) this.p++
      if (this.isKw('INDEX') && this.t.kind === 'id') return this.createIndex(kind ?? 'RANGE', pos)
      if (w === 'USER') return this.createUser(orReplace, pos)
      if (['DATABASE', 'ALIAS', 'ROLE', 'COMPOSITE', 'IMMUTABLE', 'SERVER'].includes(w)) return this.unsupported(pos)
      this.p = at
      return null
    }
    if (this.isKw('DROP')) {
      this.p++
      if (this.kw('INDEX')) {
        const name = this.name('an index name')
        return { k: 'dropIndex', name, ifExists: this.kw('IF', 'EXISTS'), pos }
      }
      if (this.kw('CONSTRAINT')) {
        const name = this.name('a constraint name')
        return { k: 'dropConstraint', name, ifExists: this.kw('IF', 'EXISTS'), pos }
      }
      if (this.kw('USER')) {
        const name = this.userName()
        return { k: 'dropUser', name, ifExists: this.kw('IF', 'EXISTS'), pos }
      }
      return this.unsupported(pos)
    }
    if (this.isKw('ALTER')) {
      this.p++
      if (this.kw('CURRENT', 'USER')) {
        this.expectKw('SET', 'PASSWORD', 'FROM')
        const from = this.expr()
        this.expectKw('TO')
        return { k: 'alterCurrentUser', from, to: this.expr(), pos }
      }
      if (!this.kw('USER')) return this.unsupported(pos)
      const name = this.userName()
      const ifExists = this.kw('IF', 'EXISTS')
      let password: Expr | null = null, changeRequired: boolean | null = null
      while (this.kw('SET') || this.isKw('CHANGE')) {
        this.kw('PLAINTEXT') || this.kw('ENCRYPTED')
        this.kw('PASSWORD')
        if (this.kw('CHANGE')) {
          changeRequired = !this.kw('NOT')
          this.expectKw('REQUIRED')
        } else if (this.kw('STATUS') || this.kw('HOME')) return this.unsupported(pos)
        else password = this.expr()
      }
      return { k: 'alterUser', name, ifExists, password, changeRequired, pos }
    }
    if (this.isKw('RENAME')) {
      this.p++
      if (!this.kw('USER')) return this.unsupported(pos)
      const from = this.userName()
      const ifExists = this.kw('IF', 'EXISTS')
      this.expectKw('TO')
      return { k: 'renameUser', from, to: this.userName(), ifExists, pos }
    }
    if (['GRANT', 'DENY', 'REVOKE', 'DEALLOCATE', 'REALLOCATE', 'ENABLE', 'DRYRUN'].includes(this.t.upper) || ((this.isKw('START') || this.isKw('STOP')) && this.isKw('DATABASE', 1))) return this.unsupported(pos)
    return null
  }
  unsupported(pos: number): Command {
    while (this.t.kind !== 'eof') this.p++
    return { k: 'unsupportedAdmin', pos }
  }
  userName(): Expr | string {
    return this.t.kind === 'param' ? this.primary() : this.name('a user name')
  }
  createUser(orReplace: boolean, pos: number): Command {
    this.p++
    const name = this.userName()
    const ifNotExists = this.kw('IF', 'NOT', 'EXISTS')
    this.expectKw('SET')
    this.kw('PLAINTEXT') || this.kw('ENCRYPTED')
    this.expectKw('PASSWORD')
    const password = this.expr()
    let changeRequired = true
    for (;;) {
      if (this.kw('SET', 'PASSWORD') || this.isKw('CHANGE')) {
        this.expectKw('CHANGE')
        changeRequired = !this.kw('NOT')
        this.expectKw('REQUIRED')
      } else if (this.kw('SET')) return this.unsupported(pos)
      else break
    }
    return { k: 'createUser', name, ifNotExists, orReplace, password, changeRequired, pos }
  }

  /** `FOR (n:Label)` or `FOR ()-[r:TYPE]-()`. */
  schemaPattern(): { entity: SchemaEntity; variable: string } {
    this.expectKw('FOR')
    this.expectOp('(')
    if (this.op(')')) {
      this.op('<')
      this.expectOp('-')
      this.expectOp('[')
      const variable = this.variable()
      const names = this.op(':') ? this.schemaNames() : []
      this.expectOp(']')
      this.expectOp('-')
      this.op('>')
      this.expectOp('(')
      this.expectOp(')')
      return { entity: { type: 'RELATIONSHIP', names }, variable }
    }
    const variable = this.variable()
    const names = this.op(':') ? this.schemaNames() : []
    this.expectOp(')')
    return { entity: { type: 'NODE', names }, variable }
  }
  schemaNames(): string[] {
    const names = [this.name()]
    while (this.op('|')) names.push(this.name())
    return names
  }
  schemaProps(variable: string): string[] {
    const one = (): string => {
      const pos = this.t.start
      const v = this.variable()
      if (v !== variable) throw failAt(pos, `Variable \`${v}\` not defined`, 'UndefinedVariable')
      this.expectOp('.')
      return this.name()
    }
    const open = this.op('(') ? ')' : this.op('[') ? ']' : null
    const props = [one()]
    while (open && this.op(',')) props.push(one())
    if (open) this.expectOp(open)
    return props
  }
  createIndex(kind: IndexKind, pos: number): Command {
    this.p++
    const name = this.isKw('FOR') || this.isKw('IF') ? null : this.name('an index name')
    const ifNotExists = this.kw('IF', 'NOT', 'EXISTS')
    const { entity, variable } = this.schemaPattern()
    this.expectKw('ON')
    const each = this.kw('EACH')
    let props: string[] = [], extra: string[] = []
    if (kind === 'LOOKUP') {
      this.name()
      this.expectOp('(')
      this.name()
      this.expectOp(')')
    } else {
      if (kind === 'FULLTEXT' && !each) throw this.unexpected(["'EACH'"])
      props = this.schemaProps(variable)
      if (entity.names.length === 0) throw failAt(pos, 'An index needs a label or a relationship type')
      if (entity.names.length > 1 && kind !== 'FULLTEXT') throw failAt(pos, `${kind} indexes take one label or relationship type`)
      if (kind === 'VECTOR' && this.kw('WITH')) extra = this.schemaProps(variable)
      if (props.length > 1 && (kind === 'TEXT' || kind === 'POINT' || kind === 'VECTOR')) throw failAt(pos, `Only single property ${kind.toLowerCase()} indexes are supported`)
    }
    const options = this.kw('OPTIONS') ? (this.t.kind === 'param' ? this.primary() : this.mapLiteral()) : null
    return { k: 'createIndex', kind, name, ifNotExists, entity, props, extra, options, pos }
  }
  createConstraint(pos: number): Command {
    this.p++
    const name = this.isKw('FOR') || this.isKw('IF') ? null : this.name('a constraint name')
    const ifNotExists = this.kw('IF', 'NOT', 'EXISTS')
    const { entity, variable } = this.schemaPattern()
    if (entity.names.length !== 1) throw failAt(pos, 'A constraint needs exactly one label or relationship type')
    this.expectKw('REQUIRE')
    const props = this.schemaProps(variable)
    let kind: 'UNIQUE' | 'KEY' | 'EXISTENCE' | 'TYPE' = 'UNIQUE'
    let type: TypeSpec | null = null
    if (this.op('::')) {
      kind = 'TYPE'
      type = this.typeSpec()
    } else {
      this.expectKw('IS')
      if (this.op('::') || this.kw('TYPED')) {
        kind = 'TYPE'
        type = this.typeSpec()
      } else if (this.kw('NOT', 'NULL')) kind = 'EXISTENCE'
      else {
        this.kw('NODE') || this.kw('RELATIONSHIP') || this.kw('REL')
        if (this.kw('KEY')) kind = 'KEY'
        else this.expectKw('UNIQUE')
      }
    }
    const options = this.kw('OPTIONS') ? (this.t.kind === 'param' ? this.primary() : this.mapLiteral()) : null
    return { k: 'createConstraint', kind, name, ifNotExists, entity, props, type, options, pos }
  }

  /** SHOW and TERMINATE run as internal procedures, so YIELD, WHERE and RETURN work on them. */
  show(pos: number): Clause {
    const terminate = this.isKw('TERMINATE')
    this.p++
    const words: string[] = []
    const targets = ['INDEX', 'CONSTRAINT', 'FUNCTION', 'PROCEDURE', 'DATABASE', 'USER', 'TRANSACTION', 'SETTING', 'ROLE', 'PRIVILEGE', 'SERVER', 'ALIAS']
    let target = ''
    while (this.t.kind === 'id') {
      const w = this.t.upper
      this.p++
      const single = w === 'INDEXES' ? 'INDEX' : w === 'ALIASES' ? 'ALIAS' : w.replace(/S$/, '')
      if (targets.includes(single) || targets.includes(w)) {
        target = targets.includes(w) ? w : single
        break
      }
      words.push(w)
    }
    if (!target) throw this.unexpected(targets.map((x) => `'${x}'`))
    if (['ROLE', 'PRIVILEGE', 'SERVER', 'ALIAS'].includes(target)) throw failAt(pos, `Unsupported administration command: ${this.src.slice(pos).trim()}`, 'UnsupportedAdministrationCommand')
    const current = target === 'USER' && words[0] === 'CURRENT'
    if (current) words.length = 0
    this.kw('INFO') || this.kw('INFORMATION')
    if (this.kw('EXECUTABLE')) {
      if (this.kw('BY')) this.kw('CURRENT', 'USER') || this.name()
    }
    const args: Expr[] = words.map((w) => ({ k: 'lit', value: w, pos }))
    while (this.t.kind === 'string' || this.t.kind === 'param' || (this.t.kind === 'id' && target === 'DATABASE' && !this.isKw('YIELD') && !this.isKw('WHERE') && !this.isKw('RETURN') && !this.isKw('UNION'))) {
      if (this.t.kind === 'id') {
        args.push({ k: 'lit', value: this.t.text, pos: this.t.start })
        this.p++
      } else args.push(this.primary())
      if (!this.op(',')) break
    }
    let { yields, where } = this.yields()
    if (yields !== null && !where && ['ORDER', 'SKIP', 'OFFSET', 'LIMIT'].includes(this.t.upper)) {
      // Kept as a clause of its own by the main loop.
    } else if (this.kw('WHERE')) where = this.expr()
    return { k: 'call', proc: `${terminate ? 'terminate' : 'show'}:${current ? 'current' : ''}${target.toLowerCase()}`, args, yields, where, optional: false, pos }
  }
}
