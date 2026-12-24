const PAGE_BITS = 12
const PAGE_SIZE = 1 << PAGE_BITS
const PAGE_MASK = PAGE_SIZE - 1

/** Records by id, in pages. Ids are never reused, so empty pages are dropped. */
export class RecordTable<T extends { id: number }> {
  readonly pages: ((T | null)[] | undefined)[] = []
  readonly #live: number[] = []
  size = 0

  get(id: number): T | null {
    const page = this.pages[Math.floor(id / PAGE_SIZE)]
    return page === undefined ? null : (page[id & PAGE_MASK] ?? null)
  }
  set(record: T): void {
    const p = Math.floor(record.id / PAGE_SIZE)
    let page = this.pages[p]
    if (page === undefined) {
      while (this.pages.length < p) this.pages.push(undefined)
      this.pages[p] = page = new Array<T | null>(PAGE_SIZE).fill(null)
      this.#live[p] = 0
    }
    if (page[record.id & PAGE_MASK] === null) {
      this.size++
      this.#live[p]!++
    }
    page[record.id & PAGE_MASK] = record
  }
  delete(id: number): void {
    const p = Math.floor(id / PAGE_SIZE)
    const page = this.pages[p]
    if (page === undefined || page[id & PAGE_MASK] === null) return
    page[id & PAGE_MASK] = null
    this.size--
    if (--this.#live[p]! === 0) this.pages[p] = undefined
  }
  cursor(): TableCursor<T> {
    return new TableCursor(this)
  }
  *[Symbol.iterator](): Generator<T> {
    const c = this.cursor()
    for (let r = c.next(); r !== null; r = c.next()) yield r
  }
}

export interface Cursor<T> {
  next(): T | null
}

/** Walks a table in id order. Records may come and go while it is open. */
export class TableCursor<T extends { id: number }> implements Cursor<T> {
  readonly #table: RecordTable<T>
  #page = 0
  #slot = 0
  constructor(table: RecordTable<T>) {
    this.#table = table
  }
  next(): T | null {
    const pages = this.#table.pages
    while (this.#page < pages.length) {
      const page = pages[this.#page]
      if (page !== undefined) {
        while (this.#slot < PAGE_SIZE) {
          const r = page[this.#slot++]
          if (r) return r
        }
      }
      this.#page++
      this.#slot = 0
    }
    return null
  }
}

/** Set of ids with one bit per id, read back in id order. */
export class IdBitmap {
  readonly pages: (Uint32Array | undefined)[] = []
  size = 0

  add(id: number): void {
    const p = Math.floor(id / PAGE_SIZE)
    let page = this.pages[p]
    if (page === undefined) {
      while (this.pages.length < p) this.pages.push(undefined)
      this.pages[p] = page = new Uint32Array(PAGE_SIZE / 32 + 1)
    }
    const slot = id & PAGE_MASK
    const word = slot >>> 5, bit = 1 << (slot & 31)
    if ((page[word]! & bit) === 0) {
      page[word]! |= bit
      page[PAGE_SIZE / 32]!++
      this.size++
    }
  }
  delete(id: number): void {
    const p = Math.floor(id / PAGE_SIZE)
    const page = this.pages[p]
    if (page === undefined) return
    const slot = id & PAGE_MASK
    const word = slot >>> 5, bit = 1 << (slot & 31)
    if ((page[word]! & bit) !== 0) {
      page[word]! &= ~bit
      this.size--
      if (--page[PAGE_SIZE / 32]! === 0) this.pages[p] = undefined
    }
  }
  has(id: number): boolean {
    const page = this.pages[Math.floor(id / PAGE_SIZE)]
    const slot = id & PAGE_MASK
    return page !== undefined && (page[slot >>> 5]! & (1 << (slot & 31))) !== 0
  }
}

/** Resolves the ids of a bitmap to records, in id order. */
export class BitmapCursor<T extends { id: number }> implements Cursor<T> {
  readonly #bits: IdBitmap
  readonly #table: RecordTable<T>
  #page = 0
  #word = -1
  #rest = 0
  constructor(bits: IdBitmap, table: RecordTable<T>) {
    this.#bits = bits
    this.#table = table
  }
  next(): T | null {
    const pages = this.#bits.pages
    for (;;) {
      while (this.#rest !== 0) {
        const low = this.#rest & -this.#rest
        this.#rest ^= low
        const slot = this.#word * 32 + (31 - Math.clz32(low))
        const r = this.#table.get(this.#page * PAGE_SIZE + slot)
        if (r !== null) return r
      }
      if (this.#page >= pages.length) return null
      const page = pages[this.#page]
      if (page === undefined || ++this.#word >= PAGE_SIZE / 32) {
        this.#page++
        this.#word = -1
      } else this.#rest = page[this.#word]!
    }
  }
}
