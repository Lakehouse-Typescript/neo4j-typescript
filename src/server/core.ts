import { parse } from '../cypher/parser.ts'
import { NEO4J_VERSION } from '../cypher/procedures.ts'
import { type Engine, type Execution, OpenTransaction, type Origin } from '../engine.ts'
import { Neo4jError } from '../errors.ts'
import { Packer, Unpacker } from '../bolt/packstream.ts'
import { unauthorized, type Users } from './users.ts'

export type Log = (level: 'info' | 'warn' | 'error', message: string) => void

/** A client connection as `dbms.listConnections` shows it. */
export interface Connected {
  readonly id: string
  readonly connectTime: Date
  readonly connector: string
  readonly clientAddress: string
  readonly serverAddress: string
  user: string
  userAgent: string
  close(): void
}
export interface RunRequest {
  user: string
  origin: Origin
  database: string | null
  readOnly?: boolean
  timeout?: number | undefined
  metadata?: Map<string, unknown>
  impersonate?: string | null
}
export const SYSTEM = 'system'

/** What Bolt and HTTP share: signing in, choosing the database and starting statements. */
export class Core {
  readonly engine: Engine
  /** `null` when signing in is turned off. */
  readonly users: Users | null
  readonly log: Log
  readonly timeout: number | undefined
  readonly maxMessageBytes: number
  readonly connections = new Map<string, Connected>()
  #lastConnection = 0

  constructor(engine: Engine, users: Users | null, options: { log: Log; timeout?: number | undefined; maxMessageBytes: number }) {
    this.engine = engine
    this.users = users
    this.log = options.log
    this.timeout = options.timeout
    this.maxMessageBytes = options.maxMessageBytes
  }
  connectionId(connector: string): string {
    return `${connector}-${++this.#lastConnection}`
  }

  /** Returns the name of the user. */
  async signIn(token: ReadonlyMap<string, unknown>, address: string): Promise<string> {
    const scheme = token.get('scheme')
    if (this.users === null) return typeof token.get('principal') === 'string' && scheme === 'basic' ? (token.get('principal') as string) : 'neo4j'
    if (scheme === undefined) throw unauthorized('Unsupported authentication token, missing key `scheme`')
    if (scheme === 'none') throw unauthorized("Unsupported authentication token, scheme 'none' is only allowed when auth is disabled.")
    if (scheme !== 'basic') throw unauthorized(`Unsupported authentication token, scheme '${String(scheme)}' is not supported.`)
    const name = token.get('principal'), password = token.get('credentials')
    if (typeof name !== 'string') throw unauthorized('Unsupported authentication token, missing key `principal`')
    if (typeof password !== 'string') throw unauthorized('Unsupported authentication token, missing key `credentials`')
    try {
      await this.users.verify(name, password, address)
    } catch (e) {
      this.log('warn', `[${address}] ${JSON.stringify(name.slice(0, 100))} failed to log in`)
      throw e
    }
    return name
  }

  /** The database a name stands for. Names do not depend on case. */
  resolve(name: string | null | undefined): string {
    if (name === null || name === undefined || name === '') return this.engine.name
    const lower = name.toLowerCase()
    if (lower === this.engine.name.toLowerCase()) return this.engine.name
    if (lower === SYSTEM) return SYSTEM
    throw new Neo4jError('Neo.ClientError.Database.DatabaseNotFound', `Graph not found: ${name}`, {
      gqlStatus: '42001', gqlCause: { gqlStatus: '42N00', description: `error: syntax error or access rule violation - graph reference not found. A graph reference with the name \`${name}\` was not found. Verify that the spelling is correct.` },
    })
  }

  #allow(r: RunRequest, database: string): void {
    if (r.impersonate !== undefined && r.impersonate !== null && r.impersonate !== r.user) {
      throw new Neo4jError('Neo.ClientError.Statement.ArgumentError', 'Impersonation is not supported in community edition.', { gqlStatus: '51N27', description: 'error: system configuration or operation exception - not supported in this edition. Impersonation is not supported in community edition.' })
    }
    if (this.users === null) return
    // The account may be gone since the client signed in.
    if (!this.users.has(r.user)) throw unauthorized()
    if (database !== SYSTEM && this.users.mustChangePassword(r.user)) throw expired(database)
  }
  run(text: string, params: ReadonlyMap<string, unknown>, r: RunRequest): Execution {
    const database = this.resolve(r.database)
    this.#allow(r, database)
    this.#check(text, r, database)
    return this.#guard(this.engine.run(text, params, { origin: r.origin, readOnly: r.readOnly ?? false, timeout: r.timeout, defaultTimeout: this.timeout, ...(r.metadata ? { metadata: r.metadata } : {}) }), r)
  }
  begin(r: RunRequest): CoreTransaction {
    const database = this.resolve(r.database)
    this.#allow(r, database)
    const tx = new OpenTransaction(this.engine, { origin: r.origin, readOnly: r.readOnly ?? false, timeout: r.timeout, defaultTimeout: this.timeout, ...(r.metadata ? { metadata: r.metadata } : {}) })
    return {
      open: tx, database,
      run: (text, params) => {
        try {
          this.#allow(r, database)
          this.#check(text, r, database)
        } catch (e) {
          tx.fail(e)
          throw e
        }
        const s = tx.run(text, params)
        try {
          return this.#guard(s, r)
        } catch (e) {
          tx.fail(e)
          throw e
        }
      },
    }
  }
  /** Refuses writes at once instead of at the first change. */
  #guard(s: Execution, r: RunRequest): Execution {
    if (r.readOnly && s.compiled.mode !== 'explain' && (s.kind === 'w' || s.kind === 'rw')) {
      s.cancel()
      throw new Neo4jError('Neo.ClientError.Statement.AccessMode', `Writing in read access mode not allowed. Attempted write to ${this.engine.name}`, {
        gqlStatus: '08N03', description: `error: connection exception - failed to write to graph. Failed to write to graph \`${this.engine.name}\`. Check the defined access mode in both driver and database.`,
        gqlCause: { gqlStatus: '42N02', description: 'error: syntax error or access rule violation - writing in read access mode. Writing in read access mode not allowed.' },
      })
    }
    return s
  }
  /** The `system` database only knows commands and procedures. */
  #check(text: string, r: RunRequest, database: string): void {
    if (database !== SYSTEM) return
    const bad = (message: string): Neo4jError => new Neo4jError('Neo.ClientError.Statement.SemanticError', message, { gqlStatus: '51N28', compileTime: true })
    const s = parse(text)
    if (this.users?.mustChangePassword(r.user) && !(s.k === 'command' && s.command.k === 'alterCurrentUser')) throw expired(SYSTEM)
    const only = `Not a recognised system command or procedure. This Cypher command can only be executed in a user database: ${text}`
    if (s.k === 'command') {
      if (['createIndex', 'dropIndex', 'createConstraint', 'dropConstraint'].includes(s.command.k)) throw bad(only)
      return
    }
    const clauses = s.query.parts.flatMap((p) => p.clauses)
    if (!clauses.some((c) => c.k === 'call')) {
      const other = clauses.filter((c) => c.k !== 'return' && c.k !== 'use').map((c) => (c.k === 'subquery' ? 'CALL { ... }' : c.k.toUpperCase()))
      if (other.length === 0) throw bad(only)
      throw bad(`The following unsupported clauses were used: ${[...new Set(other)].sort().join(', ')}. \nThe system database supports a restricted set of Cypher clauses. The supported clause structure for procedure calls is: CALL, YIELD, RETURN. YIELD and RETURN clauses are optional. The order of the clauses is fixed and each can only occur once.`)
    }
  }

  /** Checks bookmarks that a client got earlier. The data is always up to date here, so there is nothing to wait for. */
  checkBookmarks(list: readonly unknown[]): void {
    for (const b of list) {
      try {
        if (typeof b !== 'string' || !b.startsWith('FB:')) throw new Error('unknown form')
        const u = new Unpacker(Buffer.from(b.slice(3), 'base64'))
        if (!Array.isArray(u.value()) || typeof u.value() !== 'number') throw new Error('unknown content')
      } catch (e) {
        throw new Neo4jError('Neo.ClientError.Transaction.InvalidBookmark', `Parsing of supplied bookmarks failed with message: ${(e as Error).message}`, { gqlStatus: '08N12', description: 'error: connection exception - failed to parse bookmark. Failed to parse the supplied bookmark. Verify it is correct or check the debug log for more information.' })
      }
    }
  }
  /** Marks the state after the last commit. Clients pass it on to read what they wrote. */
  bookmark(): string {
    const p = new Packer(64)
    p.list(1)
    p.binary(Buffer.from(this.engine.id.replaceAll('-', ''), 'hex'))
    p.int(this.engine.graph.lastTxId)
    p.list(0)
    return `FB:${p.bytes().toString('base64')}`
  }
  get version(): string {
    return NEO4J_VERSION
  }
}
export interface CoreTransaction {
  readonly open: OpenTransaction
  readonly database: string
  run(text: string, params: ReadonlyMap<string, unknown>): Execution
}

const expired = (database: string): Neo4jError =>
  new Neo4jError('Neo.ClientError.Security.CredentialsExpired', `ACCESS on database '${database}' is not allowed.\n\nThe credentials you provided were valid, but must be changed before you can use this instance. If this is the first time you are using Neo4j, this is to ensure you are not using the default credentials in production. If you are not using default credentials, you are getting this message because an administrator requires a password change.\nTo change your password, issue an \`ALTER CURRENT USER SET PASSWORD FROM 'current password' TO 'new password'\` statement against the system database.`, { gqlStatus: '42NFF' })

/** Names of the counters in the replies. */
export const COUNTERS = [
  ['nodesCreated', 'nodes-created'], ['nodesDeleted', 'nodes-deleted'], ['propertiesSet', 'properties-set'], ['relationshipsCreated', 'relationships-created'], ['relationshipsDeleted', 'relationships-deleted'],
  ['labelsAdded', 'labels-added'], ['labelsRemoved', 'labels-removed'], ['indexesAdded', 'indexes-added'], ['indexesRemoved', 'indexes-removed'], ['constraintsAdded', 'constraints-added'], ['constraintsRemoved', 'constraints-removed'],
] as const

/** Turns anything thrown into an error that can be sent. */
export function asNeo4jError(e: unknown, log: Log): Neo4jError {
  if (e instanceof Neo4jError) return e
  log('error', `Unexpected error: ${e instanceof Error ? e.stack : String(e)}`)
  return new Neo4jError('Neo.DatabaseError.General.UnknownError', e instanceof Error ? e.message : String(e), { gqlStatus: '50N00', cause: e })
}
