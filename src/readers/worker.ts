import { type MessagePort, parentPort, workerData } from 'node:worker_threads'
import { Unpacker } from '../bolt/packstream.ts'
import { Engine, type Execution, HEAVY_MS } from '../engine.ts'
import { ChangeDecoder } from '../storage/changes.ts'
import { copyTooLarge } from '../memory.ts'
import { Graph, type IndexDefinition } from '../store/graph.ts'
import { type RowWriter, rowWriter } from './format.ts'
import { flatten, NO_ROOM, type Reply, type Request, type Statement } from './messages.ts'
import { applyOrder } from './order.ts'

/*
 * A reader thread: a copy of the graph that follows the commits of the main thread, and runs statements that only read.
 */
const port: MessagePort = parentPort!
const { name, id } = workerData as { name: string; id: string }
const answer = (r: Reply, move: ArrayBuffer[] = []): void => port.postMessage(r, move)

/** Rows are sent in pieces of this size, of which only a few may be under way. */
const PIECE = 64 << 10
const AHEAD = 4

const graph = new Graph()
let engine: Engine | null = null
/** Commits that arrived before the graph was complete. */
let early: Uint8Array[] = []

/** These indexes are large, slow to build and not needed: statements that use them stay on the main thread. */
const skipped = (d: IndexDefinition): boolean => d.kind === 'VECTOR' || d.kind === 'FULLTEXT'
function addIndex(d: IndexDefinition): void {
  const index = graph.addIndex(d)
  index.filled = -1
  if (skipped(d)) index.failure = 'Only the main thread has this index.'
}
const decoder = new ChangeDecoder(graph, (c) => {
  // Until the graph is complete, the decoder only collects them.
  if (engine === null) return
  if (c.k === 'addIndex') addIndex(c.def)
  else if (c.k === 'dropIndex') graph.dropIndex(c.name)
  else if (c.k === 'addConstraint') graph.addConstraint(c.def)
  else graph.dropConstraint(c.name)
})

const buffer = (d: Uint8Array): Buffer => Buffer.from(d.buffer as ArrayBuffer, d.byteOffset, d.byteLength)

function change(data: Uint8Array): void {
  const b = buffer(data)
  for (let p = 0; p < b.length; ) {
    const n = b.readDoubleBE(p)
    p += 8
    decoder.apply(b.subarray(p, p + n))
    graph.commits++
    p += n
  }
}
function check(): void {
  if (copyTooLarge()) throw new Error(NO_ROOM)
  const lost = decoder.unexplained
  if (lost !== null) throw new Error(`The copy of the graph has a gap at ${lost}.`)
}
function complete(): void {
  for (const c of decoder.constraints.values()) graph.addConstraint(c)
  for (const d of decoder.indexes.values()) addIndex(d)
  // From here on the engine fills the indexes.
  engine = new Engine({ name, id, graph })
}

class Running {
  readonly run: Execution
  readonly out: RowWriter
  readonly #id: number
  #rows = 0
  #ahead = 0
  #go: (() => void) | null = null

  constructor(id: number, run: Execution, s: Statement) {
    this.#id = id
    this.run = run
    this.out = rowWriter(s.format)
    run.ctx.deadline = s.deadline
    run.ctx.timeoutAsked = s.timeoutAsked
    run.ctx.stop = s.stop
  }
  used(): void {
    this.#ahead--
    this.#go?.()
  }
  #send(): void {
    if (this.#rows === 0) return
    const data = this.out.take(), rows = this.#rows
    this.#rows = 0
    this.#ahead++
    // A small buffer may be part of one that others use.
    const own = typeof data !== 'string' && data.byteLength > PIECE / 2
    answer({ k: 'rows', id: this.#id, data, rows }, own ? [data.buffer as ArrayBuffer] : [])
  }
  /** Resolves to `true` when the statement has ended. */
  async pull(limit: number): Promise<boolean> {
    let left = limit
    const { run, out } = this
    try {
      for (;;) {
        const more = await run.pull(left, (values, ctx) => {
          left--
          this.#rows++
          out.add(values, ctx)
          return out.size < PIECE
        })
        // Stopping at the limit says nothing about the next row, but looking for it does.
        if (more && left > 0) {
          this.#send()
          while (this.#ahead >= AHEAD && run.ctx.abort === null) {
            await new Promise<void>((r) => (this.#go = r))
            this.#go = null
          }
          continue
        }
        const rest = more && (await run.pull(0, () => {}))
        this.#send()
        answer({ k: 'page', id: this.#id, more: rest, heavy: run.busyMs > HEAVY_MS, notifications: rest ? [] : [...run.notifications] })
        return !rest
      }
    } catch (e) {
      // The rows before an error still count.
      this.#send()
      answer({ k: 'failed', id: this.#id, error: flatten(e) })
      return true
    }
  }
  close(): void {
    this.run.cancel()
    this.#go?.()
  }
}
const statements = new Map<number, Running>()

async function start(m: Extract<Request, { k: 'run' }>): Promise<void> {
  // Indexes that the main thread may be using already.
  await engine!.indexesReady()
  const params = new Unpacker(buffer(m.params), { depth: Infinity }).value() as Map<string, unknown>
  const run = engine!.run(m.text, params, { user: m.user, readOnly: true, statementTime: m.statementTime, transactionTime: m.transactionTime })
  statements.set(m.id, new Running(m.id, run, m))
}
/** The start of each statement that has not started yet. */
const starting = new Map<number, Promise<void>>()

port.on('message', (m: Request) => {
  switch (m.k) {
    case 'graph':
      decoder.apply(buffer(m.data))
      if (copyTooLarge()) throw new Error(NO_ROOM)
      answer({ k: 'got' })
      return
    case 'complete':
      // Any of these may explain what an earlier one, or the snapshot, refers to.
      for (const c of early) change(c)
      check()
      early = []
      complete()
      return
    case 'order':
      applyOrder(graph, buffer(m.data))
      return
    case 'changes':
      if (engine === null) early.push(m.data)
      else {
        change(m.data)
        check()
      }
      // New indexes are filled by the engine.
      engine?.catchUp()
      return
    case 'ready':
      void engine!.indexesReady().then(() => answer({ k: 'ready' }))
      return
    case 'run': {
      const p = start(m).catch((e: unknown) => answer({ k: 'failed', id: m.id, error: flatten(e) })).finally(() => starting.delete(m.id))
      starting.set(m.id, p)
      return
    }
    case 'pull':
      void Promise.resolve(starting.get(m.id)).then(async () => {
        if (await statements.get(m.id)?.pull(m.limit)) statements.delete(m.id)
      })
      return
    case 'used':
      statements.get(m.id)?.used()
      return
    case 'close':
      void Promise.resolve(starting.get(m.id)).then(() => {
        statements.get(m.id)?.close()
        statements.delete(m.id)
      })
  }
})
