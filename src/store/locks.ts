import { Neo4jError } from '../errors.ts'

/**
 * How a transaction holds an entity.
 * - `use`: it must keep existing (an endpoint of a new relationship). Shared.
 * - `write`: labels and properties change. One at a time, together with `use`.
 * - `own`: deletes the entity or claims a unique value. Excludes everything else.
 */
export type LockMode = 'use' | 'write' | 'own'

/** Most locks have a single user, so further ones get a set only when needed. */
interface Lock {
  user: object | null
  more: Set<object> | null
  writer: object | null
  owner: object | null
  waiters: (() => void)[] | null
}

export interface LockHolder {
  readonly lockKeys: unknown[]
  /** Holders this one is waiting for. */
  waitingFor: Set<object> | null
}

/** Thrown before any change is made. The statement resumes at the same step once `ready` settles. */
export class LockWait {
  readonly ready: Promise<void>
  constructor(ready: Promise<void>) {
    this.ready = ready
  }
}

export class LockManager {
  readonly #locks = new Map<unknown, Lock>()

  get size(): number {
    return this.#locks.size
  }

  /** Takes a lock or throws {@link LockWait}; throws a transient error when waiting would deadlock. */
  acquire(holder: LockHolder, key: unknown, mode: LockMode): void {
    let lock = this.#locks.get(key)
    if (!lock) {
      lock = { user: mode === 'use' ? holder : null, more: null, writer: mode === 'write' ? holder : null, owner: mode === 'own' ? holder : null, waiters: null }
      this.#locks.set(key, lock)
      holder.lockKeys.push(key)
      return
    }
    if (lock.owner === holder) return
    const uses = lock.user === holder || (lock.more !== null && lock.more.has(holder))
    if (lock.owner !== null || (mode !== 'use' && lock.writer !== null && lock.writer !== holder) || (mode === 'own' && ((lock.user !== null && lock.user !== holder) || (lock.more !== null && lock.more.size > (uses && lock.user !== holder ? 1 : 0))))) {
      const blockers = new Set<object>()
      if (lock.owner) blockers.add(lock.owner)
      if (mode !== 'use' && lock.writer) blockers.add(lock.writer)
      if (mode === 'own') {
        if (lock.user) blockers.add(lock.user)
        if (lock.more) for (const u of lock.more) blockers.add(u)
      }
      blockers.delete(holder)
      throw this.#wait(holder, lock, blockers)
    }
    if (!uses && lock.writer !== holder) holder.lockKeys.push(key)
    if (mode === 'write') lock.writer = holder
    else if (mode === 'own') lock.owner = holder
    else if (!uses) {
      if (lock.user === null) lock.user = holder
      else (lock.more ??= new Set()).add(holder)
    }
  }

  #wait(holder: LockHolder, lock: Lock, blockers: Set<object>): LockWait {
    // Follow who waits for whom; reaching the holder again means nobody could proceed.
    const seen = new Set<object>()
    const queue = [...blockers]
    while (queue.length > 0) {
      const b = queue.pop()!
      if (b === holder) {
        throw new Neo4jError(
          'Neo.TransientError.Transaction.DeadlockDetected',
          "The transaction can't acquire a lock because another transaction holds it while waiting for this one. Run the transaction again.",
          { gqlStatus: '50N05', description: 'error: general processing exception - deadlock detected. Deadlock detected while trying to acquire locks. See log for more details.' },
        )
      }
      if (seen.has(b)) continue
      seen.add(b)
      const next = (b as LockHolder).waitingFor
      if (next) queue.push(...next)
    }
    holder.waitingFor = blockers
    return new LockWait(
      new Promise<void>((resolve) => {
        ;(lock.waiters ??= []).push(() => {
          holder.waitingFor = null
          resolve()
        })
      }),
    )
  }

  releaseAll(holder: LockHolder): void {
    holder.waitingFor = null
    for (const key of holder.lockKeys) {
      const lock = this.#locks.get(key)
      if (!lock) continue
      if (lock.user === holder) lock.user = null
      else lock.more?.delete(holder)
      if (lock.writer === holder) lock.writer = null
      if (lock.owner === holder) lock.owner = null
      const { waiters } = lock
      lock.waiters = null
      if (lock.user === null && (lock.more === null || lock.more.size === 0) && !lock.writer && !lock.owner) this.#locks.delete(key)
      if (waiters !== null) for (const wake of waiters) wake()
    }
    holder.lockKeys.length = 0
  }
}
