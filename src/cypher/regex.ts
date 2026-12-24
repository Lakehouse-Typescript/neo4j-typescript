import { argumentError } from '../errors.ts'

const PLAIN = /^\(\?([imsux]+)\)/
const POSIX: Record<string, string> = { Alpha: '[A-Za-z]', Digit: '[0-9]', Alnum: '[A-Za-z0-9]', Upper: '[A-Z]', Lower: '[a-z]', Punct: '[!-\\/:-@\\[-`{-~]', Space: '\\s' }
const ESCAPES: Record<string, string> = { h: '[ \\t\\u00a0]', H: '[^ \\t\\u00a0]', A: '^', z: '$', Z: '$' }

/** Turns a Java regular expression, with inline flags such as `(?i)`, into the JavaScript form. */
function translate(source: string): { body: string; flags: string } {
  let flags = '', body = source
  const m = PLAIN.exec(body)
  if (m) {
    body = body.slice(m[0].length)
    for (const c of m[1]!) if ('ims'.includes(c) && !flags.includes(c)) flags += c
  }
  // One pass over the parts, so that an escaped or bracketed character is never taken for something else.
  body = body.replace(/\\Q([^]*?)(?:\\E|$)|\\([pP])\{(\w+)\}|\\([^])|\[\^?\]?(?:\\[^]|[^\]\\])*\]|([*+?]|\{\d+,?\d*\})\+/g, (all: string, quoted?: string, p?: string, group?: string, escaped?: string, quantifier?: string) => {
    if (quoted !== undefined) return quoted.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
    if (group !== undefined) return POSIX[group] === undefined ? all : p === 'p' ? POSIX[group] : `(?!${POSIX[group]})[^]`
    if (escaped !== undefined) return ESCAPES[escaped] ?? all
    // Possessive forms only differ in how they give up.
    if (quantifier !== undefined) return quantifier
    return all.replace(/^(\[\^?)\]/, '$1\\]').replace(/\\([^])(?:\{(\w+)\})?/g, (a: string, c: string, name?: string) => (c === 'h' ? ' \\t\\u00a0' : name !== undefined && c === 'p' && POSIX[name] !== undefined ? POSIX[name].replace(/^\[|\]$/g, '') : a))
  })
  return { body, flags }
}
function compile(text: string, flags: string): RegExp {
  try {
    return new RegExp(text, `${flags}u`)
  } catch {
    try {
      return new RegExp(text, flags)
    } catch (e) {
      throw argumentError(`Invalid Regex: ${(e as Error).message}`)
    }
  }
}

/** With the flag `m`, `^` and `$` also match at line ends, so the end is checked in another way. */
function wholeMatcher(body: string, flags: string): RegExp {
  return flags.includes('m') ? compile(`(?:${body})(?![^])`, `${flags}y`) : compile(`^(?:${body})$`, flags)
}

const matchers = new Map<string, RegExp | Automaton>()
/** Whether a Java regular expression matches all of a text. */
export function matchesWhole(text: string, source: string): boolean {
  let m = matchers.get(source)
  if (!m) {
    const { body, flags } = translate(source)
    const re = wholeMatcher(body, flags)
    // The engine of JavaScript tries one way after the other, which can take longer than the universe is old.
    m = (re.unicode ? automaton(body, flags) : null) ?? re
    if (matchers.size >= 500) matchers.clear()
    matchers.set(source, m)
  }
  if (m instanceof RegExp) m.lastIndex = 0
  return m.test(text)
}
export function replaceAll(text: string, source: string, to: string): string {
  const { body, flags } = translate(source)
  return text.replace(compile(body, `${flags}g`), to)
}

// ---------------------------------------------------------------- patterns that could take exponential time
type Re = { k: 'empty' } | { k: 'atom'; text: string } | { k: 'seq' | 'alt'; items: Re[] } | { k: 'repeat'; of: Re; min: number; max: number }
const EMPTY: Re = { k: 'empty' }
const MAX_NODES = 3000
const MAX_STATES = 2000

/** `null` for patterns that are quick anyway, and for those with look-around or back references, which need the other engine. */
function automaton(body: string, flags: string): Automaton | null {
  const re = new Reader(body).read()
  if (!re || !risky(re)) return null
  try {
    return new Automaton(re, flags)
  } catch (e) {
    if (e instanceof TooLarge) return null
    throw e
  }
}
class TooLarge extends Error {}

/** Whether there may be many ways to match the same text. */
function risky(re: Re): boolean {
  let open = 0
  const varies = (r: Re): boolean => r.k === 'alt' || (r.k === 'repeat' && (r.min !== r.max || varies(r.of))) || (r.k === 'seq' && r.items.some(varies))
  const visit = (r: Re): boolean => {
    if (r.k === 'repeat') {
      if (r.max - r.min > 20) open++
      return (r.max > 1 && varies(r.of)) || visit(r.of)
    }
    return (r.k === 'seq' || r.k === 'alt') && r.items.some(visit)
  }
  return visit(re) || open > 2
}

/** Reads the parts of a pattern that `RegExp` has already found to be valid. */
class Reader {
  readonly #s: string
  #i = 0
  #failed = false
  constructor(s: string) {
    this.#s = s
  }
  read(): Re | null {
    const re = this.#alt()
    return this.#failed || this.#i < this.#s.length ? null : re
  }
  #alt(): Re {
    const items = [this.#seq()]
    while (this.#s[this.#i] === '|' && !this.#failed) {
      this.#i++
      items.push(this.#seq())
    }
    return items.length === 1 ? items[0]! : { k: 'alt', items }
  }
  #seq(): Re {
    const items: Re[] = []
    while (this.#i < this.#s.length && !this.#failed) {
      const c = this.#s[this.#i]!
      if (c === '|' || c === ')') break
      items.push(this.#repeat(this.#atom()))
    }
    return items.length === 1 ? items[0]! : { k: 'seq', items }
  }
  #take(re: RegExp): RegExpExecArray | null {
    re.lastIndex = this.#i
    const m = re.exec(this.#s)
    if (m) this.#i += m[0].length
    return m
  }
  #atom(): Re {
    const s = this.#s
    if (s[this.#i] === '(') {
      if (!this.#take(/\((?:\?(?::|<[^=!>][^>]*>))?(?!\?)/y)) return this.#fail()
      const inner = this.#alt()
      this.#i++
      return inner
    }
    // At its place, each of these is true for every text.
    if (s[this.#i] === '^' && this.#i === 0) return this.#i++, EMPTY
    if (s[this.#i] === '$' && this.#i === s.length - 1) return this.#i++, EMPTY
    const m = this.#take(/\[(?:\\[^]|[^\]\\])*\]|\\(?:[pP]\{[^}]*\}|u\{[^}]*\}|ud[89ab][\da-f]{2}\\ud[c-f][\da-f]{2}|u[\da-f]{4}|x[\da-f]{2}|c[a-z]|[^bBk1-9])|[^\\^$]/iuy)
    return m ? { k: 'atom', text: m[0] } : this.#fail()
  }
  #fail(): Re {
    this.#failed = true
    return EMPTY
  }
  #repeat(of: Re): Re {
    const m = this.#take(/(?:([*+?])|\{(\d+)(,?)(\d*)\})\??/y)
    if (!m) return of
    if (m[1]) return { k: 'repeat', of, min: m[1] === '+' ? 1 : 0, max: m[1] === '?' ? 1 : Infinity }
    const min = Number(m[2])
    return { k: 'repeat', of, min, max: m[3] === '' ? min : m[4] === '' ? Infinity : Number(m[4]) }
  }
}

interface State {
  /** The steps that are possible next, in order. */
  steps: readonly number[]
  accepts: boolean
  ascii: (State | null)[]
  other: Map<number, State>
}
/** Follows all ways to match at the same time, so the time only grows with the length of the text. */
class Automaton {
  /** Per step the atom it needs, or `-1` for a fork. */
  readonly #atom: number[] = []
  readonly #next: number[] = []
  readonly #fork: number[] = []
  readonly #tests: RegExp[] = []
  readonly #atoms = new Map<string, number>()
  readonly #flags: string
  readonly #end: number
  #states = new Map<string, State>()
  #first: State

  constructor(re: Re, flags: string) {
    this.#flags = flags
    this.#end = this.#step(-2, -1)
    this.#first = this.#state([this.#build(re, this.#end)])
  }
  #step(atom: number, next: number, fork = -1): number {
    if (this.#atom.length >= MAX_NODES) throw new TooLarge()
    this.#next.push(next)
    this.#fork.push(fork)
    return this.#atom.push(atom) - 1
  }
  /** Adds the steps for a part of the pattern, which go on to `next`. Returns the first one. */
  #build(re: Re, next: number): number {
    switch (re.k) {
      case 'empty': return next
      case 'atom': {
        let a = this.#atoms.get(re.text)
        if (a === undefined) {
          this.#atoms.set(re.text, (a = this.#tests.length))
          this.#tests.push(new RegExp(`^${re.text}$`, `${this.#flags}u`))
        }
        return this.#step(a, next)
      }
      case 'seq': return re.items.reduceRight((to, r) => this.#build(r, to), next)
      case 'alt': return re.items.map((r) => this.#build(r, next)).reduce((a, b) => this.#step(-1, a, b))
      case 'repeat': {
        let to = next
        if (re.max === Infinity) {
          to = this.#step(-1, next)
          this.#fork[to] = this.#build(re.of, to)
        } else for (let i = re.min; i < re.max; i++) to = this.#step(-1, next, this.#build(re.of, to))
        for (let i = 0; i < re.min; i++) to = this.#build(re.of, to)
        return to
      }
    }
  }
  #state(from: readonly number[]): State {
    const seen = new Set<number>()
    const steps: number[] = []
    const work = [...from]
    while (work.length > 0) {
      const s = work.pop()!
      if (s < 0 || seen.has(s)) continue
      seen.add(s)
      if (this.#atom[s] === -1) work.push(this.#next[s]!, this.#fork[s]!)
      else steps.push(s)
    }
    steps.sort((a, b) => a - b)
    const id = steps.join()
    let state = this.#states.get(id)
    if (!state) {
      if (this.#states.size >= MAX_STATES) this.#states = new Map()
      this.#states.set(id, (state = { steps, accepts: seen.has(this.#end), ascii: new Array<State | null>(128).fill(null), other: new Map() }))
    }
    return state
  }
  #after(state: State, code: number): State {
    const c = String.fromCodePoint(code)
    const known = new Map<number, boolean>()
    const next: number[] = []
    for (const s of state.steps) {
      const a = this.#atom[s]!
      if (a < 0) continue
      let ok = known.get(a)
      if (ok === undefined) known.set(a, (ok = this.#tests[a]!.test(c)))
      if (ok) next.push(this.#next[s]!)
    }
    const to = this.#state(next)
    if (code < 128) state.ascii[code] = to
    else if (state.other.size < 5000) state.other.set(code, to)
    return to
  }
  test(text: string): boolean {
    let state = this.#first
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i)
      if (code < 128) state = state.ascii[code] ?? this.#after(state, code)
      else {
        const point = text.codePointAt(i)!
        if (point > 0xffff) i++
        state = state.other.get(point) ?? this.#after(state, point)
      }
      if (state.steps.length === 0) return false
    }
    return state.accepts
  }
}
/** For tests: the slow and the quick engine have to agree. @internal */
export function bothEngines(source: string): { plain: RegExp; own: { test(text: string): boolean } | null } {
  const { body, flags } = translate(source)
  const re = new Reader(body).read()
  return { plain: wholeMatcher(body, flags), own: re ? new Automaton(re, flags) : null }
}
