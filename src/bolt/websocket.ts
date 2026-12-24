import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { Duplex } from 'node:stream'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/** Accepts the upgrade of a browser and returns the bytes it sends, or `null` when the request is not valid. */
export function acceptWebSocket(req: IncomingMessage, socket: Duplex, head: Buffer, maxMessageBytes: number): Duplex | null {
  const key = req.headers['sec-websocket-key']
  if (req.headers.upgrade?.toLowerCase() !== 'websocket' || typeof key !== 'string' || req.headers['sec-websocket-version'] !== '13') {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    return null
  }
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash('sha1').update(key + GUID).digest('base64')}\r\n\r\n`)
  return new WebSocketStream(socket, head, maxMessageBytes)
}

/** Bytes inside the binary frames of a WebSocket. */
class WebSocketStream extends Duplex {
  readonly #socket: Duplex
  readonly #limit: number
  #rest: Buffer

  constructor(socket: Duplex, head: Buffer, limit: number) {
    super()
    this.#socket = socket
    this.#limit = limit
    this.#rest = head
    socket.on('data', (d: Buffer) => {
      this.#rest = this.#rest.length === 0 ? d : Buffer.concat([this.#rest, d])
      this.#parse()
    })
    socket.on('drain', () => this.emit('drain'))
    socket.on('error', (e) => this.destroy(e))
    socket.on('close', () => this.destroy())
    if (head.length > 0) setImmediate(() => this.#parse())
  }
  #parse(): void {
    for (;;) {
      const b = this.#rest
      if (b.length < 6) return
      const op = b[0]! & 15
      let n = b[1]! & 127, p = 2
      // Clients must mask what they send.
      if ((b[1]! & 128) === 0) return this.#fail(1002)
      if (n === 126) {
        if (b.length < 8) return
        n = b.readUInt16BE(2)
        p = 4
      } else if (n === 127) {
        if (b.length < 14) return
        n = Number(b.readBigUInt64BE(2))
        p = 10
      }
      if (n > this.#limit) return this.#fail(1009)
      if (b.length < p + 4 + n) return
      const mask = b.subarray(p, p + 4)
      const data = Buffer.from(b.subarray(p + 4, p + 4 + n))
      for (let i = 0; i < n; i++) data[i]! ^= mask[i & 3]!
      this.#rest = b.subarray(p + 4 + n)
      if (op === 8) return this.#fail(1000)
      if (op === 9) this.#socket.write(frame(10, data))
      else if (op === 1) return this.#fail(1003)
      else if (op !== 10 && !this.push(data)) this.#socket.pause()
    }
  }
  #fail(code: number): void {
    const reason = Buffer.alloc(2)
    reason.writeUInt16BE(code)
    this.#socket.end(frame(8, reason))
    this.push(null)
  }
  override _read(): void {
    this.#socket.resume()
  }
  override _write(chunk: Buffer, _: BufferEncoding, done: (e?: Error | null) => void): void {
    if (this.#socket.write(frame(2, chunk))) done()
    else this.#socket.once('drain', () => done())
  }
  override _final(done: (e?: Error | null) => void): void {
    const reason = Buffer.alloc(2)
    reason.writeUInt16BE(1000)
    this.#socket.end(frame(8, reason), () => done())
  }
  override _destroy(e: Error | null, done: (e: Error | null) => void): void {
    this.#socket.destroy()
    done(e)
  }
}

function frame(op: number, data: Buffer): Buffer {
  const n = data.length
  const head = n < 126 ? Buffer.from([0x80 | op, n]) : Buffer.alloc(n < 65536 ? 4 : 10)
  if (n >= 126) {
    head[0] = 0x80 | op
    head[1] = n < 65536 ? 126 : 127
    if (n < 65536) head.writeUInt16BE(n, 2)
    else head.writeBigUInt64BE(BigInt(n), 2)
  }
  return Buffer.concat([head, data])
}
