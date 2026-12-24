/** Tags of the Bolt messages. */
export const MSG = {
  HELLO: 0x01, GOODBYE: 0x02, RESET: 0x0f, RUN: 0x10, BEGIN: 0x11, COMMIT: 0x12, ROLLBACK: 0x13, DISCARD: 0x2f, PULL: 0x3f, TELEMETRY: 0x54, ROUTE: 0x66, LOGON: 0x6a, LOGOFF: 0x6b,
  SUCCESS: 0x70, RECORD: 0x71, IGNORED: 0x7e, FAILURE: 0x7f,
} as const
export const TAG = { NODE: 0x4e, RELATIONSHIP: 0x52, UNBOUND_RELATIONSHIP: 0x72, PATH: 0x50 } as const
export const PREAMBLE = Buffer.from([0x60, 0x60, 0xb0, 0x17])

/** Joins the chunks of messages. Feed it what arrives; it calls back with each complete message. */
export class ChunkReader {
  #rest: Buffer = Buffer.alloc(0)
  #parts: Buffer[] = []
  #size = 0
  readonly #message: (data: Buffer) => void
  /** Largest message that is accepted, in bytes. */
  limit: number

  constructor(message: (data: Buffer) => void, limit: number) {
    this.#message = message
    this.limit = limit
  }
  /** Throws a RangeError for a message above the limit. */
  push(data: Buffer): void {
    let buf = this.#rest.length === 0 ? data : Buffer.concat([this.#rest, data])
    let p = 0
    while (buf.length - p >= 2) {
      const n = buf.readUInt16BE(p)
      if (n === 0) {
        p += 2
        // Two zero bytes without a message before them keep the connection alive.
        if (this.#parts.length === 0) continue
        const message = this.#parts.length === 1 ? this.#parts[0]! : Buffer.concat(this.#parts, this.#size)
        this.#parts = []
        this.#size = 0
        this.#message(message)
        continue
      }
      if (this.#size + n > this.limit) throw new RangeError(`Message is larger than ${this.limit} bytes`)
      if (buf.length - p < 2 + n) break
      this.#parts.push(buf.subarray(p + 2, p + 2 + n))
      this.#size += n
      p += 2 + n
    }
    buf = p === 0 ? buf : buf.subarray(p)
    // A small piece must not keep the large buffer it came from.
    this.#rest = buf.length > 0 && buf.length < 4096 && buf.buffer.byteLength > 65536 ? Buffer.from(buf) : buf
  }
}

/** Splits one message into chunks. */
export function chunked(message: Buffer): Buffer {
  const chunks = Math.ceil(message.length / 65535)
  const out = Buffer.allocUnsafe(message.length + chunks * 2 + 2)
  let p = 0
  for (let i = 0; i < message.length; i += 65535) {
    const n = Math.min(65535, message.length - i)
    p = out.writeUInt16BE(n, p)
    p += message.copy(out, p, i, i + n)
  }
  out.writeUInt16BE(0, p)
  return out
}
