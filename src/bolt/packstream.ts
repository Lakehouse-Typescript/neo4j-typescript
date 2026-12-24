import { Neo4jError } from '../errors.ts'
import { Vector, type VectorType } from '../store/records.ts'
import { Float, mkFloat, normInt } from '../values/int.ts'
import { isKnownSrid, Point } from '../values/spatial.ts'
import { CypherDate, DateTime, dateTimeFromEpoch, Duration, LocalDateTime, LocalTime, NANOS_PER_DAY, NANOS_PER_SECOND, Time } from '../values/temporal.ts'

/** A structure without a meaning of its own here: a message, or a value of a newer protocol. */
export class Structure {
  readonly tag: number
  readonly fields: unknown[]
  constructor(tag: number, fields: unknown[]) {
    this.tag = tag
    this.fields = fields
  }
}

const VECTOR_MARKERS: Record<VectorType, number> = { INTEGER8: 0xc8, INTEGER16: 0xc9, INTEGER32: 0xca, INTEGER64: 0xcb, FLOAT32: 0xc6, FLOAT64: 0xc1 }
const VECTOR_WIDTHS: Record<VectorType, number> = { INTEGER8: 1, INTEGER16: 2, INTEGER32: 4, INTEGER64: 8, FLOAT32: 4, FLOAT64: 8 }

export interface PackOptions {
  /** Zoned date times count from the UTC epoch (Bolt 5) instead of the local one (Bolt 4). */
  utc?: boolean
  /** Writes values this file does not know, such as nodes. Returns `false` when it does not know them either. */
  other?: (packer: Packer, value: object) => boolean
  vectors?: boolean
}

/** Writes PackStream, the value format of Bolt and of the files on disk. */
export class Packer {
  buf: Buffer
  pos = 0
  readonly #utc: boolean
  readonly #vectors: boolean
  readonly #other: ((packer: Packer, value: object) => boolean) | undefined

  constructor(size = 4096, options: PackOptions = {}) {
    this.buf = Buffer.allocUnsafe(size)
    this.#utc = options.utc ?? true
    this.#vectors = options.vectors ?? true
    this.#other = options.other
  }
  /** What was written, without copying. Valid until the next write after {@link reset}. */
  bytes(): Buffer {
    return this.buf.subarray(0, this.pos)
  }
  reset(): void {
    this.pos = 0
  }
  need(n: number): void {
    if (this.pos + n <= this.buf.length) return
    const next = Buffer.allocUnsafe(Math.max(this.buf.length * 2, this.pos + n))
    this.buf.copy(next, 0, 0, this.pos)
    this.buf = next
  }
  u8(v: number): void {
    this.need(1)
    this.buf[this.pos++] = v
  }
  u32(v: number): void {
    this.need(4)
    this.buf.writeUInt32BE(v, this.pos)
    this.pos += 4
  }
  /** Unsigned whole number in 7-bit groups. Not part of PackStream; used in files. */
  varint(v: number): void {
    this.need(9)
    while (v >= 0x80) {
      this.buf[this.pos++] = (v % 128) | 0x80
      v = Math.floor(v / 128)
    }
    this.buf[this.pos++] = v
  }
  int(v: number | bigint): void {
    this.need(9)
    const { buf } = this
    if (typeof v === 'number') {
      if (v >= -16 && v <= 127) {
        buf[this.pos++] = v & 0xff
        return
      }
      if (v >= -128 && v <= 127) {
        buf[this.pos++] = 0xc8
        buf[this.pos++] = v & 0xff
        return
      }
      if (v >= -32768 && v <= 32767) {
        buf[this.pos++] = 0xc9
        this.pos = buf.writeInt16BE(v, this.pos)
        return
      }
      if (v >= -2147483648 && v <= 2147483647) {
        buf[this.pos++] = 0xca
        this.pos = buf.writeInt32BE(v, this.pos)
        return
      }
      buf[this.pos++] = 0xcb
      // Two halves are much faster than going through a bigint.
      const high = Math.floor(v / 4294967296)
      this.pos = buf.writeInt32BE(high, this.pos)
      this.pos = buf.writeUInt32BE(v - high * 4294967296, this.pos)
      return
    }
    buf[this.pos++] = 0xcb
    this.pos = buf.writeBigInt64BE(v, this.pos)
  }
  float(v: number): void {
    this.need(9)
    this.buf[this.pos++] = 0xc1
    this.pos = this.buf.writeDoubleBE(v, this.pos)
  }
  string(s: string): void {
    const n = s.length
    if (n < 16) {
      // Short ASCII strings are the common case and need no call into native code.
      this.need(n + 1)
      const { buf } = this
      const start = this.pos
      let p = start + 1, i = 0
      for (; i < n; i++) {
        const c = s.charCodeAt(i)
        if (c > 127) break
        buf[p++] = c
      }
      if (i === n) {
        buf[start] = 0x80 | n
        this.pos = p
        return
      }
    }
    const size = Buffer.byteLength(s, 'utf8')
    this.#head(size, 0x80, 0xd0)
    this.need(size)
    this.pos += this.buf.write(s, this.pos, size, 'utf8')
  }
  /** Length of a string, list or map. */
  #head(n: number, tiny: number, base: number): void {
    this.need(5)
    const { buf } = this
    if (n < 16) buf[this.pos++] = tiny | n
    else if (n < 256) {
      buf[this.pos++] = base
      buf[this.pos++] = n
    } else if (n < 65536) {
      buf[this.pos++] = base + 1
      this.pos = buf.writeUInt16BE(n, this.pos)
    } else {
      buf[this.pos++] = base + 2
      this.pos = buf.writeUInt32BE(n, this.pos)
    }
  }
  list(n: number): void {
    this.#head(n, 0x90, 0xd4)
  }
  map(n: number): void {
    this.#head(n, 0xa0, 0xd8)
  }
  struct(tag: number, fields: number): void {
    this.need(2)
    this.buf[this.pos++] = 0xb0 | fields
    this.buf[this.pos++] = tag
  }
  binary(b: Uint8Array): void {
    const n = b.byteLength
    this.need(n + 5)
    if (n < 256) {
      this.buf[this.pos++] = 0xcc
      this.buf[this.pos++] = n
    } else if (n < 65536) {
      this.buf[this.pos++] = 0xcd
      this.pos = this.buf.writeUInt16BE(n, this.pos)
    } else {
      this.buf[this.pos++] = 0xce
      this.pos = this.buf.writeUInt32BE(n, this.pos)
    }
    this.buf.set(b, this.pos)
    this.pos += n
  }
  value(v: unknown): void {
    switch (typeof v) {
      case 'string':
        this.string(v)
        return
      case 'number':
        if (Number.isInteger(v)) this.int(v)
        else this.float(v)
        return
      case 'boolean':
        this.u8(v ? 0xc3 : 0xc2)
        return
      case 'bigint':
        this.int(v)
        return
      case 'undefined':
        this.u8(0xc0)
        return
    }
    if (v === null) this.u8(0xc0)
    else if (v instanceof Float) this.float(v.value)
    else if (Array.isArray(v)) {
      this.list(v.length)
      for (const x of v) this.value(x)
    } else if (v instanceof Map) {
      this.map(v.size)
      for (const [k, x] of v as Map<string, unknown>) {
        this.string(k)
        this.value(x)
      }
    } else if (v instanceof Structure) {
      this.struct(v.tag, v.fields.length)
      for (const x of v.fields) this.value(x)
    } else if (!this.#other?.(this, v as object)) this.#object(v as object)
  }
  #object(v: object): void {
    if (v instanceof CypherDate) {
      this.struct(0x44, 1)
      this.int(v.days)
    } else if (v instanceof DateTime) {
      const seconds = this.#utc ? v.epochSecond : v.epochSecond + v.offset
      this.struct(v.zone === undefined ? (this.#utc ? 0x49 : 0x46) : this.#utc ? 0x69 : 0x66, 3)
      this.int(seconds)
      this.int(v.nanosecond)
      if (v.zone === undefined) this.int(v.offset)
      else this.string(v.zone)
    } else if (v instanceof LocalDateTime) {
      this.struct(0x64, 2)
      this.int(v.days * 86400 + Math.floor(v.nanos / NANOS_PER_SECOND))
      this.int(v.nanos % NANOS_PER_SECOND)
    } else if (v instanceof Duration) {
      this.struct(0x45, 4)
      this.int(v.months)
      this.int(v.days)
      this.int(v.seconds)
      this.int(v.nanoseconds)
    } else if (v instanceof Point) {
      this.struct(v.z === undefined ? 0x58 : 0x59, v.z === undefined ? 3 : 4)
      this.int(v.srid)
      this.float(v.x)
      this.float(v.y)
      if (v.z !== undefined) this.float(v.z)
    } else if (v instanceof LocalTime) {
      this.struct(0x74, 1)
      this.int(v.nanos)
    } else if (v instanceof Time) {
      this.struct(0x54, 2)
      this.int(v.nanos)
      this.int(v.offset)
    } else if (v instanceof Vector) {
      if (this.#vectors) this.#vector(v)
      else this.value([...v.values].map((x) => (v.type.startsWith('F') ? mkFloat(x) : x)))
    } else if (v instanceof Uint8Array) this.binary(v)
    else throw new Neo4jError('Neo.ClientError.Request.Invalid', `Cannot send a value of type ${v.constructor?.name ?? typeof v}`, { gqlStatus: '08N06' })
  }
  #vector(v: Vector): void {
    const width = VECTOR_WIDTHS[v.type]
    const data = Buffer.allocUnsafe(v.values.length * width)
    let p = 0
    for (const x of v.values) {
      switch (v.type) {
        case 'FLOAT32': p = data.writeFloatBE(x, p); break
        case 'FLOAT64': p = data.writeDoubleBE(x, p); break
        case 'INTEGER8': p = data.writeInt8(x, p); break
        case 'INTEGER16': p = data.writeInt16BE(x, p); break
        case 'INTEGER32': p = data.writeInt32BE(x, p); break
        case 'INTEGER64': p = data.writeBigInt64BE(BigInt(x), p); break
      }
    }
    this.struct(0x56, 2)
    this.binary(Uint8Array.of(VECTOR_MARKERS[v.type]))
    this.binary(data)
  }
}

const badData = (what: string): Neo4jError => new Neo4jError('Neo.ClientError.Request.InvalidFormat', what, { gqlStatus: '22N56' })
/** Lists and maps nested deeper than this are refused, so that a message cannot exhaust the stack. */
const MAX_DEPTH = 500

export interface UnpackOptions {
  utc?: boolean
  /** Turns structures with these tags into values. Return `undefined` to use the usual meaning. */
  structure?: (tag: number, fields: unknown[]) => unknown
  /** How deep lists and maps may be nested. */
  depth?: number
}

/** Reads PackStream. Throws a {@link Neo4jError} when the data is cut off or malformed. */
export class Unpacker {
  readonly buf: Buffer
  pos: number
  readonly end: number
  readonly #structure: ((tag: number, fields: unknown[]) => unknown) | undefined
  readonly #deepest: number
  #depth = 0

  constructor(buf: Buffer, options: UnpackOptions = {}, pos = 0, end = buf.length) {
    this.buf = buf
    this.pos = pos
    this.end = end
    this.#structure = options.structure
    this.#deepest = options.depth ?? MAX_DEPTH
  }
  #take(n: number): number {
    const p = this.pos
    if (p + n > this.end) throw badData('Unexpected end of data')
    this.pos = p + n
    return p
  }
  u8(): number {
    return this.buf[this.#take(1)]!
  }
  varint(): number {
    let v = 0, scale = 1
    for (let i = 0; i < 9; i++) {
      const b = this.u8()
      v += (b & 0x7f) * scale
      if (b < 0x80) return v
      scale *= 128
    }
    throw badData('Number is too long')
  }
  /** A structure at the top level, such as a message. */
  message(): Structure {
    const m = this.u8()
    if (m >> 4 !== 0xb) throw badData('Expected a structure')
    return this.#fields(m & 15)
  }
  #fields(n: number): Structure {
    const tag = this.u8()
    const fields = new Array<unknown>(n)
    for (let i = 0; i < n; i++) fields[i] = this.value()
    return new Structure(tag, fields)
  }
  #text(n: number): string {
    const p = this.#take(n)
    const { buf } = this
    if (n < 16) {
      let s = ''
      for (let i = p; i < p + n; i++) {
        const c = buf[i]!
        if (c > 127) return buf.toString('utf8', p, p + n)
        s += String.fromCharCode(c)
      }
      return s
    }
    return buf.toString('utf8', p, p + n)
  }
  #list(n: number): unknown[] {
    if (n > this.end - this.pos) throw badData('List is longer than the data')
    this.#enter()
    const out = new Array<unknown>(n)
    for (let i = 0; i < n; i++) out[i] = this.value()
    this.#depth--
    return out
  }
  #map(n: number): Map<string, unknown> {
    this.#enter()
    const out = new Map<string, unknown>()
    for (let i = 0; i < n; i++) {
      const k = this.value()
      if (typeof k !== 'string') throw badData('Map key is not a string')
      if (out.has(k)) throw badData(`Duplicate map key \`${k}\``)
      out.set(k, this.value())
    }
    this.#depth--
    return out
  }
  #enter(): void {
    if (++this.#depth > this.#deepest) throw badData(`Value is nested deeper than ${this.#deepest} levels`)
  }
  value(): unknown {
    const m = this.u8()
    if (m < 0x80) return m
    if (m >= 0xf0) return m - 256
    if (m < 0x90) return this.#text(m & 15)
    if (m < 0xa0) return this.#list(m & 15)
    if (m < 0xb0) return this.#map(m & 15)
    if (m < 0xc0) {
      this.#enter()
      const { tag, fields } = this.#fields(m & 15)
      this.#depth--
      const own = this.#structure?.(tag, fields)
      return own === undefined ? standard(tag, fields) : own
    }
    const { buf } = this
    switch (m) {
      case 0xc0: return null
      case 0xc1: return mkFloat(buf.readDoubleBE(this.#take(8)))
      case 0xc2: return false
      case 0xc3: return true
      case 0xc8: return buf.readInt8(this.#take(1))
      case 0xc9: return buf.readInt16BE(this.#take(2))
      case 0xca: return buf.readInt32BE(this.#take(4))
      case 0xcb: {
        const p = this.#take(8)
        const high = buf.readInt32BE(p)
        if (high >= -0x200000 && high < 0x200000) {
          const v = high * 4294967296 + buf.readUInt32BE(p + 4)
          if (Number.isSafeInteger(v)) return v
        }
        return normInt(buf.readBigInt64BE(p))
      }
      case 0xcc: return this.#bytes(this.u8())
      case 0xcd: return this.#bytes(buf.readUInt16BE(this.#take(2)))
      case 0xce: return this.#bytes(buf.readUInt32BE(this.#take(4)))
      case 0xd0: return this.#text(this.u8())
      case 0xd1: return this.#text(buf.readUInt16BE(this.#take(2)))
      case 0xd2: return this.#text(buf.readUInt32BE(this.#take(4)))
      case 0xd4: return this.#list(this.u8())
      case 0xd5: return this.#list(buf.readUInt16BE(this.#take(2)))
      case 0xd6: return this.#list(buf.readUInt32BE(this.#take(4)))
      case 0xd8: return this.#map(this.u8())
      case 0xd9: return this.#map(buf.readUInt16BE(this.#take(2)))
      case 0xda: return this.#map(buf.readUInt32BE(this.#take(4)))
    }
    throw badData(`Unknown marker 0x${m.toString(16)}`)
  }
  #bytes(n: number): Uint8Array {
    const p = this.#take(n)
    return new Uint8Array(this.buf.subarray(p, p + n))
  }
}

/** Reads the types that a tag stands for, checking each field, since they may come from any client. */
function standard(tag: number, f: unknown[]): unknown {
  const want = (n: number): void => {
    if (f.length !== n) throw badData(`Structure 0x${tag.toString(16)} has ${f.length} fields instead of ${n}`)
  }
  const int = (i: number, min = -Number.MAX_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): number => {
    const v = f[i]
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw badData(`Field ${i + 1} of structure 0x${tag.toString(16)} is not valid`)
    return v
  }
  const long = (i: number): number | bigint => {
    const v = f[i]
    return typeof v === 'bigint' ? v : int(i)
  }
  const real = (i: number): number => {
    const v = f[i]
    if (v instanceof Float) return v.value
    if (typeof v !== 'number') throw badData(`Field ${i + 1} of structure 0x${tag.toString(16)} is not a number`)
    return v
  }
  // Year 999,999,999 at both ends, as in Neo4j.
  const SECONDS = 31556889864403199, DAYS = 365241780471
  switch (tag) {
    case 0x44:
      want(1)
      return new CypherDate(int(0, -DAYS, DAYS))
    case 0x54:
      want(2)
      return new Time(int(0, 0, NANOS_PER_DAY - 1), int(1, -64800, 64800))
    case 0x74:
      want(1)
      return new LocalTime(int(0, 0, NANOS_PER_DAY - 1))
    case 0x64: {
      want(2)
      const s = int(0, -SECONDS, SECONDS)
      const days = Math.floor(s / 86400)
      return new LocalDateTime(days, (s - days * 86400) * NANOS_PER_SECOND + int(1, 0, NANOS_PER_SECOND - 1))
    }
    case 0x49:
    case 0x46: {
      want(3)
      const offset = int(2, -64800, 64800)
      return dateTimeFromEpoch(int(0, -SECONDS, SECONDS) - (tag === 0x46 ? offset : 0), int(1, 0, NANOS_PER_SECOND - 1), { offset })
    }
    case 0x69:
    case 0x66: {
      want(3)
      const name = f[2]
      if (typeof name !== 'string') throw badData('Time zone name is not a string')
      const s = int(0, -SECONDS, SECONDS), nano = int(1, 0, NANOS_PER_SECOND - 1)
      const at = dateTimeFromEpoch(s, nano, { name })
      // The old form counts local seconds: find the instant that reads as this local time.
      return tag === 0x69 ? at : dateTimeFromEpoch(s - dateTimeFromEpoch(s - at.offset, nano, { name }).offset, nano, { name })
    }
    case 0x45:
      want(4)
      return new Duration(long(0), long(1), long(2), int(3))
    case 0x58:
    case 0x59: {
      want(tag === 0x58 ? 3 : 4)
      const srid = int(0)
      if (!isKnownSrid(srid)) throw badData(`Unknown coordinate reference system code: ${srid}`)
      return new Point(srid, real(1), real(2), tag === 0x58 ? undefined : real(3))
    }
    case 0x56: {
      want(2)
      const [marker, data] = f
      if (!(marker instanceof Uint8Array) || !(data instanceof Uint8Array) || marker.length !== 1) throw badData('Vector is not valid')
      const type = (Object.keys(VECTOR_MARKERS) as VectorType[]).find((t) => VECTOR_MARKERS[t] === marker[0])
      if (!type || data.length % VECTOR_WIDTHS[type] !== 0) throw badData('Vector is not valid')
      const n = data.length / VECTOR_WIDTHS[type]
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
      if (type === 'FLOAT32') {
        const out = new Float32Array(n)
        for (let i = 0; i < n; i++) out[i] = view.getFloat32(i * 4)
        return new Vector(type, out)
      }
      const out = new Array<number>(n)
      for (let i = 0; i < n; i++) {
        out[i] = type === 'FLOAT64' ? view.getFloat64(i * 8) : type === 'INTEGER8' ? view.getInt8(i) : type === 'INTEGER16' ? view.getInt16(i * 2) : type === 'INTEGER32' ? view.getInt32(i * 4) : Number(view.getBigInt64(i * 8))
      }
      return new Vector(type, out)
    }
  }
  return new Structure(tag, f)
}
