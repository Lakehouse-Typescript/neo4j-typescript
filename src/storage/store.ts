import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Packer } from '../bolt/packstream.ts'
import type { Storage } from '../engine.ts'
import { Neo4jError } from '../errors.ts'
import { Graph, lookupIndexes } from '../store/graph.ts'
import type { Transaction } from '../store/transaction.ts'
import { ChangeDecoder, ChangeEncoder, type FileHead, TokenWriter, writeSnapshot } from './changes.ts'
import { type DirectoryLock, lockDirectory } from './lock.ts'
import { damaged, END, frameHeader, LogWriter, PART, readFrames, syncDirectory, writeAll } from './log.ts'

export interface StoreOptions {
  /** Name for a new database. */
  name?: string
  /** Waits for the disk before a commit is acknowledged. Default `true`. */
  fsync?: boolean
  /** A snapshot is written when the log is longer than this and longer than the last snapshot. */
  checkpointBytes?: number
  /** Receives messages about recovery and checkpoints. */
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

/** Keeps a graph in a directory: a snapshot, and logs with every commit since. */
export class FileStorage implements Storage {
  readonly dir: string
  readonly graph: Graph
  readonly id: string
  readonly name: string
  readonly created: Date
  failure: Neo4jError | null = null
  readonly #options: Required<StoreOptions>
  readonly #lock: DirectoryLock
  readonly #encoder: ChangeEncoder
  #tokens: TokenWriter
  #log!: LogWriter
  #segment: number
  /** Oldest log that is still needed. */
  #oldest: number
  /** Bytes in the logs before the current one. */
  #before = 0
  #snapshotSize = 0
  /** Transactions that are being written or not applied yet. */
  readonly #active = new Set<Transaction>()
  #idle: (() => void)[] = []
  #checkpointing: Promise<void> | null = null
  #retryAt = 0
  #closed = false
  #stop = false

  private constructor(dir: string, options: Required<StoreOptions>, lock: DirectoryLock, graph: Graph, head: { id: string; name: string; created: number }, segment: number, oldest: number) {
    this.dir = dir
    this.#options = options
    this.#lock = lock
    this.graph = graph
    this.id = head.id
    this.name = head.name
    this.created = new Date(head.created)
    this.#encoder = new ChangeEncoder(graph)
    this.#tokens = new TokenWriter(graph)
    this.#segment = segment
    this.#oldest = oldest
  }

  /** Opens a directory, creating it when needed, and brings back what was committed. */
  static async open(path: string, options: StoreOptions = {}): Promise<FileStorage> {
    const dir = resolve(path)
    const all: Required<StoreOptions> = { name: 'neo4j', fsync: true, checkpointBytes: 64 << 20, log: () => {}, ...options }
    const made = await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    if (made !== undefined) await syncDirectory(resolve(made, '..'))
    const lock = await lockDirectory(dir)
    try {
      return await FileStorage.#recover(dir, all, lock)
    } catch (e) {
      await lock.release()
      throw e
    }
  }
  static async #recover(dir: string, options: Required<StoreOptions>, lock: DirectoryLock): Promise<FileStorage> {
    const names = await fs.readdir(dir)
    for (const n of names) if (n.endsWith('.tmp')) await fs.rm(join(dir, n), { force: true })
    const numbers = (kind: RegExp): number[] => names.flatMap((n) => (kind.exec(n) ? [Number(kind.exec(n)![1])] : [])).sort((a, b) => a - b)
    const snapshots = numbers(/^snapshot-(\d+)\.db$/)
    let logs = numbers(/^log-(\d+)\.wal$/)
    const graph = new Graph()
    if (snapshots.length === 0 && logs.length === 0) {
      for (const d of lookupIndexes()) graph.addIndex(d)
      const store = new FileStorage(dir, options, lock, graph, { id: randomUUID(), name: options.name, created: Date.now() }, 1, 1)
      store.#log = await store.#newLog(1)
      return store
    }
    const started = performance.now()
    const decoder = new ChangeDecoder(graph)
    const base = snapshots.at(-1) ?? 1
    // The first log begins with an empty graph, a snapshot names all indexes.
    if (snapshots.length === 0) for (const d of lookupIndexes()) decoder.indexes.set(d.name, d)
    let snapshotSize = 0
    const read = async (path: string, each: (flags: number) => void): Promise<{ end: number; size: number }> => {
      const pieces: Buffer[] = []
      let cut = 0
      let turn = performance.now()
      const { end, size } = await readFrames(path, async (f) => {
        if (f.flags & PART) {
          pieces.push(Buffer.from(f.payload))
          return
        }
        try {
          for (const p of pieces) decoder.apply(p)
          decoder.apply(f.payload)
        } catch (e) {
          throw damaged(path, `its content cannot be read (${(e as Error).message}).`)
        }
        pieces.length = 0
        cut = f.end
        each(f.flags)
        if (performance.now() - turn > 20) {
          await new Promise((r) => setImmediate(r))
          turn = performance.now()
        }
      })
      return { end: pieces.length > 0 ? cut : end, size }
    }
    if (snapshots.length > 0) {
      const path = join(dir, `snapshot-${base}.db`)
      let complete = false
      snapshotSize = (await read(path, (flags) => void (complete = (flags & END) !== 0))).size
      if (!complete) throw damaged(path, 'its end is missing.')
    }
    logs = logs.filter((n) => n >= base)
    let before = 0
    for (const [i, n] of logs.entries()) {
      const path = join(dir, `log-${n}.wal`)
      if (n !== base + i) throw damaged(join(dir, `log-${base + i}.wal`), 'the file is missing.')
      const { end, size } = await read(path, () => {})
      if (end < size) {
        if (i < logs.length - 1) throw damaged(path, `the data at byte ${end} cannot be read.`)
        options.log('warn', `Removed ${size - end} bytes of a transaction that was not completed from ${path}`)
        const h = await fs.open(path, 'r+')
        try {
          await h.truncate(end)
          await h.sync()
        } finally {
          await h.close()
        }
      }
      before += end
    }
    if (logs.length === 0) throw damaged(join(dir, `log-${base}.wal`), 'the file is missing.')
    const open = decoder.unexplained
    if (open) throw damaged(dir, `a change to ${open} has nothing to apply to.`)
    const last = logs.at(-1)!
    for (const d of decoder.constraints.values()) graph.addConstraint(d)
    for (const d of decoder.indexes.values()) graph.addIndex(d).filled = -1
    for (const index of graph.indexes.values()) {
      while (!graph.fillIndex(index, 50)) await new Promise((r) => setImmediate(r))
    }
    // Files that the last checkpoint no longer needed.
    for (const n of names) {
      const m = /^(?:snapshot-(\d+)\.db|log-(\d+)\.wal)$/.exec(n)
      if (m && Number(m[1] ?? m[2]) < base) await fs.rm(join(dir, n), { force: true })
    }
    const store = new FileStorage(dir, options, lock, graph, decoder.head!, last, base)
    store.#snapshotSize = snapshotSize
    const path = join(dir, `log-${last}.wal`)
    const handle = await fs.open(path, 'r+')
    const { size } = await handle.stat()
    store.#before = before - size
    store.#log = new LogWriter(handle, path, size, store.#logOptions())
    options.log('info', `Opened ${dir}: ${graph.nodes.size} nodes and ${graph.rels.size} relationships in ${Math.round(performance.now() - started)} ms`)
    return store
  }
  #logOptions(): ConstructorParameters<typeof LogWriter>[3] {
    return {
      fsync: this.#options.fsync,
      preamble: () => this.#tokens.fresh(),
      onFailure: (e) => {
        this.failure = e
        this.#options.log('error', e.message)
      },
    }
  }
  #head(kind: 'log' | 'snapshot', segment: number): FileHead {
    return { format: 1, kind, segment, id: this.id, name: this.name, created: this.created.getTime() }
  }
  async #startLog(segment: number): Promise<{ handle: fs.FileHandle; path: string; size: number }> {
    const path = join(this.dir, `log-${segment}.wal`)
    const handle = await fs.open(`${path}.tmp`, 'w+', 0o600)
    try {
      const out = new Packer(1024)
      this.#encoder.head(out, this.#head('log', segment))
      const payload = [Buffer.from(out.bytes())]
      const size = await writeAll(handle, [frameHeader(payload, 0, 0), ...payload], 0)
      await handle.sync()
      await fs.rename(`${path}.tmp`, path)
      await syncDirectory(this.dir)
      return { handle, path, size }
    } catch (e) {
      await handle.close()
      throw e
    }
  }
  async #newLog(segment: number): Promise<LogWriter> {
    const { handle, path, size } = await this.#startLog(segment)
    return new LogWriter(handle, path, size, this.#logOptions())
  }

  // ---------------------------------------------------------------- commits
  async write(tx: Transaction): Promise<Buffer[]> {
    if (this.failure) throw this.failure
    this.#active.add(tx)
    try {
      const changes = await this.#encoder.transaction(tx)
      await this.#log.append(changes)
      return changes
    } catch (e) {
      this.#done(tx)
      throw e
    }
  }
  applied(tx: Transaction): void {
    this.#done(tx)
    const size = this.#before + this.#log.offset
    if (size > this.#options.checkpointBytes && size > this.#snapshotSize && Date.now() >= this.#retryAt) void this.checkpoint().catch(() => {})
  }
  #done(tx: Transaction): void {
    this.#active.delete(tx)
    if (this.#idle.length > 0) {
      const waiting = this.#idle
      this.#idle = []
      for (const f of waiting) f()
    }
  }

  // ---------------------------------------------------------------- snapshots
  /** Writes the whole graph to a new snapshot, so that the logs before it can go. Commits continue meanwhile. */
  checkpoint(): Promise<void> {
    this.#checkpointing ??= this.#checkpoint()
      .catch((e: unknown) => {
        this.#retryAt = Date.now() + 60_000
        this.#options.log('error', `Writing a snapshot failed and will be tried again: ${(e as Error).message}`)
        throw e
      })
      .finally(() => {
        this.#checkpointing = null
      })
    return this.#checkpointing
  }
  async #checkpoint(): Promise<void> {
    if (this.#closed) throw new Neo4jError('Neo.TransientError.General.DatabaseUnavailable', 'The database is closed.', { gqlStatus: '08N09' })
    const started = performance.now()
    const { graph } = this
    const segment = this.#segment + 1
    let earlier = new Set<Transaction>()
    await this.#log.turn(async () => {
      const next = await this.#startLog(segment)
      this.#before += this.#log.offset
      this.#segment = segment
      this.#tokens = new TokenWriter(graph)
      await this.#log.moveTo(next.handle, next.path, next.size)
      earlier = new Set(this.#active)
    })
    // What the older logs hold must be in the graph before it is read.
    while ([...earlier].some((t) => this.#active.has(t))) await new Promise<void>((r) => this.#idle.push(r))

    const path = join(this.dir, `snapshot-${segment}.db`)
    const handle = await fs.open(`${path}.tmp`, 'w', 0o600)
    let at = 0
    try {
      let unsynced = 0
      await writeSnapshot(graph, this.#encoder, this.#head('snapshot', segment), async (payload, last) => {
        const end = await writeAll(handle, [frameHeader(payload, last ? END : 0, 0), ...payload], at)
        unsynced += end - at
        at = end
        if (unsynced > 32 << 20) {
          await handle.datasync()
          unsynced = 0
        }
        if (this.#stop) throw new Error('the database was closed')
      })
      await handle.sync()
      await handle.close()
    } catch (e) {
      await handle.close().catch(() => {})
      await fs.rm(`${path}.tmp`, { force: true })
      throw e
    }
    await fs.rename(`${path}.tmp`, path)
    await syncDirectory(this.dir)
    const old = this.#oldest
    this.#oldest = segment
    this.#before = 0
    this.#snapshotSize = at
    for (let n = old; n < segment; n++) {
      await fs.rm(join(this.dir, `log-${n}.wal`), { force: true })
      await fs.rm(join(this.dir, `snapshot-${n}.db`), { force: true })
    }
    this.#options.log('info', `Snapshot of ${graph.nodes.size} nodes and ${graph.rels.size} relationships written in ${Math.round(performance.now() - started)} ms (${at} bytes)`)
  }

  /** Copies the database to an empty directory while it is in use. */
  async backup(target: string): Promise<void> {
    const to = resolve(target)
    await fs.mkdir(to, { recursive: true, mode: 0o700 })
    if ((await fs.readdir(to)).length > 0) throw new Neo4jError('Neo.ClientError.Statement.ArgumentError', `The backup directory ${to} is not empty.`, { gqlStatus: '22N11' })
    await this.checkpoint()
    // No other snapshot may start and remove the files that are being copied.
    const copy = async (): Promise<void> => {
      const first = this.#oldest
      let last = 0
      let size = 0
      await this.#log.turn(async () => {
        last = this.#segment
        size = this.#log.offset
      })
      const put = async (name: string, length?: number): Promise<void> => {
        await fs.copyFile(join(this.dir, name), join(to, name))
        const h = await fs.open(join(to, name), 'r+')
        try {
          if (length !== undefined) await h.truncate(length)
          await h.sync()
        } finally {
          await h.close()
        }
      }
      for (let n = first; n <= last; n++) await put(`log-${n}.wal`, n === last ? size : undefined)
      await put(`snapshot-${first}.db`)
      // The users of a server, if there are any.
      await put('auth.json').catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e
      })
      await syncDirectory(to)
    }
    while (this.#checkpointing) await this.#checkpointing.catch(() => {})
    this.#checkpointing = copy().finally(() => {
      this.#checkpointing = null
    })
    await this.#checkpointing
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    this.#stop = true
    await this.#checkpointing?.catch(() => {})
    await this.#log.close()
    await this.#lock.release()
  }
}
