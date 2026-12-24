import { type GqlCause, Neo4jError, numberTooLarge, syntaxError } from '../errors.ts'
import { normInt, mkFloat } from '../values/int.ts'

export type TokenKind = 'id' | 'quoted' | 'string' | 'number' | 'param' | 'op' | 'eof'

export interface Token {
  kind: TokenKind
  /** Identifier or string content, operator text, or parameter name. */
  text: string
  /** Upper case text of an unquoted identifier, for keyword checks. */
  upper: string
  /** Value of a number. `bigint` until the parser knows the sign. */
  value: unknown
  start: number
  end: number
}

/** Fails compilation at an offset. The compiler adds line and column. */
export function failAt(offset: number, message: string, detail?: string, cause?: GqlCause): Neo4jError {
  return syntaxError(message, { offset, line: 0, column: 0 }, detail, cause)
}
function badNumber(at: number, literal: string): Neo4jError {
  const kind = /^0[xX]/.test(literal) ? 'hex integer' : /^0o/.test(literal) ? 'octal integer' : /[.eE]/.test(literal) ? 'decimal double' : 'decimal integer'
  return failAt(at, 'invalid literal number', 'InvalidNumberLiteral', { gqlStatus: '42I07', description: `error: syntax error or access rule violation - invalid integer literal. The given ${kind} literal '${literal}' is invalid.` })
}

const ID_START = /[\p{L}\p{Nl}\p{Pc}]/u
const ID_PART = /[\p{L}\p{Nl}\p{Pc}\p{Nd}\p{Mn}\p{Mc}\p{Sc}]/u
const TWO_CHAR = new Set(['<=', '>=', '<>', '=~', '..', '+=', '||', '::', '!='])
const ONE_CHAR = new Set('()[]{},.:;+-*/%^=<>|&!$?'.split(''))

const isDigit = (c: number): boolean => c >= 48 && c <= 57
const isAsciiIdStart = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95
const isAsciiIdPart = (c: number): boolean => isAsciiIdStart(c) || isDigit(c)

export function tokenize(src: string): Token[] {
  const out: Token[] = []
  const n = src.length
  let i = 0
  const push = (kind: TokenKind, text: string, start: number, end: number, value: unknown = undefined): void => {
    out.push({ kind, text, upper: kind === 'id' ? text.toUpperCase() : '', value, start, end })
  }
  const idEnd = (from: number): number => {
    let j = from
    while (j < n) {
      const c = src.charCodeAt(j)
      if (c < 128) {
        if (isAsciiIdPart(c)) j++
        else break
      } else {
        const ch = String.fromCodePoint(src.codePointAt(j)!)
        if (!ID_PART.test(ch)) break
        j += ch.length
      }
    }
    return j
  }
  const quoted = (from: number): [string, number] => {
    let j = from + 1
    let text = ''
    for (;;) {
      const close = src.indexOf('`', j)
      if (close < 0) throw failAt(from, 'Failed to parse escaped identifier: missing closing backtick')
      text += src.slice(j, close)
      if (src[close + 1] !== '`') return [text, close + 1]
      text += '`'
      j = close + 2
    }
  }
  while (i < n) {
    const c = src.charCodeAt(i)
    if (c === 32 || (c >= 9 && c <= 13) || (c >= 28 && c <= 31) || c === 0xa0 || (c > 127 && /\s/.test(src[i]!))) {
      i++
      continue
    }
    const start = i
    if (c === 47 && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n' && src[i] !== '\r') i++
      continue
    }
    if (c === 47 && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2)
      if (close < 0) throw failAt(i, 'Failed to parse comment. A comment starting with `/*` must have a closing `*/`.')
      i = close + 2
      continue
    }
    if (isAsciiIdStart(c) || (c > 127 && ID_START.test(String.fromCodePoint(src.codePointAt(i)!)))) {
      i = idEnd(i)
      push('id', src.slice(start, i), start, i)
      continue
    }
    if (isDigit(c) || (c === 46 && isDigit(src.charCodeAt(i + 1)) && out.at(-1)?.text !== '..' )) {
      const [value, end] = readNumber(src, i)
      i = end
      push('number', src.slice(start, i), start, i, value)
      continue
    }
    if (c === 34 || c === 39) {
      const [text, end] = readString(src, i)
      i = end
      push('string', text, start, i)
      continue
    }
    if (c === 96) {
      const [text, end] = quoted(i)
      i = end
      push('quoted', text, start, i)
      continue
    }
    if (c === 36) {
      const next = src.charCodeAt(i + 1)
      if (next === 96) {
        const [text, end] = quoted(i + 1)
        i = end
        push('param', text, start, i)
        continue
      }
      const end = idEnd(i + 1)
      if (end > i + 1) {
        push('param', src.slice(i + 1, end), start, end)
        i = end
        continue
      }
    }
    const two = src.slice(i, i + 2)
    if (TWO_CHAR.has(two)) {
      i += 2
      push('op', two, start, i)
      continue
    }
    const ch = String.fromCodePoint(src.codePointAt(i)!)
    if (!ONE_CHAR.has(ch)) throw failAt(i, `Invalid input '${ch}'`, ch > '~' ? 'InvalidUnicodeCharacter' : 'UnexpectedSyntax')
    i += ch.length
    push('op', ch, start, i)
  }
  push('eof', '', n, n)
  return out
}

function readNumber(src: string, start: number): [unknown, number] {
  const rest = /^(?:0[xX][0-9a-zA-Z_]*|0o[0-9a-zA-Z_]*|(?:\d[\d_]*)?(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?[fFdD]?)/.exec(src.slice(start, start + 2000))![0]
  let end = start + rest.length
  const tail = /^[\p{L}\p{Nd}_]+/u.exec(src.slice(end, end + 100))
  if (tail) {
    end += tail[0].length
    // As a map key this is a misplaced name rather than a bad number.
    if (/[{,]\s*$/.test(src.slice(Math.max(0, start - 50), start)) && /^\s*:/.test(src.slice(end, end + 50))) throw failAt(start, `Invalid input '${src.slice(start, end)}': expected an expression`)
    throw badNumber(start, src.slice(start, end))
  }
  const text = rest.replace(/_/g, '')
  if (/_$|__/.test(rest)) throw badNumber(start, rest)
  if (/^0[xX]/.test(text)) {
    if (!/^0[xX][0-9a-fA-F]+$/.test(text)) throw badNumber(start, rest)
    return [BigInt(text.toLowerCase()), end]
  }
  if (/^0o/.test(text)) {
    if (!/^0o[0-7]+$/.test(text)) throw badNumber(start, rest)
    return [BigInt(text), end]
  }
  if (/^\d+$/.test(text)) return [BigInt(text), end]
  const value = Number(text.replace(/[fFdD]$/, ''))
  if (!Number.isFinite(value)) throw numberTooLarge('floating point number is too large', rest, { offset: start, line: 0, column: 0 }, 'FloatingPointOverflow')
  return [mkFloat(value), end]
}

/** Turns an integer token into a value; throws when it does not fit in 64 bits. */
export function integerLiteral(value: bigint, pos: number, literal: string): unknown {
  try {
    return normInt(value)
  } catch {
    throw numberTooLarge('integer is too large', literal, { offset: pos, line: 0, column: 0 }, 'IntegerOverflow')
  }
}

const ESCAPES: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', '\\': '\\', "'": "'", '"': '"', '`': '`' }

function readString(src: string, start: number): [string, number] {
  const quote = src[start]!
  let i = start + 1
  let out = ''
  for (;;) {
    let j = i
    while (j < src.length && src[j] !== quote && src[j] !== '\\') j++
    if (j >= src.length) throw failAt(start, 'Failed to parse string literal. The query must contain an even number of non-escaped quotes.')
    out += src.slice(i, j)
    if (src[j] === quote) return [out, j + 1]
    const e = src[j + 1] ?? ''
    if (e === 'u' || e === 'U') {
      const hex = src.slice(j + 2, j + (e === 'u' ? 6 : 10))
      if (!(e === 'u' ? /^[0-9a-fA-F]{4}$/ : /^[0-9a-fA-F]{8}$/).test(hex) || parseInt(hex, 16) > 0x10ffff) {
        throw failAt(j, `Invalid input '${hex}': expected ${e === 'u' ? 'four' : 'eight'} hexadecimal digits specifying a unicode character`, 'InvalidUnicodeLiteral')
      }
      out += String.fromCodePoint(parseInt(hex, 16))
      i = j + 2 + hex.length
    } else {
      const v = ESCAPES[e]
      if (v === undefined) throw failAt(j, `Invalid escape sequence '\\${e}' in string literal`)
      out += v
      i = j + 2
    }
  }
}
