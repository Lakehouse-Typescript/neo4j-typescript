import net from 'node:net'
import tls from 'node:tls'
import { chunked, ChunkReader, MSG, PREAMBLE } from '../bolt/messages.ts'
import { Packer, type Structure, Unpacker } from '../bolt/packstream.ts'
import { type GqlCause, Neo4jError } from '../errors.ts'

export type Meta = ReadonlyMap<string, unknown>

export interface Address {
  host: string
  port: number
}
export interface ConnectionOptions {
  auth: { username: string; password: string } | null
  /** `null` for a connection that is not encrypted. */
  tls: tls.ConnectionOptions | null
  userAgent: string
  connectTimeoutMs: number
}
interface Pending {
  record: ((values: unknown[]) => void) | null
  resolve(meta: Meta): void
  reject(e: unknown): void
}

export const unavailable = (message: string, cause?: unknown): Neo4jError => new Neo4jError('ServiceUnavailable', message, { gqlStatus: '08N01', cause })
/** The newest version of each form this client speaks: range, minor, major. */
const PROPOSALS = Buffer.from([0, 0, 0, 6, 0, 8, 8, 5, 0, 1, 4, 4, 0, 0, 0, 0])

/** One Bolt connection. Requests can be sent before earlier ones are answered. */
export class Connection {
  readonly address: Address
  readonly #socket: net.Socket
  readonly #waiting: Pending[] = []
  readonly #reader = new ChunkReader((d) => this.#message(d), Infinity)
  #packer = new Packer()
  #major = 0
  #minor = 0
  /** Set after an error until the next RESET. The server ignores everything in between. */
  #failure: Neo4jError | null = null
  closed: Error | null = null
  onClose: (() => void) | null = null
  server = ''
  idleSince = 0

  private constructor(address: Address, socket: net.Socket) {
    this.address = address
    this.#socket = socket
  }

  static async open(address: Address, options: ConnectionOptions): Promise<Connection> {
    const where = `${address.host}:${address.port}`
    const socket = options.tls
      ? tls.connect({ host: address.host, port: address.port, ...(net.isIP(address.host) ? {} : { servername: address.host }), ...options.tls })
      : net.connect({ host: address.host, port: address.port })
    socket.setNoDelay(true)
    socket.setKeepAlive(true, 60_000)
    const self = new Connection(address, socket)
    const timer = setTimeout(() => socket.destroy(new Error(`no answer within ${options.connectTimeoutMs} ms`)), options.connectTimeoutMs)
    try {
      const rest = await new Promise<Buffer>((resolve, reject) => {
        let got: Buffer = Buffer.alloc(0)
        const fail = (e?: Error): void => reject(unavailable(`Cannot connect to ${where}: ${e ? explain(e) : 'the server closed the connection'}`, e))
        socket.once('error', fail)
        socket.once('close', () => fail())
        socket.once(options.tls ? 'secureConnect' : 'connect', () => socket.write(Buffer.concat([PREAMBLE, PROPOSALS])))
        socket.on('data', function read(d: Buffer) {
          got = Buffer.concat([got, d])
          if (got.length < 4) return
          socket.off('data', read)
          socket.off('error', fail)
          resolve(got)
        })
      })
      if (rest.toString('latin1', 0, 4) === 'HTTP') throw unavailable(`${where} speaks HTTP. The Bolt port is another one, usually 7687.`)
      self.#major = rest[3]!
      self.#minor = rest[2]!
      if (self.#major === 0) throw unavailable(`The server at ${where} speaks no version of Bolt that this client knows (4.3 to 6.0).`)
      self.#packer = new Packer(4096, { utc: true, vectors: self.#major >= 6 })
      socket.on('error', (e) => self.#lost(e))
      socket.on('close', () => self.#lost(null))
      socket.on('timeout', () => socket.destroy(new Error('the server has stopped answering')))
      socket.on('data', (d: Buffer) => {
        try {
          self.#reader.push(d)
        } catch (e) {
          socket.destroy(e as Error)
        }
      })
      if (rest.length > 4) self.#reader.push(rest.subarray(4))
      await self.#hello(options)
      return self
    } catch (e) {
      socket.destroy()
      throw e
    } finally {
      clearTimeout(timer)
    }
  }
  get protocol(): string {
    return `${this.#major}.${this.#minor}`
  }
  #atLeast(major: number, minor: number): boolean {
    return this.#major > major || (this.#major === major && this.#minor >= minor)
  }
  async #hello({ auth, userAgent }: ConnectionOptions): Promise<void> {
    const token = auth ? { scheme: 'basic', principal: auth.username, credentials: auth.password } : { scheme: 'none' }
    const separate = this.#atLeast(5, 1)
    const hello = this.request(MSG.HELLO, [toMap({
      user_agent: userAgent, ...(this.#atLeast(5, 3) ? { bolt_agent: toMap({ product: userAgent, platform: process.platform, language: `Node.js/${process.version.slice(1)}` }) } : {}),
      ...(this.#major === 4 ? { patch_bolt: ['utc'] } : {}), ...(separate ? {} : token),
    })])
    const logon = separate ? this.request(MSG.LOGON, [toMap(token)]) : null
    logon?.catch(() => {})
    const meta = await hello
    await logon
    this.server = String(meta.get('server') ?? '')
    if (this.#major === 4 && !(Array.isArray(meta.get('patch_bolt')) && (meta.get('patch_bolt') as unknown[]).includes('utc'))) this.#packer = new Packer(4096, { utc: false, vectors: false })
    const seconds = (meta.get('hints') as Meta | undefined)?.get('connection.recv_timeout_seconds')
    if (typeof seconds === 'number' && seconds > 0) this.#patience = seconds * 1000
  }
  #patience = 0

  /** Sends one message. `record` receives the rows that come before the answer. */
  request(tag: number, fields: readonly unknown[], record: ((values: unknown[]) => void) | null = null): Promise<Meta> {
    if (this.closed) return Promise.reject(this.closed)
    const p = this.#packer
    p.reset()
    p.struct(tag, fields.length)
    for (const f of fields) p.value(f)
    return new Promise((resolve, reject) => {
      if (this.#waiting.length === 0 && this.#patience > 0) this.#socket.setTimeout(this.#patience)
      this.#waiting.push({ record, resolve, reject })
      this.#socket.write(chunked(p.bytes()))
    })
  }
  /** Stops what runs on the connection, and makes it usable again after an error. */
  async reset(): Promise<void> {
    await this.request(MSG.RESET, [])
    this.#failure = null
  }
  get failed(): boolean {
    return this.#failure !== null
  }
  #message(data: Buffer): void {
    let m: Structure
    try {
      m = new Unpacker(data).message()
    } catch (e) {
      this.#socket.destroy(e as Error)
      return
    }
    const w = this.#waiting[0]
    if (!w) {
      this.#socket.destroy(new Error('the server sent an answer that nobody asked for'))
      return
    }
    if (m.tag === MSG.RECORD) {
      w.record?.(m.fields[0] as unknown[])
      return
    }
    this.#waiting.shift()
    if (this.#waiting.length === 0) this.#socket.setTimeout(0)
    if (m.tag === MSG.SUCCESS) w.resolve(m.fields[0] as Meta)
    else if (m.tag === MSG.FAILURE) {
      this.#failure = errorOf(m.fields[0] as Meta)
      w.reject(this.#failure)
    } else w.reject(this.#failure ?? new Neo4jError('Neo.ClientError.Transaction.Terminated', 'The request was stopped by a reset of the connection.', { gqlStatus: '25N05' }))
  }
  #lost(e: Error | null): void {
    if (this.closed) return
    this.closed = unavailable(`The connection to ${this.address.host}:${this.address.port} was lost${e ? `: ${explain(e)}` : ''}`, e ?? undefined)
    for (const w of this.#waiting.splice(0)) w.reject(this.closed)
    this.onClose?.()
  }
  /** Whether the open connection keeps the process running. */
  hold(yes: boolean): void {
    if (yes) this.#socket.ref()
    else this.#socket.unref()
  }
  close(): void {
    if (this.closed) return
    this.closed = new Neo4jError('Neo.ClientError.Request.Invalid', 'The connection was closed.', { gqlStatus: '08N01' })
    for (const w of this.#waiting.splice(0)) w.reject(this.closed)
    this.#packer.reset()
    this.#packer.struct(MSG.GOODBYE, 0)
    this.#socket.setTimeout(0)
    this.#socket.end(chunked(this.#packer.bytes()))
    const t = setTimeout(() => this.#socket.destroy(), 1000)
    t.unref()
    this.#socket.once('close', () => clearTimeout(t))
    this.onClose?.()
  }
}

export function toMap(o: object): Map<string, unknown> {
  return new Map(Object.entries(o).filter(([, v]) => v !== undefined))
}
/** Reads the messages of all addresses that were tried. */
function explain(e: Error): string {
  if (e instanceof AggregateError) return e.errors.map((x) => (x as Error).message).join('; ')
  return e.message
}

/** Codes that older servers used for what is no longer worth a retry. */
const RENAMED: Record<string, string> = {
  'Neo.TransientError.Transaction.Terminated': 'Neo.ClientError.Transaction.Terminated', 'Neo.TransientError.Transaction.LockClientStopped': 'Neo.ClientError.Transaction.LockClientStopped',
}
function errorOf(m: Meta): Neo4jError {
  const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
  const cause = m.get('cause') as Meta | undefined
  const gqlCause: GqlCause | undefined = cause ? { gqlStatus: text(cause.get('gql_status')) ?? '50N42', description: text(cause.get('description')) ?? '', message: text(cause.get('message')) ?? '' } : undefined
  const code = text(m.get('neo4j_code')) ?? text(m.get('code')) ?? 'Neo.DatabaseError.General.UnknownError'
  const at = (m.get('diagnostic_record') as Meta | undefined)?.get('_position') as Meta | undefined
  const position = at instanceof Map ? { offset: Number(at.get('offset')), line: Number(at.get('line')), column: Number(at.get('column')) } : undefined
  return new Neo4jError(RENAMED[code] ?? code, text(m.get('message')) ?? 'Unknown error', {
    ...(m.has('gql_status') ? { gqlStatus: text(m.get('gql_status'))! } : {}), ...(m.has('description') ? { description: text(m.get('description'))! } : {}), ...(gqlCause ? { gqlCause } : {}), ...(position ? { position } : {}),
  })
}
