import { Neo4jError } from '../errors.ts'
import { type Address, Connection, type ConnectionOptions } from './connection.ts'

interface Waiter {
  resolve(c: Connection): void
  reject(e: unknown): void
}
/** Connections unused for this long are checked before use. */
const CHECK_AFTER_MS = 30_000

/** Connections to one server. */
export class Pool {
  readonly address: Address
  readonly #options: ConnectionOptions & { maxConnections: number; acquireTimeoutMs: number; idleMs: number }
  readonly #idle: Connection[] = []
  readonly #all = new Set<Connection>()
  /** Connections being opened. */
  #opening = 0
  #waiters: Waiter[] = []
  #closed = false

  constructor(address: Address, options: ConnectionOptions & { maxConnections: number; acquireTimeoutMs: number; idleMs: number }) {
    this.address = address
    this.#options = options
  }
  get size(): number {
    return this.#all.size
  }

  async acquire(signal?: AbortSignal): Promise<Connection> {
    signal?.throwIfAborted()
    for (;;) {
      if (this.#closed) throw new Neo4jError('Neo.ClientError.Request.Invalid', 'The client is closed.', { gqlStatus: '08N01' })
      const c = this.#idle.pop()
      if (c) {
        c.hold(true)
        if (Date.now() - c.idleSince > CHECK_AFTER_MS) {
          try {
            await c.reset()
          } catch {
            c.close()
            continue
          }
        }
        if (c.closed) continue
        return c
      }
      if (this.#all.size + this.#opening < this.#options.maxConnections) return await this.#open()
      return await this.#wait(signal)
    }
  }
  async #open(): Promise<Connection> {
    this.#opening++
    try {
      const c = await Connection.open(this.address, this.#options)
      if (this.#closed) {
        c.close()
        throw new Neo4jError('Neo.ClientError.Request.Invalid', 'The client is closed.', { gqlStatus: '08N01' })
      }
      this.#all.add(c)
      c.onClose = () => this.#gone(c)
      return c
    } catch (e) {
      // Someone who waits for a connection may have more luck, or should hear about it.
      const next = this.#waiters.shift()
      if (next) this.#open().then(next.resolve, next.reject)
      throw e
    } finally {
      this.#opening--
    }
  }
  #wait(signal: AbortSignal | undefined): Promise<Connection> {
    return new Promise((resolve, reject) => {
      const end = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', stop)
        this.#waiters = this.#waiters.filter((w) => w !== me)
      }
      const me: Waiter = {
        resolve: (c) => (end(), resolve(c)),
        reject: (e) => (end(), reject(e)),
      }
      const stop = (): void => me.reject(signal!.reason)
      const timer = setTimeout(() => me.reject(new Neo4jError('ConnectionAcquisitionTimeout', `All ${this.#options.maxConnections} connections to ${this.address.host}:${this.address.port} were in use for ${this.#options.acquireTimeoutMs} ms. End transactions and leave streams, or raise maxConnections.`, { gqlStatus: '08N01' })), this.#options.acquireTimeoutMs)
      signal?.addEventListener('abort', stop, { once: true })
      this.#waiters.push(me)
    })
  }
  /** Takes a connection back. After an error it is reset first. */
  async release(c: Connection): Promise<void> {
    if (c.closed) return
    if (c.failed) {
      try {
        await c.reset()
      } catch {
        c.close()
        return
      }
    }
    if (this.#closed || c.closed) {
      c.close()
      return
    }
    const next = this.#waiters.shift()
    if (next) {
      next.resolve(c)
      return
    }
    c.idleSince = Date.now()
    c.hold(false)
    this.#idle.push(c)
  }
  /** Closes what was not used for a while, the longest unused first. */
  sweep(): void {
    while (this.#idle.length > 0 && Date.now() - this.#idle[0]!.idleSince > this.#options.idleMs) this.#idle.shift()!.close()
  }
  #gone(c: Connection): void {
    this.#all.delete(c)
    const i = this.#idle.indexOf(c)
    if (i >= 0) this.#idle.splice(i, 1)
    if (this.#closed || this.#all.size + this.#opening >= this.#options.maxConnections) return
    const next = this.#waiters.shift()
    if (next) this.#open().then(next.resolve, next.reject)
  }
  close(): void {
    this.#closed = true
    const closed = new Neo4jError('Neo.ClientError.Request.Invalid', 'The client is closed.', { gqlStatus: '08N01' })
    for (const w of [...this.#waiters]) w.reject(closed)
    for (const c of [...this.#all]) c.close()
  }
}
