import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util'
import type { Database, Queryable, Transaction } from './api.ts'
import { type Client, connect } from './client/index.ts'
import { type EmbeddedDatabase, openDatabase } from './database.ts'
import { Neo4jError } from './errors.ts'
import { type ServerOptions, startServer } from './server.ts'
import { Users } from './server/users.ts'
import { formatValue } from './values/format.ts'
import { Node, Path, Relationship } from './values/js.ts'

const invokedName = basename(process.argv[1] ?? '')
const cliName = invokedName === 'neo4j' || invokedName === 'neo4j-typescript' ? invokedName : 'neo4j-ts'
const HELP = `${cliName}: a graph database for Node.js that speaks Cypher and Bolt

Usage:
  ${cliName} server                   start a server
  ${cliName} query [cypher]           run statements, from the command line, a file or standard input
  ${cliName} shell                    type statements one after the other
  ${cliName} backup <directory>       copy a database that no server has open
  ${cliName} set-password [user]      set a password while the server is stopped

  -h, --help                        show this help
  -v, --version                     print the package version

Example:
  ${cliName} query 'RETURN 1 AS value' --format json

Server
  --data <directory>                where the data is kept (default: ./data)
  --memory                          keep the data in memory only
  --host <address>                  address to listen on (default: 127.0.0.1; 0.0.0.0 for all)
  --bolt-port <n>                   (default: 7687)
  --http-port <n|off>               (default: 7474)
  --no-auth                         let everyone in without a password
  --tls-cert <file>, --tls-key <file>
                                    encrypt all connections
  --advertise <host:port>           address that drivers are told to use
  --allow-origin <origin>           web pages that may use the server; can be repeated
  --import <directory>              files that LOAD CSV may read
  --timeout <time>                  longest time for a transaction, such as 30s or 5m
  --readers <n|auto>                threads that run long queries, each with a copy of the graph (default: auto; 0 for none)

Query and shell
  --url <address>                   (default: $NEO4J_URI or bolt://localhost:7687)
  -u, --user <name>                 (default: $NEO4J_USERNAME or neo4j)
  -p, --password <password>         better: $NEO4J_PASSWORD, or type it when asked
  -d, --database <name>
  --data <directory>                open these files directly, without a server
  -f, --file <file>                 read statements from a file
  -P, --param <name=value>          the value is a Cypher expression; can be repeated
  --format <table|csv|json>         (default: table; json prints one object per line)
  --read-only                       refuse statements that write

The first start of a server creates the user in $NEO4J_AUTH, such as neo4j/a-long-password, or none for no
authentication. Without it, sign in as neo4j with the password neo4j and choose a new one.
`

const OPTIONS = {
  help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' }, data: { type: 'string' }, memory: { type: 'boolean' }, host: { type: 'string' }, 'bolt-port': { type: 'string' }, 'http-port': { type: 'string' }, 'no-auth': { type: 'boolean' },
  'tls-cert': { type: 'string' }, 'tls-key': { type: 'string' }, advertise: { type: 'string' }, 'allow-origin': { type: 'string', multiple: true }, import: { type: 'string' }, timeout: { type: 'string' }, readers: { type: 'string' }, url: { type: 'string' }, user: { type: 'string', short: 'u' },
  password: { type: 'string', short: 'p' }, database: { type: 'string', short: 'd' }, file: { type: 'string', short: 'f' }, param: { type: 'string', short: 'P', multiple: true }, format: { type: 'string' }, 'read-only': { type: 'boolean' },
} as const satisfies ParseArgsOptionsConfig
type Flags = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>['values']
const USED: Record<string, (keyof Flags)[]> = {
  server: ['data', 'memory', 'host', 'bolt-port', 'http-port', 'no-auth', 'tls-cert', 'tls-key', 'advertise', 'allow-origin', 'import', 'timeout', 'readers'],
  query: ['url', 'user', 'password', 'database', 'data', 'file', 'param', 'format', 'read-only', 'timeout', 'import'],
  shell: ['url', 'user', 'password', 'database', 'data', 'param', 'format', 'read-only', 'timeout', 'import'], backup: ['data'], 'set-password': ['data', 'password'],
}

/** A mistake in how the command was called. */
class Usage extends Error {}

export async function main(args: readonly string[]): Promise<number> {
  // Without a listener, a reader such as `head` that stops early would end the process with an error.
  process.stdout.on('error', () => {})
  try {
    let parsed: { values: Flags; positionals: string[] }
    try {
      parsed = parseArgs({ args: [...args], options: OPTIONS, allowPositionals: true })
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      throw new Usage(message.split('. To specify a positional argument')[0])
    }
    const { values: flags, positionals: [command, ...rest] } = parsed
    if (flags.version) {
      console.log((JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version)
      return 0
    }
    if (flags.help || command === undefined || command === 'help') {
      process.stdout.write(HELP)
      return command === undefined && !flags.help ? 2 : 0
    }
    const used = USED[command]
    if (!used) throw new Usage(`There is no command ${JSON.stringify(command)}.`)
    const wrong = Object.keys(flags).find((k) => !used.includes(k as keyof Flags))
    if (wrong) throw new Usage(`--${wrong} is not an option of "${command}".`)
    const most = command === 'server' || command === 'shell' ? 0 : 1
    if (rest.length > most) throw new Usage(`Unexpected argument ${JSON.stringify(rest[most])}.${command === 'query' ? ' Put the statement in quotes.' : ''}`)
    switch (command) {
      case 'server': return await server(flags)
      case 'backup': return await backup(flags, rest[0])
      case 'set-password': return await setPassword(flags, rest[0] ?? 'neo4j')
      default: return await session(flags, command === 'shell' ? null : (rest[0] ?? null), command === 'shell')
    }
  } catch (e) {
    if (e instanceof Usage) console.error(`${e.message}\nRun "${cliName} --help" for the options.`)
    else console.error(describe(e))
    return e instanceof Usage ? 2 : 1
  }
}
const describe = (e: unknown): string => (e instanceof Neo4jError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e))

function port(text: string | undefined, name: string): number | undefined {
  if (text === undefined) return undefined
  if (!/^\d+$/.test(text) || Number(text) > 65535) throw new Usage(`--${name} has to be a number from 0 to 65535.`)
  return Number(text)
}
function duration(text: string | undefined): number | undefined {
  if (text === undefined) return undefined
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(text)
  if (!m) throw new Usage('--timeout has to be a time such as 500ms, 30s or 5m.')
  return Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[(m[2] ?? 's') as 'ms' | 's' | 'm' | 'h']
}

async function server(flags: Flags): Promise<number> {
  if (flags.memory && flags.data !== undefined) throw new Usage('Use either --memory or --data.')
  if ((flags['tls-cert'] === undefined) !== (flags['tls-key'] === undefined)) throw new Usage('--tls-cert and --tls-key belong together.')
  const path = flags.memory ? undefined : (flags.data ?? 'data')
  const given = process.env['NEO4J_AUTH']
  let auth: ServerOptions['auth']
  if (flags['no-auth'] || given === 'none') auth = false
  else if (given) {
    const slash = given.indexOf('/')
    if (slash < 1) throw new Usage('NEO4J_AUTH has to be "none" or of the form neo4j/password.')
    auth = { username: given.slice(0, slash), password: given.slice(slash + 1) }
  }
  const http = flags['http-port'] === 'off' ? false : port(flags['http-port'], 'http-port')
  const boltPort = port(flags['bolt-port'], 'bolt-port'), timeout = duration(flags.timeout)
  if (flags.readers !== undefined && flags.readers !== 'auto' && !(/^\d+$/.test(flags.readers) && Number(flags.readers) <= 256)) throw new Usage('--readers has to be "auto" or a number from 0 to 256.')
  const readers = flags.readers === undefined || flags.readers === 'auto' ? 'auto' : Number(flags.readers)
  const log = (level: string, message: string): void => (level === 'error' ? console.error : console.log)(`${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${message}`)
  const s = await startServer({
    log, readers, ...(path === undefined ? {} : { path }), ...(flags.host === undefined ? {} : { host: flags.host }), ...(boltPort === undefined ? {} : { boltPort }), ...(http === undefined ? {} : { httpPort: http }), ...(auth === undefined ? {} : { auth }),
    ...(flags['tls-cert'] === undefined ? {} : { tls: { cert: readFileSync(flags['tls-cert']), key: readFileSync(flags['tls-key']!) } }), ...(flags.advertise === undefined ? {} : { advertisedAddress: flags.advertise }),
    ...(flags['allow-origin'] === undefined ? {} : { allowedOrigins: flags['allow-origin'].includes('*') ? '*' : flags['allow-origin'] }), ...(flags.import === undefined ? {} : { importDir: flags.import }), ...(timeout === undefined ? {} : { timeout }),
  })
  log('info', path === undefined ? 'Data is kept in memory and is gone when the server stops.' : `Data is in ${s.database.path}`)
  if (auth === false && flags.host !== undefined && !/^(127\.|localhost$|::1$)/.test(flags.host)) log('warn', 'Everyone who can reach this server can read and change all data, because authentication is off.')
  await new Promise<void>((resolve) => {
    let asked = false
    const stop = (): void => {
      if (asked) process.exit(1)
      asked = true
      log('info', 'Stopping')
      resolve()
    }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
  })
  await s.close()
  log('info', 'Stopped')
  return 0
}

async function backup(flags: Flags, target: string | undefined): Promise<number> {
  if (target === undefined) throw new Usage('Name the directory for the copy.')
  const db = await openExisting(flags.data ?? 'data')
  try {
    await db.backup(target)
  } finally {
    await db.close()
  }
  console.log(`Copied to ${target}`)
  return 0
}
/** Opens a database, and does not create one when the directory is mistyped. */
async function openExisting(path: string, options: { timeout?: number; importDir?: string } = {}): Promise<EmbeddedDatabase> {
  const { readdir } = await import('node:fs/promises')
  const files = await readdir(path).catch(() => [])
  if (!files.some((f) => /^(log-\d+\.wal|snapshot-\d+\.db)$/.test(f))) throw new Error(`There is no database in ${path}.`)
  return await openDatabase({ path, ...options })
}
async function setPassword(flags: Flags, user: string): Promise<number> {
  const dir = flags.data ?? 'data'
  // A running server keeps the users in memory and would write over the change.
  const db = await openExisting(dir)
  try {
    const password = flags.password ?? process.env['NEO4J_PASSWORD'] ?? (await askSecret('New password: '))
    const users = await Users.open(join(dir, 'auth.json'), { username: 'neo4j', password: 'neo4j', changeRequired: true })
    await users.setPassword(user, password)
  } finally {
    await db.close()
  }
  console.log(`The password of ${user} is set.`)
  return 0
}

/** Asks on the terminal without showing what is typed. */
async function askSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) throw new Usage('Set the password in NEO4J_PASSWORD.')
  process.stderr.write(prompt)
  const rl = createInterface({ input: process.stdin, output: new Writable({ write: (_c, _e, done) => done() }), terminal: true })
  try {
    return await new Promise<string>((resolve, reject) => {
      rl.on('SIGINT', () => reject(new Error('Cancelled')))
      rl.question('', resolve)
    })
  } finally {
    rl.close()
    process.stderr.write('\n')
  }
}

// ---------------------------------------------------------------- statements
interface State {
  db: Database
  tx: Transaction | null
  params: Record<string, unknown>
  format: Format
  readOnly: boolean
  timeout: number | undefined
  running: AbortController | null
}
type Format = 'table' | 'csv' | 'json'

async function session(flags: Flags, statement: string | null, interactive: boolean): Promise<number> {
  const format = (flags.format ?? 'table') as Format
  if (!['table', 'csv', 'json'].includes(format)) throw new Usage('--format has to be table, csv or json.')
  if (flags.data !== undefined && (flags.url !== undefined || flags.user !== undefined)) throw new Usage('Use either --data or --url.')
  const timeout = duration(flags.timeout)
  let source = statement
  if (flags.file !== undefined) {
    if (statement !== null) throw new Usage('Use either --file or a statement.')
    source = readFileSync(flags.file, 'utf8')
  }
  const params = (flags.param ?? []).map((p) => {
    const at = p.indexOf('=')
    if (at < 1) throw new Usage(`--param has to be of the form name=value, not ${JSON.stringify(p)}.`)
    return [p.slice(0, at), p.slice(at + 1)] as const
  })
  const fromStdin = source === null && !interactive
  if (fromStdin && process.stdin.isTTY) interactive = true
  const db = flags.data !== undefined ? await openExisting(flags.data, { ...(flags.import === undefined ? {} : { importDir: flags.import }) }) : await signIn(flags)
  const state: State = { db, tx: null, params: {}, format, readOnly: flags['read-only'] ?? false, timeout, running: null }
  try {
    for (const [name, value] of params) await setParam(state, name, value)
    if (interactive) return await shell(state, flags)
    process.on('SIGINT', () => (state.running ? state.running.abort(new Error('Stopped')) : process.exit(130)))
    if (source !== null) {
      for (const s of splitAll(source)) await run(state, s)
      return 0
    }
    let rest = ''
    for await (const part of process.stdin.setEncoding('utf8') as AsyncIterable<string>) {
      const { statements, rest: left } = split(rest + part)
      rest = left
      for (const s of statements) await run(state, s)
    }
    for (const s of splitAll(rest)) await run(state, s)
    return 0
  } finally {
    await state.tx?.rollback()
    await db.close()
  }
}
async function signIn(flags: Flags): Promise<Client> {
  const url = flags.url ?? process.env['NEO4J_URI'] ?? 'bolt://localhost:7687'
  const username = flags.user ?? process.env['NEO4J_USERNAME'] ?? 'neo4j'
  const database = flags.database === undefined ? {} : { database: flags.database }
  const password = flags.password ?? process.env['NEO4J_PASSWORD']
  const userAgent = 'neo4j-ts'
  if (password !== undefined) return await connect(url, { auth: { username, password }, userAgent, ...database })
  try {
    // Servers without authentication need no password.
    return await connect(url, { userAgent, ...database })
  } catch (e) {
    if (!(e instanceof Neo4jError) || !e.code.startsWith('Neo.ClientError.Security.') || !process.stdin.isTTY) throw e
    return await connect(url, { auth: { username, password: await askSecret(`Password of ${username}: `) }, userAgent, ...database })
  }
}

/** Takes text apart at the semicolons that end statements. What follows the last one is `rest`. */
export function split(text: string): { statements: string[]; rest: string } {
  const statements: string[] = []
  let from = 0
  // Strings, quoted names and comments may contain semicolons. Those that are not closed run to the end.
  for (const m of text.matchAll(/'(?:\\[^]|[^'\\])*(?:'|$)|"(?:\\[^]|[^"\\])*(?:"|$)|`(?:``|[^`])*(?:`|$)|\/\/[^\n]*|\/\*[^]*?(?:\*\/|$)|;/g)) {
    if (m[0] !== ';') continue
    statements.push(text.slice(from, m.index))
    from = m.index + 1
  }
  return { statements: statements.filter(hasContent), rest: text.slice(from) }
}
function splitAll(text: string): string[] {
  const { statements, rest } = split(text)
  return hasContent(rest) ? [...statements, rest] : statements
}
const hasContent = (s: string): boolean => s.replace(/\/\/[^\n]*|\/\*[^]*?\*\//g, '').trim() !== ''

async function setParam(state: State, name: string, value: string): Promise<void> {
  const { rows } = await state.db.query<{ v: unknown }>(`RETURN (${value}) AS v`, state.params)
  state.params[name] = rows[0]!.v
}

async function run(state: State, text: string): Promise<void> {
  const started = performance.now()
  const on: Queryable = state.tx ?? state.db
  state.running = new AbortController()
  const stream = on.stream(text.trim(), state.params, { signal: state.running.signal, ...(state.readOnly ? { readOnly: true } : {}), ...(state.timeout === undefined ? {} : { timeout: state.timeout }) })
  const out = printer(state.format)
  try {
    for await (const row of stream) if (!(await out.row(row))) break
    await out.end()
  } catch (e) {
    await out.end()
    throw e
  } finally {
    state.running = null
  }
  if (state.format !== 'table') return
  const s = await stream.summary
  if (s.plan) printPlan(s.plan)
  const changes = Object.entries(s.counters).filter(([, n]) => n > 0).map(([k, n]) => {
    const [what, ...rest] = k.replace(/[A-Z]/g, (c) => ` ${c.toLowerCase()}`).split(' ')
    return `${n} ${n === 1 ? SINGULAR[what!] ?? what!.replace(/s$/, '') : what} ${rest.join(' ')}`
  })
  process.stderr.write(`${out.count} row${out.count === 1 ? '' : 's'}, ${Math.round(performance.now() - started)} ms${changes.length > 0 ? `; ${changes.join(', ')}` : ''}\n`)
  for (const n of s.notifications) process.stderr.write(`${n.severity === 'WARNING' ? 'Warning' : 'Note'}: ${n.statusDescription ? n.statusDescription.replace(/^\w+: /, '') : n.description}\n`)
}
const SINGULAR: Record<string, string> = { indexes: 'index', properties: 'property' }
function printPlan(p: import('./api.ts').PlanDescription, depth = 0): void {
  const rows = p.rows === undefined ? '' : `, ${p.rows} rows`
  process.stdout.write(`${'  '.repeat(depth)}${p.operator}${p.details ? ` ${p.details}` : ''} (about ${Math.round(p.estimatedRows)} rows${rows})\n`)
  for (const c of p.children) printPlan(c, depth + 1)
}

// ---------------------------------------------------------------- output
/** Writes to the standard output and waits while a pipe is full. `false` when nobody reads it any more. */
async function write(text: string): Promise<boolean> {
  if (process.stdout.destroyed) return false
  if (process.stdout.write(text)) return true
  return await new Promise<boolean>((resolve) => {
    const end = (ok: boolean) => (): void => {
      process.stdout.off('drain', drained)
      process.stdout.off('close', closed)
      resolve(ok)
    }
    const drained = end(true), closed = end(false)
    process.stdout.on('drain', drained)
    process.stdout.on('close', closed)
  })
}
interface Printer {
  count: number
  row(r: Record<string, unknown>): Promise<boolean>
  end(): Promise<void>
}
const WIDTH_SAMPLE = 200
function printer(format: Format): Printer {
  let columns: string[] = []
  if (format !== 'table') {
    const p: Printer = {
      count: 0,
      row: async (r) => {
        let text = ''
        if (format === 'csv' && p.count === 0) text = `${(columns = Object.keys(r)).map(csvField).join(',')}\n`
        p.count++
        return await write(`${text}${format === 'csv' ? columns.map((c) => csvField(csvValue(r[c]))).join(',') : JSON.stringify(jsonValue(r))}\n`)
      },
      end: async () => {},
    }
    return p
  }
  // The first rows decide how wide the columns are.
  let held: string[][] = []
  let widths: number[] | null = null
  const line = (cells: readonly string[]): string => `| ${cells.map((c, i) => pad(c, widths![i]!)).join(' | ')} |\n`
  const rule = (): string => `+${widths!.map((w) => '-'.repeat(w + 2)).join('+')}+\n`
  const flush = async (): Promise<boolean> => {
    if (widths) return true
    widths = columns.map((c, i) => Math.max(1, width(c), ...held.map((r) => width(r[i]!))))
    const text = `${rule()}${line(columns)}${rule()}${held.map(line).join('')}`
    held = []
    return await write(text)
  }
  const p: Printer = {
    count: 0,
    row: async (r) => {
      if (p.count++ === 0) columns = Object.keys(r)
      const cells = columns.map((c) => show(r[c]).replaceAll('\n', '\\n'))
      if (widths) return await write(line(cells))
      held.push(cells)
      return held.length < WIDTH_SAMPLE || (await flush())
    },
    end: async () => {
      if (p.count === 0) return
      await flush()
      await write(rule())
    },
  }
  return p
}
/** Cells that a text takes up on a terminal. */
const width = (s: string): number => {
  let n = 0
  for (const { segment } of SEGMENTS.segment(s)) n += /\p{Extended_Pictographic}|[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/u.test(segment) ? 2 : 1
  return n
}
const SEGMENTS = new Intl.Segmenter()
const pad = (s: string, w: number): string => s + ' '.repeat(Math.max(w - width(s), 0))

const props = (p: object): string => (Object.keys(p).length === 0 ? '' : ` ${show(p)}`)
const name = (s: string): string => (/^[\p{L}_][\p{L}\p{N}_]*$/u.test(s) ? s : `\`${s.replaceAll('`', '``')}\``)
/** Prints a value the way it is written in Cypher. */
function show(v: unknown): string {
  if (typeof v === 'string') return `'${v.replace(/[\\']/g, '\\$&')}'`
  if (Array.isArray(v)) return `[${v.map(show).join(', ')}]`
  if (v instanceof Node) return `(${v.labels.map((l) => `:${name(l)}`).join('')}${props(v.properties)})`
  if (v instanceof Relationship) return `[:${name(v.type)}${props(v.properties)}]`
  if (v instanceof Path) return v.nodes.map((n, i) => {
    const r = v.relationships[i]
    if (!r) return show(n)
    return r.startNodeElementId === n.elementId ? `${show(n)}-${show(r)}->` : `${show(n)}<-${show(r)}-`
  }).join('')
  if (v instanceof Uint8Array) return `0x${Buffer.from(v).toString('hex')}`
  if (typeof v === 'object' && v !== null && Object.getPrototypeOf(v) === Object.prototype) return `{${Object.entries(v).map(([k, x]) => `${name(k)}: ${show(x)}`).join(', ')}}`
  return formatValue(v)
}
const csvValue = (v: unknown): string => (v === null ? '' : typeof v === 'string' ? v : show(v))
const csvField = (s: string): string => (/[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s)
function jsonValue(v: unknown): unknown {
  if (typeof v === 'bigint') return (JSON as unknown as { rawJSON(s: string): unknown }).rawJSON(String(v))
  if (Array.isArray(v)) return v.map(jsonValue)
  if (v instanceof Uint8Array) return Buffer.from(v).toString('base64')
  if (v instanceof Node) return { elementId: v.elementId, labels: v.labels, properties: jsonValue(v.properties) }
  if (v instanceof Relationship) return { elementId: v.elementId, type: v.type, startNodeElementId: v.startNodeElementId, endNodeElementId: v.endNodeElementId, properties: jsonValue(v.properties) }
  if (v instanceof Path) return { nodes: v.nodes.map(jsonValue), relationships: v.relationships.map(jsonValue) }
  if (typeof v === 'object' && v !== null && Object.getPrototypeOf(v) === Object.prototype) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, jsonValue(x)]))
  return v
}

// ---------------------------------------------------------------- shell
const SHELL_HELP = `End statements with a semicolon.
  :begin, :commit, :rollback   work in a transaction
  :param name => value         set a parameter; :params shows all
  :use database                switch to another database
  :format table|csv|json
  :exit
`
async function shell(state: State, flags: Flags): Promise<number> {
  const root = state.db
  if (process.stdin.isTTY) {
    if ('ping' in root) {
      const { server: product, address } = await (root as Client).ping()
      process.stdout.write(`Connected to ${product} at ${address}. `)
    }
    process.stdout.write('Type :help for help.\n')
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY ?? false, historySize: 1000 })
  let database = flags.database ?? ''
  let text = ''
  const prompt = (): void => {
    const p = `${database || 'neo4j'}${state.tx ? '#' : '>'} `
    rl.setPrompt(text === '' ? p : `${' '.repeat(p.length - 2)}| `)
    if (process.stdin.isTTY) rl.prompt()
  }
  rl.on('SIGINT', () => {
    if (state.running) state.running.abort(new Error('Stopped'))
    else if (text !== '' || rl.line !== '') {
      text = ''
      process.stdout.write('^C\n')
      rl.write(null, { ctrl: true, name: 'u' })
      prompt()
    } else rl.close()
  })
  const command = async (line: string): Promise<boolean> => {
    const [word, ...rest] = line.slice(1).replace(/;\s*$/, '').trim().split(/\s+/)
    const arg = rest.join(' ')
    switch (word) {
      case 'exit': case 'quit': return false
      case 'help': process.stdout.write(SHELL_HELP); break
      case 'begin':
        if (state.tx) throw new Error('There is an open transaction already.')
        state.tx = await state.db.begin(state.readOnly ? { readOnly: true } : {})
        break
      case 'commit': case 'rollback': {
        if (!state.tx) throw new Error('There is no open transaction. Start one with :begin.')
        const { tx } = state
        state.tx = null
        await tx[word]()
        break
      }
      case 'param': {
        const m = /^`?([^`=\s]+)`?\s*(?:=>|=|:)\s*([^]+)$/.exec(arg)
        if (!m) throw new Error('Write :param name => value')
        await setParam(state, m[1]!, m[2]!)
        break
      }
      case 'params': for (const [k, v] of Object.entries(state.params)) process.stdout.write(`${name(k)} => ${show(v)}\n`); break
      case 'use': {
        if (state.tx) throw new Error('End the transaction first.')
        if (!('database' in root)) throw new Error('These files hold one database.')
        const next = arg === '' ? root : (root as Client).database(arg)
        await next.query('SHOW DATABASES YIELD name LIMIT 0')
        state.db = next
        database = arg
        break
      }
      case 'format':
        if (!['table', 'csv', 'json'].includes(arg)) throw new Error('Write :format table, :format csv or :format json')
        state.format = arg as Format
        break
      default: throw new Error(`There is no command :${word}. Type :help for help.`)
    }
    return true
  }
  prompt()
  for await (const line of rl) {
    try {
      if (text === '' && line.trim().startsWith(':')) {
        if (!(await command(line.trim()))) break
      } else {
        const { statements, rest } = split(`${text}${line}\n`)
        text = hasContent(rest) ? rest : ''
        for (const s of statements) await run(state, s)
      }
    } catch (e) {
      text = ''
      console.error(describe(e))
      // An error has ended the transaction on the server.
      if (state.tx && e instanceof Neo4jError && !e.code.includes('.Statement.ParameterMissing')) {
        await state.tx.rollback()
        state.tx = null
        console.error('The transaction was rolled back.')
      }
    }
    prompt()
  }
  rl.close()
  return 0
}
