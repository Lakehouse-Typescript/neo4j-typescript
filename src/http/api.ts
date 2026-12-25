import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Notification } from '../cypher/exec.ts'
import type { Execution } from '../engine.ts'
import { Neo4jError } from '../errors.ts'
import { asNeo4jError, type Core, type CoreTransaction, COUNTERS, type RunRequest, SYSTEM } from '../server/core.ts'
import { rowsJson } from '../readers/format.ts'
import { planTree } from '../server/plans.ts'
import { Float } from '../values/int.ts'
import { dataJson, fromJson, parseJson, plainJson, typedJson } from './json.ts'

const TYPED = 'application/vnd.neo4j.query'
const IDLE_MS = 30_000
const FLUSH_AT = 64 << 10
const DEPRECATED = '{"code":"Neo.ClientNotification.Request.FeatureDeprecationWarning","severity":"WARNING","title":"This feature is deprecated and will be removed in future versions.","description":"HTTP API is deprecated. It is replaced by Query API."}'

export interface HttpOptions {
  /** Address of the Bolt server as clients should use it. */
  bolt: () => string
  secure: boolean
  /** Web pages from these origins may use the API. `*` for all. */
  allowedOrigins: '*' | readonly string[]
}
interface HeldTransaction {
  id: string
  user: string
  database: string
  tx: CoreTransaction
  timer: ReturnType<typeof setTimeout>
  busy: boolean
}

class HttpError extends Error {
  readonly status: number
  readonly error: Neo4jError
  readonly headers: Record<string, string>
  constructor(status: number, error: Neo4jError | string, headers: Record<string, string> = {}) {
    super(typeof error === 'string' ? error : error.message)
    this.status = status
    this.error = typeof error === 'string' ? new Neo4jError('Neo.ClientError.Request.Invalid', error, { gqlStatus: '08N06' }) : error
    this.headers = headers
  }
}
const errorJson = (e: Neo4jError): string => JSON.stringify({ code: e.code, message: e.message })

/** The Query API, the older transaction API and the discovery document. */
export class HttpApi {
  readonly #core: Core
  readonly #options: HttpOptions
  readonly #held = new Map<string, HeldTransaction>()

  constructor(core: Core, options: HttpOptions) {
    this.#core = core
    this.#options = options
  }
  /** Rolls back everything that clients left open. */
  close(): void {
    for (const h of [...this.#held.values()]) this.#release(h, true)
  }

  handle(req: IncomingMessage, res: ServerResponse): void {
    this.#route(req, res).catch((e: unknown) => {
      const failed = e instanceof HttpError ? e : new HttpError(statusOf(e), asNeo4jError(e, this.#core.log))
      if (res.headersSent) {
        res.destroy()
        return
      }
      // Let the response flush before closing a connection with an unread body.
      if (!req.complete) {
        res.setHeader('Connection', 'close')
        req.resume()
      }
      const legacy = /^\/db\/[^/]+\/tx/.test(req.url ?? '') && failed.status !== 401 && failed.status !== 405
      send(res, failed.status, legacy ? `{"results":[],"notifications":[${DEPRECATED}],"errors":[${errorJson(failed.error)}]}` : `{"errors":[${errorJson(failed.error)}]}`, failed.headers)
    })
  }

  async #route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.#checkOrigin(req, res)
    const path = (req.url ?? '/').split('?')[0]!
    const method = req.method ?? 'GET'
    if (method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE')
      res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] ?? 'content-type, authorization')
      send(res, 200, '')
      return
    }
    if (path === '/') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method Not Allowed')
      send(res, 200, this.#discovery(req), { Vary: 'Accept' })
      return
    }
    const parts = path.split('/').slice(1).map((p) => {
      try {
        return decodeURIComponent(p)
      } catch {
        throw new HttpError(400, 'Bad Request')
      }
    })
    const [db, name, ...rest] = parts
    const query = rest[0] === 'query' && rest[1] === 'v2'
    if (db !== 'db' || !name || (!query && rest[0] !== 'tx')) throw new HttpError(404, 'Not Found')
    const user = await this.#signIn(req)
    const tail = query ? rest.slice(2) : rest
    // Now: [] | ['tx'] | ['tx', id] | ['tx', id, 'commit'], and ['tx', 'commit'] for the older API.
    if (tail.length > 3 || (tail.length > 0 && tail[0] !== 'tx') || (tail.length === 3 && tail[2] !== 'commit')) throw new HttpError(404, 'Not Found')
    const commitNow = !query && tail[1] === 'commit'
    const [, id, last] = tail
    if (method !== 'POST' && !(method === 'DELETE' && id !== undefined && last === undefined && !commitNow)) throw new HttpError(405, 'Method Not Allowed', { Allow: 'POST' })
    const database = this.#database(name)
    const request: RunRequest = { user, database: name, origin: { user, clientAddress: `${req.socket.remoteAddress ?? ''}:${req.socket.remotePort ?? ''}`, protocol: 'http' } }
    if (method === 'DELETE') {
      this.#release(this.#find(id!, user, database, query), true)
      send(res, 200, query ? '{}' : `{"results":[],"notifications":[${DEPRECATED}],"errors":[]}`)
      return
    }
    if (query) await this.#query(req, res, request, { database, held: tail.length > 0, id, commit: last === 'commit' })
    else await this.#legacy(req, res, request, { database, held: !commitNow, id: commitNow ? undefined : id, commit: commitNow || last === 'commit' })
  }

  /** Keeps web pages of others from using a server without a password, also through a name that points here. */
  #checkOrigin(req: IncomingMessage, res: ServerResponse): void {
    const { allowedOrigins } = this.#options
    const { origin } = req.headers
    if (allowedOrigins === '*') {
      res.setHeader('Access-Control-Allow-Origin', '*')
      return
    }
    if (origin !== undefined) {
      if (!originAllowed(origin, allowedOrigins)) throw new HttpError(403, `Pages from ${origin} may not use this server. Add the origin to allowedOrigins.`)
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Vary', 'Origin')
    }
    if (!hostIsLocal(req.headers.host, allowedOrigins)) throw new HttpError(403, `This server does not answer to the name ${req.headers.host}. Add its origin to allowedOrigins, or turn on authentication.`)
  }
  #discovery(req: IncomingMessage): string {
    const base = `${this.#options.secure ? 'https' : 'http'}://${req.headers.host ?? 'localhost'}`
    const bolt = this.#options.bolt()
    const s = this.#options.secure ? '+s' : ''
    return JSON.stringify({
      bolt_routing: `neo4j${s}://${bolt}`, query_api: `${base}/db/{databaseName}/query/v{queryApiMajorVersion}`, query: `${base}/db/{databaseName}/query/v2`, transaction: `${base}/db/{databaseName}/tx`,
      bolt_direct: `bolt${s}://${bolt}`, neo4j_version: this.#core.version, neo4j_edition: 'community', query_api_versions: ['2.1'],
    })
  }
  #database(name: string): string {
    try {
      return this.#core.resolve(name)
    } catch (e) {
      throw new HttpError(404, e as Neo4jError)
    }
  }
  async #signIn(req: IncomingMessage): Promise<string> {
    if (this.#core.users === null) return 'neo4j'
    const challenge = { 'WWW-Authenticate': 'Basic realm="Neo4j"' }
    const refuse = (message: string): HttpError => new HttpError(401, new Neo4jError('Neo.ClientError.Security.Unauthorized', message, { gqlStatus: '42NFF' }), challenge)
    const { authorization } = req.headers
    if (authorization === undefined) throw refuse('No authentication header supplied.')
    const m = /^basic +([a-z0-9+/=]+)$/i.exec(authorization)
    const text = m ? Buffer.from(m[1]!, 'base64').toString('utf8') : ''
    const colon = text.indexOf(':')
    if (colon < 0) throw refuse('Invalid authentication header.')
    try {
      return await this.#core.signIn(new Map([['scheme', 'basic'], ['principal', text.slice(0, colon)], ['credentials', text.slice(colon + 1)]]), req.socket.remoteAddress ?? '')
    } catch (e) {
      if (e instanceof Neo4jError && e.code.endsWith('RateLimit')) throw new HttpError(429, e)
      if (e instanceof Neo4jError) throw refuse('Invalid credential.')
      throw e
    }
  }
  async #body(req: IncomingMessage): Promise<string> {
    const type = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase()
    const parts: Buffer[] = []
    let size = 0
    for await (const d of req as AsyncIterable<Buffer>) {
      size += d.length
      if (size > this.#core.maxMessageBytes) throw new HttpError(413, `Request is larger than ${this.#core.maxMessageBytes} bytes`)
      parts.push(d)
    }
    // A page can send other types without asking first; insisting on JSON makes the browser check the origin.
    if (size > 0 && type !== 'application/json' && type !== TYPED) throw new HttpError(415, 'Unsupported Media Type')
    return Buffer.concat(parts, size).toString('utf8')
  }

  // ---------------------------------------------------------------- transactions between requests
  #hold(user: string, database: string, tx: CoreTransaction): HeldTransaction {
    const held: HeldTransaction = { id: randomBytes(12).toString('hex'), user, database, tx, busy: true, timer: setTimeout(() => {}, 0) }
    this.#held.set(held.id, held)
    return held
  }
  #find(id: string, user: string, database: string, query: boolean): HeldTransaction {
    const held = this.#held.get(id)
    if (!held || held.user !== user || held.database !== database) {
      throw new HttpError(404, query ? `Transaction with Id: "${id}" was not found. It may have timed out and therefore rolled back or the routing header 'neo4j-cluster-affinity' was not provided.`
        : new Neo4jError('Neo.ClientError.Transaction.TransactionNotFound', 'Unrecognized transaction id. Transaction may have timed out and been rolled back.', { gqlStatus: '25N08' }))
    }
    if (held.busy) throw new HttpError(409, new Neo4jError('Neo.ClientError.Transaction.TransactionAccessedConcurrently', 'The transaction is used by another request.', { gqlStatus: '25N08' }))
    clearTimeout(held.timer)
    held.busy = true
    return held
  }
  /** Gives the transaction back until the next request, and returns when it ends without one. */
  #rest(held: HeldTransaction): Date {
    held.busy = false
    held.timer = setTimeout(() => this.#release(held, true), IDLE_MS)
    held.timer.unref()
    return new Date(Date.now() + IDLE_MS)
  }
  #release(held: HeldTransaction, undo: boolean): void {
    clearTimeout(held.timer)
    this.#held.delete(held.id)
    if (undo) held.tx.open.rollback()
  }

  // ---------------------------------------------------------------- Query API
  async #query(req: IncomingMessage, res: ServerResponse, base: RunRequest, at: { database: string; held: boolean; id: string | undefined; commit: boolean }): Promise<void> {
    const accept = req.headers.accept ?? '*/*'
    const typed = accept.toLowerCase().includes(TYPED)
    if (!typed && !/application\/(json|\*)|\*\/\*/i.test(accept)) throw new HttpError(406, 'Not Acceptable')
    const type = typed ? TYPED : 'application/json'
    const text = await this.#body(req)
    let body: Record<string, unknown> = {}
    if (text !== '') {
      try {
        body = parseJson(text) as Record<string, unknown>
      } catch (e) {
        if (e instanceof Neo4jError) throw e
        throw new HttpError(400, 'Bad Request')
      }
      if (typeof body !== 'object' || body === null || Array.isArray(body) || Object.keys(body).some((k) => !QUERY_FIELDS.has(k))) throw new HttpError(400, 'Bad Request')
    }
    const { statement, parameters, includeCounters, maxExecutionTime, accessMode, impersonatedUser } = body
    // A transaction may start or end without a statement.
    if ((statement === undefined || statement === '') && !at.held) throw new HttpError(400, 'statement cannot be null or empty')
    if (statement !== undefined && typeof statement !== 'string') throw new HttpError(400, 'Bad Request')
    if (parameters !== undefined && (typeof parameters !== 'object' || parameters === null || Array.isArray(parameters) || parameters instanceof Float)) throw new HttpError(400, 'Bad Request')
    if (maxExecutionTime !== undefined && (typeof maxExecutionTime !== 'number' || maxExecutionTime < 0)) throw new HttpError(400, 'Bad Request')
    if (body['bookmarks'] !== undefined) this.#core.checkBookmarks(Array.isArray(body['bookmarks']) ? body['bookmarks'] : [null])
    const sent = (req.headers['content-type'] ?? '').toLowerCase().startsWith(TYPED)
    const params = fromJson(parameters ?? {}, sent) as Map<string, unknown>
    const request: RunRequest = {
      ...base, readOnly: typeof accessMode === 'string' && accessMode.toUpperCase() === 'READ', impersonate: typeof impersonatedUser === 'string' ? impersonatedUser : null, ...(maxExecutionTime === undefined ? {} : { timeout: (maxExecutionTime as number) * 1000 }),
    }

    let held: HeldTransaction | null = null
    if (at.id !== undefined) held = this.#find(at.id, base.user, at.database, true)
    else if (at.held) held = this.#hold(base.user, at.database, this.#core.begin(request))
    const out = new Output(res, 202, type)
    let failed = false
    const began = performance.now()
    try {
      if (typeof statement === 'string' && statement !== '') {
        const run = held ? held.tx.run(statement, params) : this.#core.run(statement, params, request)
        const stop = (): void => run.cancel()
        res.once('close', stop)
        const available = Math.round(performance.now() - began)
        const json = typed ? typedJson : plainJson
        out.add(`{"data":{"fields":${JSON.stringify(run.columns)},"values":[`)
        try {
          let first = true
          while (await run.pull(Infinity, (values, ctx) => {
            out.add(`${first ? '' : ','}${rowsJson(values, ctx, json)}`)
            first = false
            return out.size < FLUSH_AT
          }, {
            format: { k: 'json', typed },
            write: async (text) => {
              out.add(`${first ? '' : ','}${text as string}`)
              first = false
              if (out.size >= FLUSH_AT) await out.flush()
            },
          })) await out.flush()
          out.add(']}')
          out.add(this.#queryDetails(run, includeCounters === true))
          out.add(`,"queryType":"${at.database === SYSTEM ? 's' : run.kind}","resultAvailableAfter":${available},"resultConsumedAfter":${Math.round(performance.now() - began)}`)
        } catch (e) {
          failed = true
          out.add(`]},"errors":[${errorJson(asNeo4jError(e, this.#core.log))}]`)
        } finally {
          res.off('close', stop)
        }
      } else out.add('{')
      const comma = (): string => (out.isEmptyObject ? '' : ',')
      if (held && !failed) {
        if (at.commit) {
          await held.tx.open.commit()
          this.#release(held, false)
          out.add(`${comma()}"bookmarks":[${JSON.stringify(this.#core.bookmark())}]`)
        } else out.add(`${comma()}"transaction":{"id":"${held.id}","expires":"${this.#rest(held).toISOString().replace(/\.\d+/, '')}"}`)
      } else if (!failed) out.add(`,"bookmarks":[${JSON.stringify(this.#core.bookmark())}]`)
      else if (held) this.#release(held, true)
      out.add('}')
      await out.end()
    } catch (e) {
      if (held && this.#held.has(held.id)) this.#release(held, true)
      throw e
    }
  }
  #queryDetails(run: Execution, counters: boolean): string {
    let out = ''
    if (counters) {
      const c = run.counters
      const updated = COUNTERS.some(([k]) => c[k] > 0)
      out += `,"counters":${JSON.stringify({ containsUpdates: updated, nodesCreated: c.nodesCreated, nodesDeleted: c.nodesDeleted, propertiesSet: c.propertiesSet, relationshipsCreated: c.relationshipsCreated, relationshipsDeleted: c.relationshipsDeleted, labelsAdded: c.labelsAdded, labelsRemoved: c.labelsRemoved, indexesAdded: c.indexesAdded, indexesRemoved: c.indexesRemoved, constraintsAdded: c.constraintsAdded, constraintsRemoved: c.constraintsRemoved, containsSystemUpdates: c.systemUpdates > 0, systemUpdates: c.systemUpdates })}`
    }
    if (run.notifications.length > 0) out += `,"notifications":${JSON.stringify(run.notifications.map(noteJson))}`
    const { plan } = run
    const { mode } = run.compiled
    if (mode !== 'run' && plan) {
      const rename = (t: Record<string, unknown>): Record<string, unknown> => ({ ...t, arguments: t['args'], args: undefined, children: (t['children'] as Record<string, unknown>[]).map(rename) })
      out += `,"${mode === 'explain' ? 'queryPlan' : 'profiledQueryPlan'}":${JSON.stringify(rename(planTree(plan, run.ctx.profile, run.columns, (x) => x)))}`
    }
    return out
  }

  // ---------------------------------------------------------------- the older transaction API
  async #legacy(req: IncomingMessage, res: ServerResponse, request: RunRequest, at: { database: string; held: boolean; id: string | undefined; commit: boolean }): Promise<void> {
    const text = await this.#body(req)
    let statements: Statement[]
    try {
      statements = statementsOf(text === '' ? {} : parseJson(text))
    } catch (e) {
      send(res, 200, `{"results":[],"notifications":[${DEPRECATED}],"errors":[${errorJson(new Neo4jError('Neo.ClientError.Request.InvalidFormat', e instanceof Neo4jError ? e.message : 'Could not parse the incoming JSON'))}]}`)
      return
    }
    // One statement that ends its transaction itself, such as CALL { ... } IN TRANSACTIONS, runs on its own.
    const alone = at.commit && at.id === undefined && statements.length === 1
    const held = at.id !== undefined ? this.#find(at.id, request.user, at.database, false) : at.held ? this.#hold(request.user, at.database, this.#core.begin(request)) : null
    const tx = held?.tx ?? (alone ? null : this.#core.begin(request))
    const base = `${this.#options.secure ? 'https' : 'http'}://${req.headers.host ?? 'localhost'}/db/${encodeURIComponent(at.database)}/tx`
    const out = new Output(res, held && at.id === undefined ? 201 : 200, 'application/json', held && at.id === undefined ? { Location: `${base}/${held.id}` } : {})
    const notes: Notification[] = []
    let error: Neo4jError | null = null
    let current: Execution | null = null
    const stop = (): void => current?.cancel()
    res.once('close', stop)
    out.add('{"results":[')
    let count = 0
    let open = false
    try {
      for (const s of statements) {
        const run = tx ? tx.run(s.text, s.params) : this.#core.run(s.text, s.params, request)
        current = run
        out.add(`${count++ === 0 ? '' : ','}{"columns":${JSON.stringify(run.columns)},"data":[`)
        open = true
        let first = true
        while (await run.pull(Infinity, (values, ctx) => {
          out.add(`${first ? '' : ','}${dataJson(values, ctx, s.contents)}`)
          first = false
          return out.size < FLUSH_AT
        }, {
          format: { k: 'data', contents: s.contents },
          write: async (text) => {
            out.add(`${first ? '' : ','}${text as string}`)
            first = false
            if (out.size >= FLUSH_AT) await out.flush()
          },
        })) await out.flush()
        out.add(']')
        if (s.stats) out.add(`,"stats":${statsJson(run)}`)
        out.add('}')
        open = false
        for (const n of run.notifications) notes.push(n)
      }
      if (at.commit && tx) await tx.open.commit()
    } catch (e) {
      error = asNeo4jError(e, this.#core.log)
      if (open) out.add(']}')
    } finally {
      res.off('close', stop)
    }
    if (held && (error || at.commit)) this.#release(held, error !== null)
    else if (error) tx?.open.rollback()
    out.add(`],"notifications":[${[DEPRECATED, ...notes.map((n) => JSON.stringify(noteJson(n)))].join(',')}],"errors":[${error ? errorJson(error) : ''}]`)
    if (!error) {
      if (at.commit) out.add(`,"lastBookmarks":[${JSON.stringify(this.#core.bookmark())}]`)
      else if (held) out.add(`,"commit":${JSON.stringify(`${base}/${held.id}/commit`)},"transaction":{"expires":"${this.#rest(held).toUTCString()}"}`)
    }
    out.add('}')
    await out.end()
  }
}

const QUERY_FIELDS = new Set(['statement', 'parameters', 'includeCounters', 'bookmarks', 'impersonatedUser', 'maxExecutionTime', 'accessMode'])

/** A response that is sent in pieces while a statement runs. */
class Output {
  readonly #res: ServerResponse
  readonly #status: number
  readonly #headers: Record<string, string>
  #text = ''
  #sent = false
  constructor(res: ServerResponse, status: number, type: string, headers: Record<string, string> = {}) {
    this.#res = res
    this.#status = status
    this.#headers = { 'Content-Type': type, ...headers }
  }
  get size(): number {
    return this.#text.length
  }
  get isEmptyObject(): boolean {
    return !this.#sent && this.#text === '{'
  }
  add(s: string): void {
    this.#text += s
  }
  #head(length?: number): void {
    if (!this.#sent) this.#res.writeHead(this.#status, { ...this.#headers, ...(length === undefined ? {} : { 'Content-Length': length }) })
    this.#sent = true
  }
  async flush(): Promise<void> {
    if (this.#res.destroyed) return
    this.#head()
    const go = this.#res.write(this.#text)
    this.#text = ''
    if (go) return
    await new Promise<void>((resolve) => {
      const done = (): void => {
        this.#res.off('drain', done)
        this.#res.off('close', done)
        resolve()
      }
      this.#res.on('drain', done)
      this.#res.on('close', done)
    })
  }
  async end(): Promise<void> {
    const data = Buffer.from(this.#text)
    this.#head(data.length)
    this.#res.end(data)
  }
}

function send(res: ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void {
  const data = Buffer.from(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': data.length, ...headers })
  res.end(data)
}
function statusOf(e: unknown): number {
  if (!(e instanceof Neo4jError)) return 500
  if (e.code === 'Neo.ClientError.Security.Unauthorized') return 401
  if (e.code === 'Neo.ClientError.Database.DatabaseNotFound') return 404
  return e.classification === 'CLIENT_ERROR' ? 400 : e.code.endsWith('DatabaseUnavailable') ? 503 : 500
}
const noteJson = (n: Notification): object => ({ code: n.code, description: n.description, severity: n.severity, title: n.title, ...(n.position ? { position: n.position } : {}), category: n.category })

interface Statement {
  text: string
  params: Map<string, unknown>
  contents: string[]
  stats: boolean
}
function statementsOf(body: unknown): Statement[] {
  const bad = (what: string): Neo4jError => new Neo4jError('Neo.ClientError.Request.InvalidFormat', what)
  const { statements } = body as { statements?: unknown }
  if (statements === undefined) return []
  if (!Array.isArray(statements)) throw bad('`statements` is not a list')
  return statements.map((s: Record<string, unknown>) => {
    if (typeof s !== 'object' || s === null || typeof s['statement'] !== 'string') throw bad('A statement has no text')
    const params = fromJson(s['parameters'] ?? {}, false)
    if (!(params instanceof Map)) throw bad('`parameters` is not an object')
    const contents = s['resultDataContents']
    if (contents !== undefined && contents !== null && !Array.isArray(contents)) throw bad('`resultDataContents` is not a list')
    return { text: s['statement'], params: params as Map<string, unknown>, contents: Array.isArray(contents) && contents.length > 0 ? contents.map((c) => String(c).toLowerCase()) : ['row'], stats: s['includeStats'] === true }
  })
}
function statsJson(run: Execution): string {
  const c = run.counters
  const out: Record<string, unknown> = { contains_updates: COUNTERS.some(([k]) => c[k] > 0) }
  // The missing "s" is how the original spells it.
  for (const [key, name] of COUNTERS) out[key === 'relationshipsDeleted' ? 'relationship_deleted' : name.replaceAll('-', '_')] = c[key]
  return JSON.stringify({ ...out, contains_system_updates: c.systemUpdates > 0, system_updates: c.systemUpdates })
}

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]'])
/** Whether a web page may use the server. Without a list, only pages of this machine. */
export function originAllowed(origin: string, allowed: readonly string[]): boolean {
  if (allowed.includes(origin)) return true
  return URL.canParse(origin) && LOCAL.has(new URL(origin).hostname)
}
/** A name that is not known here may be a trick to make a browser take this server for part of a web page. */
function hostIsLocal(host: string | undefined, allowed: readonly string[]): boolean {
  if (host === undefined) return true
  const name = host.replace(/:\d+$/, '').toLowerCase()
  return LOCAL.has(name) || /^[\d.]+$/.test(name) || name.startsWith('[') || allowed.some((o) => URL.canParse(o) && new URL(o).hostname === name)
}
