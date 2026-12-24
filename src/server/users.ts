import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { Expr } from '../cypher/ast.ts'
import type { Exec } from '../cypher/exec.ts'
import type { AdminCommand } from '../engine.ts'
import { Neo4jError } from '../errors.ts'
import { writeAtomically } from '../storage/log.ts'

interface User {
  name: string
  salt: string
  hash: string
  /** Cost of the hash, kept with it so that it can be raised later. */
  n: number
  changeRequired: boolean
}
const COST = 16384
const MIN_LENGTH = 8
const MAX_FAILURES = 3
const LOCK_MS = 5000

const error = (code: string, message: string, gqlStatus: string): Neo4jError => new Neo4jError(`Neo.ClientError.${code}`, message, { gqlStatus })
const badArgument = (message: string, gqlStatus = '22N05'): Neo4jError => error('Statement.ArgumentError', message, gqlStatus)
export const unauthorized = (message = 'The client is unauthorized due to authentication failure.'): Neo4jError => error('Security.Unauthorized', message, '42NFF')

function hash(password: string, salt: Buffer, n: number): Promise<Buffer> {
  return new Promise((resolve, reject) => scrypt(password, salt, 32, { N: n, r: 8, p: 1, maxmem: 256 * n * 8 }, (e, key) => (e ? reject(e) : resolve(key))))
}

/** People who may sign in, kept in one file with salted scrypt hashes. */
export class Users {
  #users: ReadonlyMap<string, User>
  readonly #file: string | null
  /** Passwords that were checked before, as keyed digests. Hashing at every sign-in would take 50 ms of a core each. */
  readonly #known = new Map<string, Buffer>()
  readonly #key = randomBytes(32)
  readonly #failures = new Map<string, { count: number; until: number }>()
  #last: Promise<unknown> = Promise.resolve()

  private constructor(users: ReadonlyMap<string, User>, file: string | null) {
    this.#users = users
    this.#file = file
  }
  /** Reads the file, or starts with one user. `initial` has no effect when there are users already. */
  static async open(file: string | null, initial: { username: string; password: string; changeRequired: boolean }): Promise<Users> {
    const text = file === null ? null : await readFile(file, 'utf8').catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return null
      throw e
    })
    if (text !== null) {
      try {
        const { users } = JSON.parse(text) as { users: User[] }
        for (const u of users) if (typeof u.name !== 'string' || typeof u.hash !== 'string' || typeof u.salt !== 'string' || !Number.isInteger(u.n)) throw new Error('unexpected content')
        return new Users(new Map(users.map((u) => [u.name, u])), file)
      } catch (e) {
        throw new Neo4jError('Neo.DatabaseError.General.UnknownError', `Cannot read the users in ${file}: ${(e as Error).message}. Restore the file, or delete it to start again with the initial password.`, { cause: e })
      }
    }
    const self = new Users(new Map(), file)
    checkName(initial.username)
    await self.#change(async (all) => void all.set(initial.username, await self.#make(initial.username, initial.password, initial.changeRequired)))
    return self
  }

  list(): Record<string, unknown>[] {
    return [...this.#users.values()].map((u) => ({ user: u.name, roles: null, passwordChangeRequired: u.changeRequired, suspended: null, home: null })).sort((a, b) => (a.user < b.user ? -1 : 1))
  }
  has(name: string): boolean {
    return this.#users.has(name)
  }
  mustChangePassword(name: string): boolean {
    return this.#users.get(name)?.changeRequired ?? false
  }

  /** Checks a password. After three wrong ones, an address has to wait. */
  async verify(name: string, password: string, address: string): Promise<void> {
    const key = `${name}\n${address}`
    const f = this.#failures.get(key)
    if (f && f.count >= MAX_FAILURES && Date.now() < f.until) throw error('Security.AuthenticationRateLimit', 'The client has provided incorrect authentication details too many times in a row.', '42NFF')
    if (await this.#matches(name, password)) {
      this.#failures.delete(key)
      return
    }
    this.#failures.set(key, { count: (f?.count ?? 0) + 1, until: Date.now() + LOCK_MS })
    if (this.#failures.size > 10_000) this.#failures.delete(this.#failures.keys().next().value!)
    throw unauthorized()
  }
  async #matches(name: string, password: string): Promise<boolean> {
    const user = this.#users.get(name)
    const digest = createHmac('sha256', this.#key).update(`${user?.hash}\n${password}`).digest()
    const known = this.#known.get(name)
    if (known && timingSafeEqual(known, digest)) return true
    // An unknown name takes as long as a wrong password.
    const found = await hash(password, Buffer.from(user?.salt ?? '', 'base64'), user?.n ?? COST)
    const want = Buffer.from(user?.hash ?? '', 'base64')
    if (!user || want.length !== found.length || !timingSafeEqual(want, found)) return false
    this.#known.set(name, digest)
    return true
  }

  async #make(name: string, password: string, changeRequired: boolean): Promise<User> {
    const salt = randomBytes(16)
    return { name, salt: salt.toString('base64'), hash: (await hash(password, salt, COST)).toString('base64'), n: COST, changeRequired }
  }
  /** Changes one after the other, on a copy that counts once it is on the disk. */
  #change(work: (all: Map<string, User>) => Promise<void> | void): Promise<void> {
    const mine = this.#last.then(async () => {
      const all = new Map(this.#users)
      await work(all)
      if (this.#file !== null) await writeAtomically(this.#file, `${JSON.stringify({ version: 1, users: [...all.values()] }, null, 2)}\n`)
      this.#users = all
      for (const name of this.#known.keys()) if (!all.has(name)) this.#known.delete(name)
    })
    this.#last = mine.catch(() => {})
    return mine
  }
  async setPassword(name: string, password: string, changeRequired = false): Promise<void> {
    checkName(name)
    checkPassword(password)
    await this.#change(async (all) => void all.set(name, await this.#make(name, password, changeRequired)))
  }

  /** Runs a command about users. Returns the number of changes. */
  async command(c: AdminCommand, ctx: Exec): Promise<number> {
    switch (c.k) {
      case 'createUser': {
        const name = text(c.name, ctx, 'username'), password = text(c.password, ctx, 'password')
        checkName(name)
        checkPassword(password)
        let changes = 1
        await this.#change(async (all) => {
          if (all.has(name) && c.ifNotExists) changes = 0
          else if (all.has(name) && !c.orReplace) throw badArgument(`Failed to create the specified user '${name}': User already exists.`, '42001')
          else all.set(name, await this.#make(name, password, c.changeRequired))
        })
        return changes
      }
      case 'alterUser': {
        const name = text(c.name, ctx, 'username')
        const password = c.password === null ? null : text(c.password, ctx, 'password')
        if (password !== null) checkPassword(password)
        let changes = 1
        await this.#change(async (all) => {
          const u = all.get(name)
          if (!u) {
            if (!c.ifExists) throw badArgument(`Failed to alter the specified user '${name}': User does not exist.`, '42001')
            changes = 0
          } else if (password === null) all.set(name, { ...u, changeRequired: c.changeRequired ?? u.changeRequired })
          else {
            if (name === ctx.user && (await this.#matches(name, password))) throw badArgument(`Failed to alter the specified user '${name}': Old password and new password cannot be the same.`)
            all.set(name, await this.#make(name, password, c.changeRequired ?? u.changeRequired))
          }
        })
        return changes
      }
      case 'alterCurrentUser': {
        const from = text(c.from, ctx, 'password'), to = text(c.to, ctx, 'password')
        checkPassword(to)
        await this.#change(async (all) => {
          if (!all.has(ctx.user) || !(await this.#matches(ctx.user, from))) throw badArgument(`User '${ctx.user}' failed to alter their own password: Invalid principal or credentials.`, '42NFF')
          if (from === to) throw badArgument(`User '${ctx.user}' failed to alter their own password: Old password and new password cannot be the same.`)
          all.set(ctx.user, await this.#make(ctx.user, to, false))
        })
        return 1
      }
      case 'dropUser': {
        const name = text(c.name, ctx, 'username')
        let changes = 1
        await this.#change((all) => {
          if (name === ctx.user) throw badArgument(`Failed to delete the specified user '${name}': Deleting yourself is not allowed.`, '42001')
          if (!all.delete(name)) {
            if (!c.ifExists) throw badArgument(`Failed to delete the specified user '${name}': User does not exist.`, '42001')
            changes = 0
          }
        })
        return changes
      }
      case 'renameUser': {
        const from = text(c.from, ctx, 'username'), to = text(c.to, ctx, 'username')
        checkName(to)
        let changes = 1
        await this.#change((all) => {
          const u = all.get(from)
          if (!u) {
            if (!c.ifExists) throw badArgument(`Failed to rename the specified user '${from}' to '${to}': The user '${from}' does not exist.`, '42001')
            changes = 0
            return
          }
          if (all.has(to)) throw badArgument(`Failed to rename the specified user '${from}' to '${to}': User '${to}' already exists.`, '42001')
          all.delete(from)
          all.set(to, { ...u, name: to })
        })
        return changes
      }
      case 'unsupportedAdmin':
        throw error('Statement.UnsupportedAdministrationCommand', 'Unsupported administration command', '51N27')
    }
  }
}

function checkName(name: string): void {
  if (name === '') throw badArgument('The provided username is empty.')
  if (!/^[\x21-\x2b\x2d-\x39\x3b-\x7e]+$/.test(name)) throw badArgument(`Username '${name}' contains illegal characters.\nUse ascii characters that are not ',', ':' or whitespaces.`)
}
function checkPassword(password: string): void {
  if (password === '') throw badArgument('A password cannot be empty.')
  if (password.length < MIN_LENGTH) throw badArgument(`A password must be at least ${MIN_LENGTH} characters.`)
}
function text(e: Expr | string, ctx: Exec, what: string): string {
  if (typeof e === 'string') return e
  let v: unknown
  if (e.k === 'lit') v = e.value
  else if (e.k === 'param') {
    if (!ctx.params.has(e.name)) throw new Neo4jError('Neo.ClientError.Statement.ParameterMissing', `Expected parameter(s): ${e.name}`, { gqlStatus: '42001' })
    v = ctx.params.get(e.name)
  }
  if (typeof v !== 'string') throw new Neo4jError('Neo.ClientError.Statement.ParameterMissing', `Expected a string for the ${what}`, { gqlStatus: '22G03' })
  return v
}
