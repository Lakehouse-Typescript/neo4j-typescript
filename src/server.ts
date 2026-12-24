/**
 * Serves a graph database over Bolt and HTTP, the way Neo4j does, so its drivers and tools can use it.
 *
 * @module
 */
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import tls from 'node:tls'
import { BoltConnection } from './bolt/connection.ts'
import { acceptWebSocket } from './bolt/websocket.ts'
import { type DatabaseOptions, type EmbeddedDatabase, openDatabase } from './database.ts'
import { Neo4jError } from './errors.ts'
import { HttpApi, originAllowed } from './http/api.ts'
import { Core, SYSTEM } from './server/core.ts'
import { Users } from './server/users.ts'

export interface ServerOptions extends DatabaseOptions {
  /** Serves this open database instead of opening one. It stays open when the server closes. */
  database?: EmbeddedDatabase
  /** Address to listen on. Default `127.0.0.1`, which only this machine can reach. `0.0.0.0` for all. */
  host?: string
  /** Default 7687. `0` takes any free port. */
  boltPort?: number
  /** Default 7474. `0` takes any free port, `false` turns HTTP off. */
  httpPort?: number | false
  /**
   * The user that exists at the first start. Default `neo4j` with the password `neo4j`, which has to be changed
   * before the first query. Later starts keep the users in `auth.json` and ignore this. `false` lets everyone in.
   */
  auth?: false | { username?: string; password: string }
  /** Certificate and key in PEM form. Clients then have to use `bolt+s`, `neo4j+s` or `https`. */
  tls?: { cert: string | Buffer; key: string | Buffer }
  /** Host and port that drivers are told to use, for example behind a proxy. Default: the address of the server. */
  advertisedAddress?: string
  /**
   * Origins of web pages that may use the server, such as `https://app.example.com`. Default: all with
   * authentication, only pages from this machine without.
   */
  allowedOrigins?: '*' | readonly string[]
  /** Largest request, in bytes. Default 256 MB. */
  maxMessageBytes?: number
}

/** A running server. Made by {@link startServer}. */
export class Server implements AsyncDisposable {
  readonly database: EmbeddedDatabase
  /** Address for drivers, such as `bolt://127.0.0.1:7687`. */
  readonly boltUrl: string
  /** Address of the HTTP API, or `null` when it is off. */
  readonly httpUrl: string | null
  readonly #stop: () => Promise<void>
  readonly #core: Core
  #closing: Promise<void> | null = null

  /** @internal */
  constructor(database: EmbeddedDatabase, core: Core, boltUrl: string, httpUrl: string | null, stop: () => Promise<void>) {
    this.database = database
    this.#core = core
    this.boltUrl = boltUrl
    this.httpUrl = httpUrl
    this.#stop = stop
  }
  /** Number of open Bolt connections. */
  get connections(): number {
    return this.#core.connections.size
  }
  /** Sets the password of a user, and adds the user if needed. */
  async setPassword(username: string, password: string): Promise<void> {
    if (!this.#core.users) throw new Neo4jError('Neo.ClientError.Statement.ArgumentError', 'Authentication is turned off, so there are no users.', { gqlStatus: '22N11' })
    await this.#core.users.setPassword(username, password)
  }
  /** Closes all connections, and the database unless it was passed in. */
  close(): Promise<void> {
    return (this.#closing ??= this.#stop())
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }
}

/**
 * Starts a server that Neo4j drivers, `cypher-shell` and the Neo4j Browser can connect to.
 *
 * @example
 * const server = await startServer({ path: './data', auth: { password: 'a-long-password' } })
 * console.log(server.boltUrl) // bolt://127.0.0.1:7687
 */
export async function startServer(options: ServerOptions = {}): Promise<Server> {
  const { host = '127.0.0.1', boltPort = 7687, httpPort = 7474, maxMessageBytes = 256 << 20 } = options
  const log = options.log ?? ((level: string, message: string) => void (level === 'error' && console.error(`neo4j-typescript: ${message}`)))
  const database = options.database ?? (await openDatabase({ ...options, readers: options.readers ?? 'auto', log }))
  const undo: (() => Promise<unknown> | unknown)[] = options.database ? [] : [() => database.close()]
  try {
    const users = options.auth === false ? null : await Users.open(database.path === null ? null : join(database.path, 'auth.json'), {
      username: options.auth?.username ?? 'neo4j', password: checked(options.auth?.password), changeRequired: options.auth === undefined,
    })
    const { engine } = database
    const core = new Core(engine, users, { log, timeout: options.timeout, maxMessageBytes })
    const secure = options.tls ? { cert: options.tls.cert, key: options.tls.key, minVersion: 'TLSv1.2' as const } : null
    const origins = options.allowedOrigins ?? (users ? '*' : [])

    const bolt = net.createServer({ noDelay: true, keepAlive: true })
    // Browsers and tools may speak HTTP to the Bolt port: to open a WebSocket, or to find out what is there.
    const api = new HttpApi(core, { bolt: () => advertised(), secure: secure !== null, allowedOrigins: origins })
    const web = http.createServer((req, res) => api.handle(req, res))
    web.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
      const { origin } = req.headers
      if (origins !== '*' && origin !== undefined && !originAllowed(origin, origins)) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
        return
      }
      const stream = acceptWebSocket(req, socket, head, maxMessageBytes)
      if (stream) connect(stream, req.socket)
    })
    const sockets = new Set<net.Socket>()
    const track = (s: net.Socket): void => {
      sockets.add(s)
      s.on('close', () => sockets.delete(s))
    }
    const addressOf = (s: net.Socket, side: 'remote' | 'local'): string => {
      const [address, port] = side === 'remote' ? [s.remoteAddress, s.remotePort] : [s.localAddress, s.localPort]
      const plain = (address ?? '').replace(/^::ffff:/, '')
      return `${plain.includes(':') ? `[${plain}]` : plain}:${port ?? ''}`
    }
    const connect = (stream: Duplex, socket: net.Socket): void => {
      new BoltConnection(core, stream, { clientAddress: addressOf(socket, 'remote'), serverAddress: addressOf(socket, 'local'), advertised: advertised() })
    }
    /** Looks at the first bytes to tell Bolt from HTTP. */
    const accept = (stream: Duplex, socket: net.Socket): void => {
      stream.on('error', () => {})
      const waiting = setTimeout(() => stream.destroy(), 30_000)
      stream.once('close', () => clearTimeout(waiting))
      stream.once('data', (d: Buffer) => {
        clearTimeout(waiting)
        stream.pause()
        stream.unshift(d)
        if (d.length >= 3 && d.toString('latin1', 0, 3) === 'GET') web.emit('connection', stream)
        else connect(stream, socket)
        stream.resume()
      })
    }
    if (secure) {
      const wrap = tls.createServer({ ...secure, noDelay: true }, (s) => accept(s, s))
      wrap.on('tlsClientError', () => {})
      bolt.on('connection', (s) => {
        track(s)
        wrap.emit('connection', s)
      })
    } else {
      bolt.on('connection', (s) => {
        track(s)
        accept(s, s)
      })
    }
    const boltAt = await listen(bolt, host, boltPort, 'Bolt')
    const alive = setInterval(() => {
      for (const c of core.connections.values()) (c as BoltConnection).keepAlive()
    }, 15_000)
    alive.unref()
    undo.push(async () => {
      clearInterval(alive)
      api.close()
      const closed = new Promise((r) => bolt.close(r))
      for (const c of [...core.connections.values()]) c.close()
      // Give the last replies a moment to leave.
      const late = setTimeout(() => sockets.forEach((s) => s.destroy()), 500)
      await closed
      clearTimeout(late)
    })
    const name = net.isIPv6(host) ? `[${host}]` : host
    // Nobody can connect to the address that stands for all addresses.
    const reachable = host === '0.0.0.0' || host === '::' ? 'localhost' : name
    const advertised = (): string => options.advertisedAddress ?? `${reachable}:${boltAt}`

    let httpUrl: string | null = null
    if (httpPort !== false) {
      const site = secure ? https.createServer({ ...secure }, (req, res) => api.handle(req, res)) : http.createServer((req, res) => api.handle(req, res))
      const httpAt = await listen(site, host, httpPort, 'HTTP')
      httpUrl = `${secure ? 'https' : 'http'}://${reachable}:${httpAt}`
      undo.push(async () => {
        const closed = new Promise((r) => site.close(r))
        site.closeIdleConnections()
        const late = setTimeout(() => site.closeAllConnections(), 500)
        await closed
        clearTimeout(late)
      })
    }

    const before = { admin: engine.admin, command: engine.adminCommand }
    const started = new Date()
    engine.admin = {
      ...engine.admin,
      databases: () => {
        const common = { aliases: [], access: 'read-write', address: advertised(), role: 'primary', writer: true, requestedStatus: 'online', currentStatus: 'online', statusMessage: '', constituents: [], started, currentPrimariesCount: 1, currentSecondariesCount: 0 }
        return [{ ...common, name: engine.name, type: 'standard', default: true, home: true }, { ...common, name: SYSTEM, type: 'system', default: false, home: false }]
      },
      users: () => users?.list() ?? [],
      settings: () => settings(options, { host, boltAt, advertised: advertised(), secure: secure !== null, auth: users !== null }),
      connections: () => [...core.connections.values()].map((c) => ({ connectionId: c.id, connectTime: c.connectTime.toISOString(), connector: c.connector, username: c.user, userAgent: c.userAgent, serverAddress: c.serverAddress, clientAddress: c.clientAddress })),
      killConnection: (id) => {
        const c = core.connections.get(id)
        if (!c) return null
        setImmediate(() => c.close())
        return c.user
      },
      address: advertised,
    }
    if (users) engine.adminCommand = (c, ctx) => users.command(c, ctx)
    undo.push(() => {
      engine.admin = before.admin
      engine.adminCommand = before.command
    })
    const boltUrl = `bolt${secure ? '+s' : ''}://${reachable}:${boltAt}`
    log('info', `Bolt enabled on ${boltUrl}${httpUrl ? `, HTTP on ${httpUrl}` : ''}`)
    return new Server(database, core, boltUrl, httpUrl, async () => {
      for (const f of undo.reverse()) await f()
    })
  } catch (e) {
    for (const f of undo.reverse()) await f()
    throw e
  }
}

function checked(password: string | undefined): string {
  if (password === undefined) return 'neo4j'
  if (password.length < 8) throw new Neo4jError('Neo.ClientError.Statement.ArgumentError', 'A password must be at least 8 characters.', { gqlStatus: '22N05' })
  return password
}

function listen(server: net.Server, host: string, port: number, what: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) => {
      reject(e.code === 'EADDRINUSE' ? new Neo4jError('Neo.ClientError.General.InvalidArguments', `The ${what} port ${port} is in use. Another server may be running; choose another port, or 0 for any free one.`, { cause: e }) : e)
    })
    server.listen(port, host, () => {
      server.removeAllListeners('error')
      server.on('error', () => {})
      resolve((server.address() as net.AddressInfo).port)
    })
  })
}

function settings(o: ServerOptions, at: { host: string; boltAt: number; advertised: string; secure: boolean; auth: boolean }): { name: string; value: string; description: string }[] {
  return [
    ['db.logs.query.enabled', 'OFF', 'Log executed queries.'],
    ['db.tx_log.rotation.size', `${(o.checkpointBytes ?? 64 << 20) / (1 << 20)}.00MiB`, 'Size of the log at which a new snapshot is written.'],
    ['db.transaction.timeout', o.timeout === undefined ? '0s' : `${o.timeout / 1000}s`, 'The maximum time a transaction may take.'],
    ['dbms.security.auth_enabled', String(at.auth), 'Enable auth requirement to access Neo4j.'],
    ['initial.dbms.default_database', o.database?.name ?? o.name ?? 'neo4j', 'Name of the default database.'],
    ['server.bolt.advertised_address', at.advertised, 'Advertised address for this connector.'],
    ['server.bolt.enabled', 'true', 'Enable the Bolt connector.'],
    ['server.bolt.listen_address', `${at.host}:${at.boltAt}`, 'Address the connector should bind to.'],
    ['server.bolt.tls_level', at.secure ? 'REQUIRED' : 'DISABLED', 'Encryption level to require this connector to use.'],
    ['server.directories.data', o.path ?? '', 'Path of the data directory.'],
    ['server.directories.import', o.importDir ?? '', 'Sets the root directory for file URLs used with the Cypher LOAD CSV clause.'],
    ['server.http.enabled', String(o.httpPort !== false), 'Enable the HTTP connector.'],
  ].map(([name, value, description]) => ({ name: name!, value: value!, description: description! }))
}
