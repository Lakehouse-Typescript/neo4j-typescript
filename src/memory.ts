import { GCProfiler, getHeapSpaceStatistics, getHeapStatistics } from 'node:v8'
import { Neo4jError } from './errors.ts'

/*
 * When the memory of a thread is full, Node ends the whole process. So a statement that keeps too much has to be ended
 * before. How much is used says little, as most of it may be garbage. How much a full garbage collection has left does.
 */

/** Room for new objects, which is part of the limit that Node states. */
const YOUNG = (Number(process.versions.node.split('.')[0]) < 24 ? 48 : 192) << 20
const limit = getHeapStatistics().heap_size_limit
/** Most that this thread can keep. */
export const most = Math.max(limit - YOUNG, limit * 0.35)
/** What is left free has to be enough until the next look, for the next larger table of a map, and for all new objects to stay. */
const HIGH = Math.max(Math.min(0.8 * most, most - YOUNG), 0.5 * most)
const FULL = Math.max(Math.min(0.9 * most, most - YOUNG * 0.5), HIGH)
const WATCH = 0.5 * most
const EVERY_MS = 10
/** Bytes of large lists after which to look, however few rows they were made for. */
const EVERY_BYTES = Math.min(0.04 * most, 128 << 20)

let profiler: GCProfiler | null = null
/** What was in use after the last full collection. */
let kept = 0
/** Counts the full collections that were seen. */
let collections = 0
let next = 0
/** When statements began to wait for the next collection. */
let waiting = 0
const WAIT_MS = 10
const MOST_WAIT_MS = 3000
/** Bytes of large lists since the last look. */
let listed = 0
/** The statement that is running now. */
let current: MemoryWatch | null = null

/** The query needs more memory than there is. */
export class TooLarge extends Neo4jError {
  constructor(message = 'The query needs more memory than there is.') {
    super('Neo.TransientError.General.OutOfMemoryError', message, { gqlStatus: '50N42' })
  }
}

function keepsOver(bytes: number): boolean {
  const now = performance.now()
  if (now >= next) look(now)
  return kept > bytes && getHeapStatistics().used_heap_size > bytes
}
/** Whether a copy of the graph leaves too little room for statements. */
export const copyTooLarge = (): boolean => keepsOver(HIGH)
/**
 * Throws when the graph leaves no room for what a transaction adds to it. The records are there already, but not their
 * places in the lists and indexes. Reading and deleting still work then, which they would not after a crash.
 */
export function roomForGraph(nodes: number, relationships: number): void {
  const bytes = 80 * nodes + 400 * relationships
  if (keepsOver(FULL) || (bytes > 16 << 20 && getHeapStatistics().used_heap_size + bytes > 0.95 * most)) {
    throw new TooLarge(`The memory of this process, ${Math.round(most / 2 ** 20)} MB, is full. Try again when other statements have ended, delete something, or start Node.js with a larger --max-old-space-size.`)
  }
}

function look(now: number): number {
  next = now + EVERY_MS
  listed = 0
  const used = getHeapStatistics().used_heap_size
  if (profiler !== null) {
    for (const s of profiler.stop()?.statistics ?? []) if (s.gcType === 'MarkSweepCompact') {
      kept = s.afterGC.heapStatistics.usedHeapSize
      collections++
      waiting = 0
    }
    profiler = null
  }
  if (used > WATCH) {
    profiler = new GCProfiler()
    profiler.start()
  }
  return used
}

/**
 * Memory that is taken for objects that are not new, whether they still fill it or not. V8 begins to collect at the
 * latest when it gets halfway from what was kept to the limit, and gives up when it gets there.
 */
function taken(): number {
  let n = 0
  for (const s of getHeapSpaceStatistics()) if (!s.space_name.startsWith('new_')) n += s.space_size
  return n
}

/** Watches the memory for one statement. */
export class MemoryWatch {
  /** What was kept when the statement was first looked at, as far as is known. */
  #before = -1
  #seen = 0

  /** To be called when the statement goes on after others have run. */
  enter(): void {
    current = this
  }
  /**
   * Throws when what is kept no longer leaves enough room, and has grown since this statement began. Returns for how
   * many milliseconds the statement should wait, because it fills the memory faster than the collection gets on.
   */
  check(now: number): number {
    if (now < next && this.#before >= 0) return 0
    return this.look(now)
  }
  look(now: number): number {
    const used = look(now)
    if (this.#before < 0) {
      this.#before = collections > 0 ? Math.min(used, kept) : used
      this.#seen = collections
    } else if (collections !== this.#seen || used > 0.95 * most) {
      this.#seen = collections
      // What ended statements had kept may not have been collected before.
      this.#before = Math.min(this.#before, kept)
      // The less is left, the less it may have grown.
      if (kept > HIGH && kept > this.#before + 0.1 * (most - kept)) throw new TooLarge()
    }
    if (used < WATCH || taken() < Math.min(kept + 0.7 * (most - kept), most - YOUNG / 2)) return 0
    if (waiting === 0) waiting = now
    else if (now - waiting > MOST_WAIT_MS) return 0
    return WAIT_MS
  }
}
/** Throws when there is no room for one more object of this size. */
export function room(bytes: number): void {
  if (getHeapStatistics().used_heap_size + bytes > 0.95 * most) throw new TooLarge()
}
/** To be called before a Map or Set of this size gets one more entry, which may need a table twice as large. */
export function grow(size: number): void {
  if (size < 1 << 19 || (size & (size - 1)) !== 0) return
  // There is no larger table.
  if (size >= 1 << 24) throw new TooLarge()
  room(56 * size)
}
/** Counts a list that was made or is about to be. */
export function countList(length: number): void {
  if (length < 4096) return
  if (length > 1 << 19) room(8 * length)
  listed += 8 * length
  if (listed > EVERY_BYTES) current?.look(performance.now())
}
