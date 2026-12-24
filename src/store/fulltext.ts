import { argumentError } from '../errors.ts'
import type { NodeRecord, RelRecord } from './records.ts'

type Rec = NodeRecord | RelRecord

const ENGLISH_STOP = new Set('a an and are as at be but by for if in into is it no not of on or such that the their then there these they this to was will with'.split(' '))

export interface Analyzer {
  description: string
  stopWords: readonly string[]
  tokens(text: string): string[]
}

const WORDS = /[\p{L}\p{N}_]+(?:['’.](?=[\p{L}\p{N}])[\p{L}\p{N}_]+)*/gu
/** Splits on word boundaries the way Lucene's standard tokenizer does for most scripts. */
function standard(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(WORDS)) {
    for (const part of m[0].split(/(?<=\p{L})\.(?=\p{N})|(?<=\p{N})\.(?=\p{L})/u)) {
      // Han, Hiragana and Thai have no spaces; each Han character is a token.
      if (/[\p{Script=Han}\p{Script=Hiragana}]/u.test(part)) out.push(...part.match(/[\p{Script=Han}\p{Script=Hiragana}]|[^\p{Script=Han}\p{Script=Hiragana}]+/gu)!)
      else out.push(part)
    }
  }
  return out
}
const lower = (xs: string[]): string[] => xs.map((x) => x.toLowerCase())

/** Porter stemmer, as used by Lucene's English analyzer. */
function stem(word: string): string {
  let w = word
  if (w.length < 3) return w
  const cons = (i: number): boolean => {
    const c = w[i]!
    if ('aeiou'.includes(c)) return false
    return c === 'y' ? i === 0 || !cons(i - 1) : true
  }
  const measure = (end: number): number => {
    let n = 0, i = 0
    while (i < end && cons(i)) i++
    while (i < end) {
      while (i < end && !cons(i)) i++
      if (i >= end) break
      n++
      while (i < end && cons(i)) i++
    }
    return n
  }
  const hasVowel = (end: number): boolean => {
    for (let i = 0; i < end; i++) if (!cons(i)) return true
    return false
  }
  const cvc = (i: number): boolean => i >= 2 && cons(i) && !cons(i - 1) && cons(i - 2) && !'wxy'.includes(w[i]!)
  const dbl = (): boolean => w.length > 1 && w.at(-1) === w.at(-2) && cons(w.length - 1)
  const swap = (suffix: string, by: string, min: number): boolean => {
    if (!w.endsWith(suffix)) return false
    const end = w.length - suffix.length
    if (measure(end) > min) w = w.slice(0, end) + by
    return true
  }
  if (w.endsWith('sses') || w.endsWith('ies')) w = w.slice(0, -2)
  else if (w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1)
  if (w.endsWith('eed')) {
    if (measure(w.length - 3) > 0) w = w.slice(0, -1)
  } else {
    const cut = w.endsWith('ed') ? 2 : w.endsWith('ing') ? 3 : 0
    if (cut && hasVowel(w.length - cut)) {
      w = w.slice(0, -cut)
      if (/(at|bl|iz)$/.test(w)) w += 'e'
      else if (dbl() && !/[lsz]$/.test(w)) w = w.slice(0, -1)
      else if (measure(w.length) === 1 && cvc(w.length - 1)) w += 'e'
    }
  }
  if (w.endsWith('y') && hasVowel(w.length - 1)) w = `${w.slice(0, -1)}i`
  const step2: [string, string][] = [['ational', 'ate'], ['tional', 'tion'], ['enci', 'ence'], ['anci', 'ance'], ['izer', 'ize'], ['bli', 'ble'], ['alli', 'al'], ['entli', 'ent'], ['eli', 'e'], ['ousli', 'ous'], ['ization', 'ize'], ['ation', 'ate'], ['ator', 'ate'], ['alism', 'al'], ['iveness', 'ive'], ['fulness', 'ful'], ['ousness', 'ous'], ['aliti', 'al'], ['iviti', 'ive'], ['biliti', 'ble'], ['logi', 'log']]
  for (const [a, b] of step2) if (swap(a, b, 0)) break
  const step3: [string, string][] = [['icate', 'ic'], ['ative', ''], ['alize', 'al'], ['iciti', 'ic'], ['ical', 'ic'], ['ful', ''], ['ness', '']]
  for (const [a, b] of step3) if (swap(a, b, 0)) break
  for (const s of ['al', 'ance', 'ence', 'er', 'ic', 'able', 'ible', 'ant', 'ement', 'ment', 'ent', 'sion', 'tion', 'ou', 'ism', 'ate', 'iti', 'ous', 'ive', 'ize']) {
    if (!w.endsWith(s)) continue
    const end = w.length - (s === 'sion' || s === 'tion' ? 3 : s.length)
    if (measure(end) > 1) w = w.slice(0, end)
    break
  }
  if (w.endsWith('e')) {
    const m = measure(w.length - 1)
    if (m > 1 || (m === 1 && !cvc(w.length - 2))) w = w.slice(0, -1)
  }
  if (measure(w.length) > 1 && dbl() && w.endsWith('l')) w = w.slice(0, -1)
  return w
}

export const ANALYZERS: Record<string, Analyzer> = {
  'standard-no-stop-words': { description: 'The default analyzer. Similar to the \'standard\' analyzer, but filters no stop-words.', stopWords: [], tokens: (t) => lower(standard(t)) },
  standard: { description: 'The standard analyzer. Tokenizes on non-letter and filters out English stop words and punctuation.', stopWords: [...ENGLISH_STOP], tokens: (t) => lower(standard(t)).filter((w) => !ENGLISH_STOP.has(w)) },
  english: { description: 'English analyzer with stemming and stop word filtering.', stopWords: [...ENGLISH_STOP], tokens: (t) => lower(standard(t)).map((w) => w.replace(/['’]s$/, '')).filter((w) => !ENGLISH_STOP.has(w)).map(stem) },
  simple: { description: 'A simple analyzer that tokenizes at non-letter boundaries. No stemming or filtering.', stopWords: [], tokens: (t) => lower(t.match(/\p{L}+/gu) ?? []) },
  stop: { description: 'Tokenizes at non-letter boundaries and filters out English stop words.', stopWords: [...ENGLISH_STOP], tokens: (t) => lower(t.match(/\p{L}+/gu) ?? []).filter((w) => !ENGLISH_STOP.has(w)) },
  whitespace: { description: 'Breaks text into terms whenever it encounters whitespace.', stopWords: [], tokens: (t) => t.split(/\s+/).filter(Boolean) },
  keyword: { description: 'Keeps the whole text as one term.', stopWords: [], tokens: (t) => [t] },
  'standard-folding': { description: 'Like standard-no-stop-words, and folds accented letters to ASCII.', stopWords: [], tokens: (t) => lower(standard(t)).map((w) => w.normalize('NFD').replace(/\p{M}+/gu, '')) },
  email: { description: 'Keeps e-mail addresses and URLs together as one term.', stopWords: [], tokens: (t) => lower(t.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+|https?:\/\/\S+|[\p{L}\p{N}_]+/gu) ?? []) },
}

interface Field {
  /** Term to the documents that have it, with the positions. */
  postings: Map<string, Map<Rec, number[]>>
  lengths: Map<Rec, number>
  total: number
}

/** Inverted index with BM25 scores. */
export class FullTextIndex {
  readonly fields: readonly string[]
  readonly analyzer: Analyzer
  readonly #data: Field[]

  constructor(fields: readonly string[], analyzerName: string) {
    const analyzer = ANALYZERS[analyzerName]
    if (!analyzer) throw argumentError(`Unknown fulltext analyzer: ${analyzerName}`)
    this.fields = fields
    this.analyzer = analyzer
    this.#data = fields.map(() => ({ postings: new Map(), lengths: new Map(), total: 0 }))
  }

  #terms(value: unknown): string[] {
    if (typeof value === 'string') return this.analyzer.tokens(value)
    if (Array.isArray(value)) return value.flatMap((v) => (typeof v === 'string' ? this.analyzer.tokens(v) : []))
    return []
  }
  add(rec: Rec, values: readonly unknown[]): void {
    values.forEach((v, i) => {
      const terms = this.#terms(v)
      if (terms.length === 0) return
      const f = this.#data[i]!
      f.lengths.set(rec, terms.length)
      f.total += terms.length
      terms.forEach((t, pos) => {
        let docs = f.postings.get(t)
        if (!docs) f.postings.set(t, (docs = new Map()))
        const at = docs.get(rec)
        if (at) at.push(pos)
        else docs.set(rec, [pos])
      })
    })
  }
  remove(rec: Rec, values: readonly unknown[]): void {
    values.forEach((v, i) => {
      const f = this.#data[i]!
      const length = f.lengths.get(rec)
      if (length === undefined) return
      f.lengths.delete(rec)
      f.total -= length
      for (const t of new Set(this.#terms(v))) {
        const docs = f.postings.get(t)
        if (docs?.delete(rec) && docs.size === 0) f.postings.delete(t)
      }
    })
  }

  /** Runs a query in Lucene syntax and returns scores by record. */
  search(query: string, analyzer = this.analyzer): Map<Rec, number> {
    return this.#eval(new QueryParser(query).parse(), analyzer)
  }

  #eval(q: LuceneQuery, analyzer: Analyzer): Map<Rec, number> {
    switch (q.k) {
      case 'bool': {
        const scores = new Map<Rec, number>()
        const must = q.clauses.filter((c) => c.occur === 'must').map((c) => this.#eval(c.q, analyzer))
        const should = q.clauses.filter((c) => c.occur === 'should').map((c) => this.#eval(c.q, analyzer))
        const not = q.clauses.filter((c) => c.occur === 'not').map((c) => this.#eval(c.q, analyzer))
        if (must.length > 0) {
          must.sort((a, b) => a.size - b.size)
          for (const [rec, s] of must[0]!) {
            let total = s, all = true
            for (let i = 1; i < must.length && all; i++) {
              const x = must[i]!.get(rec)
              if (x === undefined) all = false
              else total += x
            }
            if (all) scores.set(rec, total)
          }
          for (const m of should) for (const [rec, s] of m) if (scores.has(rec)) scores.set(rec, scores.get(rec)! + s)
        } else for (const m of should) for (const [rec, s] of m) scores.set(rec, (scores.get(rec) ?? 0) + s)
        for (const m of not) for (const rec of m.keys()) scores.delete(rec)
        return boosted(scores, q.boost)
      }
      case 'all': {
        const out = new Map<Rec, number>()
        for (const f of this.#data) for (const rec of f.lengths.keys()) out.set(rec, q.boost)
        return out
      }
      case 'term': {
        const terms = analyzer.tokens(q.text)
        if (terms.length === 0) return new Map()
        if (q.phrase || terms.length > 1) return this.#phrase(q, terms)
        return this.#each(q.field, (f) => [[terms[0]!, f.postings.get(terms[0]!)]], q.boost)
      }
      case 'pattern': {
        const constant = new Map<Rec, number>()
        for (const f of this.#fieldsOf(q.field)) {
          for (const [term, docs] of f.postings) if (q.test(term)) for (const rec of docs.keys()) constant.set(rec, q.boost)
        }
        return constant
      }
      case 'fuzzy':
        return this.#each(q.field, (f) => [...f.postings].filter(([t]) => editDistance(q.text.toLowerCase(), t, q.distance) <= q.distance), q.boost)
    }
  }
  #fieldsOf(name: string | null): Field[] {
    if (name === null) return this.#data
    const i = this.fields.indexOf(name)
    return i < 0 ? [] : [this.#data[i]!]
  }
  #each(field: string | null, pick: (f: Field) => (readonly [string, Map<Rec, number[]> | undefined])[], boost: number): Map<Rec, number> {
    const out = new Map<Rec, number>()
    for (const f of this.#fieldsOf(field)) {
      for (const [, docs] of pick(f)) {
        if (!docs) continue
        for (const [rec, at] of docs) out.set(rec, (out.get(rec) ?? 0) + boost * bm25(f, docs.size, at.length, f.lengths.get(rec)!))
      }
    }
    return out
  }
  #phrase(q: { field: string | null; slop: number; boost: number }, terms: string[]): Map<Rec, number> {
    const out = new Map<Rec, number>()
    for (const f of this.#fieldsOf(q.field)) {
      const lists = terms.map((t) => f.postings.get(t))
      if (lists.some((l) => !l)) continue
      const idf = lists.reduce((s, l) => s + idfOf(f, l!.size), 0)
      for (const [rec, starts] of lists[0]!) {
        let hits = 0
        for (const start of starts) {
          let ok = true
          for (let i = 1; i < terms.length && ok; i++) {
            const at = lists[i]!.get(rec)
            ok = at !== undefined && at.some((p) => Math.abs(p - (start + i)) <= q.slop)
          }
          if (ok) hits++
        }
        if (hits > 0) out.set(rec, (out.get(rec) ?? 0) + q.boost * idf * tfNorm(f, hits, f.lengths.get(rec)!))
      }
    }
    return out
  }
}

function boosted(m: Map<Rec, number>, boost: number): Map<Rec, number> {
  if (boost !== 1) for (const [k, v] of m) m.set(k, v * boost)
  return m
}
function idfOf(f: Field, docs: number): number {
  return Math.log(1 + (f.lengths.size - docs + 0.5) / (docs + 0.5))
}
function tfNorm(f: Field, tf: number, length: number): number {
  return tf / (tf + 1.2 * (0.25 + (0.75 * length) / (f.total / f.lengths.size)))
}
function bm25(f: Field, docs: number, tf: number, length: number): number {
  return Math.fround(idfOf(f, docs) * tfNorm(f, tf, length))
}

function editDistance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  let before: number[] = []
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    let best = i
    for (let j = 1; j <= b.length; j++) {
      let v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, before[j - 2]! + 1)
      cur.push(v)
      if (v < best) best = v
    }
    if (best > limit) return limit + 1
    before = prev
    prev = cur
  }
  return prev[b.length]!
}

type LuceneQuery =
  | { k: 'bool'; clauses: { occur: 'must' | 'should' | 'not'; q: LuceneQuery }[]; boost: number }
  | { k: 'term'; field: string | null; text: string; phrase: boolean; slop: number; boost: number }
  | { k: 'pattern'; field: string | null; test: (term: string) => boolean; boost: number }
  | { k: 'fuzzy'; field: string | null; text: string; distance: number; boost: number }
  | { k: 'all'; boost: number }

/** Classic Lucene query syntax: terms, phrases, wildcards, fuzzy, ranges, boosts, AND, OR, NOT, + and -. */
class QueryParser {
  readonly src: string
  i = 0
  depth = 0
  constructor(src: string) {
    this.src = src
  }
  parse(): LuceneQuery {
    const q = this.or(null)
    this.space()
    if (this.i < this.src.length) throw this.bad()
    return q
  }
  bad(): Error {
    return argumentError(`Failed to parse fulltext query '${this.src}' at position ${this.i}`)
  }
  space(): void {
    while (/\s/.test(this.src[this.i] ?? '')) this.i++
  }
  word(w: string): boolean {
    this.space()
    if (!this.src.startsWith(w, this.i)) return false
    const next = this.src[this.i + w.length]
    if (/\w/.test(w) && next !== undefined && !/[\s(]/.test(next)) return false
    this.i += w.length
    return true
  }
  or(field: string | null): LuceneQuery {
    if (++this.depth > 200) throw this.bad()
    const clauses: { occur: 'must' | 'should' | 'not'; q: LuceneQuery }[] = []
    for (;;) {
      this.space()
      const c = this.src[this.i]
      if (c === undefined || c === ')') break
      const and = clauses.length > 0 && (this.word('AND') || this.word('&&'))
      const or = !and && clauses.length > 0 && (this.word('OR') || this.word('||'))
      let occur: 'must' | 'should' | 'not' = 'should'
      this.space()
      if (this.word('NOT') || this.src[this.i] === '!' || this.src[this.i] === '-') {
        if (this.src[this.i] === '!' || this.src[this.i] === '-') this.i++
        occur = 'not'
      } else if (this.src[this.i] === '+') {
        this.i++
        occur = 'must'
      }
      if (and) {
        const last = clauses.at(-1)!
        if (last.occur === 'should') last.occur = 'must'
        if (occur === 'should') occur = 'must'
      }
      void or
      clauses.push({ occur, q: this.unit(field) })
    }
    this.depth--
    if (clauses.length === 1 && clauses[0]!.occur !== 'not') return clauses[0]!.q
    return { k: 'bool', clauses, boost: 1 }
  }
  number(fallback: number): number {
    const m = /^\d+(\.\d+)?/.exec(this.src.slice(this.i, this.i + 30))
    if (!m) return fallback
    this.i += m[0].length
    return Number(m[0])
  }
  boost(): number {
    if (this.src[this.i] !== '^') return 1
    this.i++
    return this.number(1)
  }
  unit(outer: string | null): LuceneQuery {
    this.space()
    let field = outer
    const f = /^((?:[\p{L}\p{N}_.-]|\\.)+):/u.exec(this.src.slice(this.i, this.i + 500))
    if (f) {
      field = f[1]!.replace(/\\(.)/g, '$1')
      this.i += f[0].length
      this.space()
    }
    const c = this.src[this.i]
    if (c === '(') {
      this.i++
      const q = this.or(field)
      if (this.src[this.i] !== ')') throw this.bad()
      this.i++
      return { ...q, boost: q.boost * this.boost() }
    }
    if (c === '"') {
      const end = this.src.indexOf('"', this.i + 1)
      if (end < 0) throw this.bad()
      const text = this.src.slice(this.i + 1, end)
      this.i = end + 1
      let slop = 0
      if (this.src[this.i] === '~') {
        this.i++
        slop = this.number(0)
      }
      return { k: 'term', field, text, phrase: true, slop, boost: this.boost() }
    }
    if (c === '[' || c === '{') {
      const m = /^([[{])\s*(\S+)\s+TO\s+([^\]}]+?)\s*([\]}])/.exec(this.src.slice(this.i))
      if (!m) throw this.bad()
      this.i += m[0].length
      const lo = m[2]!.toLowerCase(), hi = m[3]!.toLowerCase()
      const test = (t: string): boolean => (lo === '*' || (m[1] === '[' ? t >= lo : t > lo)) && (hi === '*' || (m[4] === ']' ? t <= hi : t < hi))
      return { k: 'pattern', field, test, boost: this.boost() }
    }
    if (c === '/') {
      const end = this.src.indexOf('/', this.i + 1)
      if (end < 0) throw this.bad()
      const source = this.src.slice(this.i + 1, end)
      this.i = end + 1
      const re = wildcard(source.replace(/\.\*/g, '*').replace(/\./g, '?'))
      return { k: 'pattern', field, test: re, boost: this.boost() }
    }
    const m = /^(?:[^\s()"^~:[\]{}!]|\\.)+/.exec(this.src.slice(this.i))
    if (!m) throw this.bad()
    this.i += m[0].length
    const raw = m[0]
    if (raw === '*') return { k: 'all', boost: this.boost() }
    if (/(^|[^\\])[*?]/.test(raw)) return { k: 'pattern', field, test: wildcard(raw.toLowerCase()), boost: this.boost() }
    const text = raw.replace(/\\(.)/g, '$1')
    if (this.src[this.i] === '~') {
      this.i++
      const n = this.number(2)
      return { k: 'fuzzy', field, text, distance: n < 1 ? Math.min(2, Math.floor((1 - n) * text.length)) : Math.min(2, n), boost: this.boost() }
    }
    return { k: 'term', field, text, phrase: false, slop: 0, boost: this.boost() }
  }
}

/** Matches `*` and `?` in linear time, so a hostile pattern cannot stall the server. */
function wildcard(pattern: string): (s: string) => boolean {
  return (s) => {
    let i = 0, p = 0, star = -1, mark = 0
    while (i < s.length) {
      if (p < pattern.length && pattern[p] === '*') {
        star = p++
        mark = i
      } else if (p < pattern.length && (pattern[p] === '?' || pattern[p === pattern.length - 1 || pattern[p] !== '\\' ? p : p + 1] === s[i])) {
        p += pattern[p] === '\\' ? 2 : 1
        i++
      } else if (star >= 0) {
        p = star + 1
        i = ++mark
      } else return false
    }
    while (pattern[p] === '*') p++
    return p === pattern.length
  }
}
