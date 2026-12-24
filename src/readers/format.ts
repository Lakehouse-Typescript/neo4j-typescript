import { Packer } from '../bolt/packstream.ts'
import { MessageWriter, writeEntity } from '../bolt/writer.ts'
import type { Exec } from '../cypher/exec.ts'
import { dataJson, plainJson, typedJson } from '../http/json.ts'

/** How a reader thread hands over rows: ready to be sent, so that the main thread has little to do with them. */
export type RowFormat =
  /** RECORD messages for a connection of this version. */
  | { k: 'bolt'; major: number; utc: boolean }
  /** Rows of the Query API, with commas between them. */
  | { k: 'json'; typed: boolean }
  /** Rows of the transaction API, with commas between them. */
  | { k: 'data'; contents: readonly string[] }
  /** Lists in PackStream, one after the other. */
  | { k: 'values' }

/** Takes rows that were computed elsewhere. */
export interface RowSink {
  readonly format: RowFormat
  /** The next rows follow once this has settled. */
  write(data: Uint8Array | string, rows: number): Promise<void> | void
}

export interface RowWriter {
  add(values: readonly unknown[], ctx: Exec): void
  /** Bytes or characters written since the last {@link take}. */
  readonly size: number
  take(): Uint8Array | string
}

const PIECE = 64 << 10

export function rowWriter(format: RowFormat): RowWriter {
  switch (format.k) {
    case 'bolt': {
      const out = new MessageWriter(format.major, format.utc)
      return { add: (values, ctx) => out.record(values, ctx), get size() { return out.packer.pos }, take: () => out.take(PIECE)! }
    }
    case 'values': {
      let ctx: Exec
      const p = new Packer(4096, { other: (_, v) => writeEntity(p, v, ctx, true) })
      return {
        add: (values, c) => {
          ctx = c
          p.list(values.length)
          for (const v of values) p.value(v)
        },
        get size() { return p.pos },
        take: () => {
          const data = p.bytes()
          p.buf = Buffer.allocUnsafe(p.buf.length > 4 * PIECE ? PIECE : p.buf.length)
          p.reset()
          return data
        },
      }
    }
    case 'json': case 'data': {
      let text = ''
      const json = format.k === 'json' && format.typed ? typedJson : plainJson
      const row = format.k === 'data' ? (values: readonly unknown[], ctx: Exec) => dataJson(values, ctx, format.contents) : (values: readonly unknown[], ctx: Exec) => rowsJson(values, ctx, json)
      return {
        add: (values, ctx) => void (text += (text === '' ? '' : ',') + row(values, ctx)),
        get size() { return text.length },
        take: () => {
          const all = text
          text = ''
          return all
        },
      }
    }
  }
}
export const rowsJson = (values: readonly unknown[], ctx: Exec, json: (v: unknown, ctx: Exec) => string): string => `[${values.map((v) => json(v, ctx)).join(',')}]`
