import * as fs from 'node:fs/promises'
import { dirname } from 'node:path'
import { crc32 } from 'node:zlib'
import { Neo4jError } from '../errors.ts'

/*
 * A file is a row of frames:
 *
 *   0  magic    4 bytes
 *   4  crc32    4 bytes, over everything after it
 *   8  length   4 bytes, of the payload
 *  12  flags    1 byte
 *  13  synced   6 bytes: everything in the file before this offset was on disk when the frame was written
 *  19  zero     1 byte
 *  20  payload
 *
 * `synced` tells a write that was cut off by a crash from damage. When a frame cannot be read and a later one
 * says that this place had reached the disk, the file is damaged and must not be silently cut.
 */
const MAGIC = 0x4e34_5446
export const FRAME_HEADER = 20
/** The payload ends in the middle of a transaction, which goes on in the next frame. */
export const PART = 1
/** Last frame of a snapshot. */
export const END = 2

export function frameHeader(payload: readonly Buffer[], flags: number, synced: number): Buffer {
  const h = Buffer.alloc(FRAME_HEADER)
  let length = 0
  for (const p of payload) length += p.length
  h.writeUInt32BE(MAGIC, 0)
  h.writeUInt32BE(length, 8)
  h[12] = flags
  h.writeUIntBE(synced, 13, 6)
  let crc = crc32(h.subarray(8))
  for (const p of payload) crc = crc32(p, crc)
  h.writeUInt32BE(crc, 4)
  return h
}

export const damaged = (path: string, what: string): Neo4jError =>
  new Neo4jError('Neo.DatabaseError.Database.UnableToStartDatabase', `${path} is damaged: ${what} Restore the data directory from a backup.`, { gqlStatus: '08N09' })

export interface Frame {
  payload: Buffer
  flags: number
  /** Offset of the byte after the frame. */
  end: number
}

/** Reads a file piece by piece, so that its size does not matter. */
class FileReader {
  readonly size: number
  readonly #handle: fs.FileHandle
  #buf: Buffer = Buffer.alloc(0)
  #at = 0
  constructor(handle: fs.FileHandle, size: number) {
    this.#handle = handle
    this.size = size
  }
  /** `length` bytes at `offset`, or `null` past the end. Valid until the next call. */
  async read(offset: number, length: number): Promise<Buffer | null> {
    if (offset + length > this.size) return null
    if (offset < this.#at || offset + length > this.#at + this.#buf.length) {
      const want = Math.min(Math.max(length, 4 << 20), this.size - offset)
      const buf = Buffer.allocUnsafeSlow(want)
      let got = 0
      while (got < want) {
        const { bytesRead } = await this.#handle.read(buf, got, want - got, offset + got)
        if (bytesRead === 0) return null
        got += bytesRead
      }
      this.#buf = buf
      this.#at = offset
    }
    return this.#buf.subarray(offset - this.#at, offset - this.#at + length)
  }
  async frame(offset: number): Promise<(Frame & { synced: number }) | null> {
    const h = await this.read(offset, FRAME_HEADER)
    if (!h || h.readUInt32BE(0) !== MAGIC) return null
    const length = h.readUInt32BE(8)
    const all = await this.read(offset, FRAME_HEADER + length)
    if (!all || crc32(all.subarray(8)) !== all.readUInt32BE(4)) return null
    return { payload: all.subarray(FRAME_HEADER), flags: all[12]!, synced: all.readUIntBE(13, 6), end: offset + FRAME_HEADER + length }
  }
  /** A length bit flip can make a complete final frame look like a short write. */
  async completeButDamaged(offset: number): Promise<boolean> {
    const header = await this.read(offset, FRAME_HEADER)
    if (!header) return false
    const available = this.size - offset - FRAME_HEADER
    const length = header.readUInt32BE(8)
    const magic = header.readUInt32BE(0) === MAGIC
    if (magic && length <= available) return true
    // For an invalid magic or oversized length, require independent evidence:
    // the stored checksum matches the bytes with the actual payload length.
    if (!magic && (length === 0 || length > available)) return false
    const actual = magic ? available : length
    const fields = Buffer.from(header.subarray(8))
    fields.writeUInt32BE(actual)
    let crc = crc32(fields)
    for (let pos = 0; pos < actual; pos += 4 << 20) {
      const chunk = await this.read(offset + FRAME_HEADER + pos, Math.min(4 << 20, actual - pos))
      if (!chunk) return false
      crc = crc32(chunk, crc)
    }
    return crc === header.readUInt32BE(4)
  }
  /** Looks for a readable frame after `from` that says that offset was on disk. */
  async provesSynced(from: number): Promise<boolean> {
    const magic = Buffer.alloc(4)
    magic.writeUInt32BE(MAGIC, 0)
    const STEP = 4 << 20
    for (let at = from + 1; at < this.size; at += STEP - 3) {
      const chunk = await this.read(at, Math.min(STEP, this.size - at))
      if (!chunk) return false
      const copy = Buffer.from(chunk)
      for (let i = copy.indexOf(magic); i >= 0; i = copy.indexOf(magic, i + 1)) {
        const f = await this.frame(at + i)
        if (f && f.synced > from) return true
      }
    }
    return false
  }
}

/** Reads the frames of a file. Returns the offset after the last complete one. */
export async function readFrames(path: string, each: (f: Frame) => void | Promise<void>): Promise<{ end: number; size: number }> {
  const handle = await fs.open(path, 'r')
  try {
    const { size } = await handle.stat()
    const reader = new FileReader(handle, size)
    let at = 0
    while (at < size) {
      const f = await reader.frame(at)
      if (!f) {
        if (await reader.completeButDamaged(at)) throw damaged(path, `the complete frame at byte ${at} has an invalid header or checksum.`)
        if (await reader.provesSynced(at)) throw damaged(path, `the data at byte ${at} cannot be read, although it had been written completely.`)
        break
      }
      await each(f)
      at = f.end
    }
    return { end: at, size }
  } finally {
    await handle.close()
  }
}

/** Makes sure that new, renamed and removed names in a directory survive a power cut. */
export async function syncDirectory(dir: string): Promise<void> {
  if (process.platform === 'win32') return
  const h = await fs.open(dir, 'r')
  try {
    await h.sync()
  } catch (e) {
    // Some file systems cannot do this and do not need it.
    if (!['EINVAL', 'ENOTSUP', 'EPERM', 'EISDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e
  } finally {
    await h.close()
  }
}

/** Writes a file that is either completely there or not at all. */
export async function writeAtomically(path: string, data: string | Buffer, mode = 0o600): Promise<void> {
  const tmp = `${path}.tmp`
  const h = await fs.open(tmp, 'w', mode)
  try {
    await h.writeFile(data)
    await h.sync()
  } finally {
    await h.close()
  }
  await fs.rename(tmp, path)
  await syncDirectory(dirname(path))
}

interface Entry {
  /** Pieces of one transaction. */
  parts: Buffer[]
  size: number
  resolve(): void
  reject(e: unknown): void
}
interface Turn {
  turn: () => Promise<void>
  resolve(): void
  reject(e: unknown): void
}

const JOIN_BELOW = 256 << 10
const BATCH = 16 << 20

export interface LogOptions {
  /** Waits for the disk before a commit is acknowledged. */
  fsync: boolean
  /** Data that has to come before anything else that is written now, or `null`. */
  preamble(): Buffer | null
  /** Called once when the file can no longer be trusted. */
  onFailure(e: Neo4jError): void
}

/** Appends transactions to a file. Those that arrive while the disk is busy go out together. */
export class LogWriter {
  #handle: fs.FileHandle
  #path: string
  /** End of the last complete batch. */
  #offset: number
  #synced: number
  readonly #options: LogOptions
  #queue: (Entry | Turn)[] = []
  #running: Promise<void> | null = null
  #timer: ReturnType<typeof setTimeout> | null = null
  failure: Neo4jError | null = null

  constructor(handle: fs.FileHandle, path: string, offset: number, options: LogOptions) {
    this.#handle = handle
    this.#path = path
    this.#offset = offset
    this.#synced = offset
    this.#options = options
  }
  get offset(): number {
    return this.#offset
  }
  get path(): string {
    return this.#path
  }

  append(parts: Buffer[]): Promise<void> {
    let size = 0
    for (const p of parts) size += p.length
    return new Promise<void>((resolve, reject) => this.#push({ parts, size, resolve, reject }))
  }
  /** Runs `turn` when everything appended so far is on disk, and before anything appended later. */
  turn(turn: () => Promise<void>): Promise<void> {
    return new Promise<void>((resolve, reject) => this.#push({ turn, resolve, reject }))
  }
  /** Goes on in another file. Only for use inside {@link turn}. */
  async moveTo(handle: fs.FileHandle, path: string, offset: number): Promise<void> {
    const old = this.#handle
    this.#handle = handle
    this.#path = path
    this.#offset = offset
    this.#synced = offset
    await old.close()
  }
  #push(e: Entry | Turn): void {
    if (this.failure) {
      e.reject(this.failure)
      return
    }
    this.#queue.push(e)
    this.#running ??= this.#run().finally(() => {
      this.#running = null
    })
  }
  async #run(): Promise<void> {
    // Lets commits of the same moment share one write.
    await null
    while (this.#queue.length > 0) {
      const first = this.#queue[0]!
      if ('turn' in first) {
        this.#queue.shift()
        try {
          if (this.failure) throw this.failure
          if (this.#synced < this.#offset) await this.#sync()
          await first.turn()
          first.resolve()
        } catch (e) {
          first.reject(e)
        }
        continue
      }
      const batch: Entry[] = []
      let size = 0
      while (this.#queue.length > 0) {
        const e = this.#queue[0]!
        if ('turn' in e || (batch.length > 0 && size + e.size > BATCH)) break
        batch.push(e)
        size += e.size
        this.#queue.shift()
      }
      try {
        await this.#writeBatch(batch)
        for (const e of batch) e.resolve()
      } catch (error) {
        for (const e of batch) e.reject(error)
      }
    }
  }
  async #writeBatch(batch: Entry[]): Promise<void> {
    if (this.failure) throw this.failure
    const out: Buffer[] = []
    let length = 0
    const frame = (payload: Buffer[], flags: number): void => {
      const h = frameHeader(payload, flags, this.#synced)
      out.push(h, ...payload)
      length += h.length + payload.reduce((n, p) => n + p.length, 0)
    }
    const before = this.#options.preamble()
    let joined: Buffer[] = before ? [before] : []
    let joinedSize = before?.length ?? 0
    const flush = (): void => {
      if (joined.length > 0) frame(joined, 0)
      joined = []
      joinedSize = 0
    }
    for (const e of batch) {
      if (e.parts.length > 1) {
        flush()
        e.parts.forEach((p, i) => frame([p], i < e.parts.length - 1 ? PART : 0))
        continue
      }
      if (joinedSize + e.size > JOIN_BELOW) flush()
      joined.push(e.parts[0]!)
      joinedSize += e.size
    }
    flush()
    try {
      await writeAll(this.#handle, out, this.#offset)
    } catch (e) {
      // Take back the half that was written, so that the next commit starts at a clean place.
      try {
        await this.#handle.truncate(this.#offset)
        await this.#handle.datasync()
      } catch (again) {
        throw this.#broken(again)
      }
      const code = (e as NodeJS.ErrnoException).code
      throw new Neo4jError(
        code === 'ENOSPC' || code === 'EDQUOT' ? 'Neo.TransientError.General.DatabaseUnavailable' : 'Neo.DatabaseError.Transaction.TransactionCommitFailed',
        code === 'ENOSPC' || code === 'EDQUOT' ? 'The disk is full. The transaction was not committed.' : `The transaction could not be written and was not committed: ${(e as Error).message}`,
        { gqlStatus: '2DN01', cause: e },
      )
    }
    this.#offset += length
    if (this.#options.fsync) await this.#sync()
    else this.#timer ??= setTimeout(() => {
      this.#timer = null
      void this.turn(async () => {}).catch(() => {})
    }, 1000).unref()
  }
  async #sync(): Promise<void> {
    const upTo = this.#offset
    try {
      await this.#handle.datasync()
    } catch (e) {
      throw this.#broken(e)
    }
    this.#synced = upTo
  }
  /** After a failed sync nobody knows what is on disk, so nothing more may be written. */
  #broken(e: unknown): Neo4jError {
    this.failure = new Neo4jError(
      'Neo.DatabaseError.General.UnknownError',
      `The disk reported an error while saving (${(e as Error).message}). The database only reads until it is opened again. The last transactions may or may not have been saved.`,
      { gqlStatus: '50N42', cause: e },
    )
    this.#options.onFailure(this.failure)
    return this.failure
  }
  async close(): Promise<void> {
    if (this.#timer) clearTimeout(this.#timer)
    await this.turn(async () => {}).catch(() => {})
    await this.#handle.close()
  }
}

export async function writeAll(handle: fs.FileHandle, buffers: Buffer[], offset: number): Promise<number> {
  let at = offset
  for (let i = 0; i < buffers.length; i += 512) {
    let rest = buffers.slice(i, i + 512)
    while (rest.length > 0) {
      const { bytesWritten } = await handle.writev(rest, at)
      at += bytesWritten
      let n = bytesWritten
      let k = 0
      while (k < rest.length && n >= rest[k]!.length) n -= rest[k++]!.length
      rest = rest.slice(k)
      if (n > 0) rest[0] = rest[0]!.subarray(n)
      if (bytesWritten === 0 && rest.length > 0) throw Object.assign(new Error('No bytes could be written'), { code: 'ENOSPC' })
    }
  }
  return at
}
