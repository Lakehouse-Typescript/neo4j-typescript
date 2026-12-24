import { createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { connect, createServer, type Server } from 'node:net'
import { join } from 'node:path'
import { Neo4jError } from '../errors.ts'

export interface DirectoryLock {
  release(): Promise<void>
}

const inUse = (dir: string): Neo4jError =>
  new Neo4jError('Neo.DatabaseError.Database.UnableToStartDatabase', `The data directory ${dir} is in use by another process, or is open twice in this one. Only one database can have it open.`, { gqlStatus: '08N09' })

/**
 * Keeps two processes from opening one data directory. The lock is a socket in the directory: the
 * system closes it when its process ends, whatever the reason, so a crash leaves nothing to clean up.
 */
export async function lockDirectory(dir: string): Promise<DirectoryLock> {
  if (process.platform === 'win32') {
    const server = await listen(`\\\\.\\pipe\\neo4j-typescript-${createHash('sha256').update((await fs.realpath(dir)).toLowerCase()).digest('hex').slice(0, 32)}`)
    if (!server) throw inUse(dir)
    return { release: () => close(server) }
  }
  // Socket paths hold about 100 bytes. An open directory gives a short name for a long one.
  const handle = await fs.open(dir, 'r')
  const place = process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : dir
  const socket = `${place}/lock.sock`
  try {
    let server = await listen(socket).catch((e: NodeJS.ErrnoException) => {
      if (['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EACCES', 'EINVAL', 'ENAMETOOLONG', 'ENOENT', 'ENOSYS'].includes(e.code ?? '')) return 'unsupported' as const
      throw e
    })
    if (server === 'unsupported') {
      const release = await lockWithFile(dir)
      await handle.close()
      return { release }
    }
    if (server === null) {
      if (await answers(socket)) throw inUse(dir)
      // Left behind by a process that was killed. Only one process at a time may clear it.
      await exclusively(join(dir, 'lock.clearing'), async () => {
        if (await answers(socket)) throw inUse(dir)
        await fs.rm(join(dir, 'lock.sock'), { force: true })
        server = (await listen(socket)) as Server | null
      })
      if (server === null) throw inUse(dir)
    }
    const held = server as Server
    return {
      release: async () => {
        await close(held)
        await handle.close()
      },
    }
  } catch (e) {
    await handle.close()
    throw e
  }
}

/** Resolves to `null` when the address is taken. */
function listen(path: string): Promise<Server | null> {
  return new Promise((resolve, reject) => {
    const server = createServer((s) => s.destroy())
    server.once('error', (e: NodeJS.ErrnoException) => (e.code === 'EADDRINUSE' ? resolve(null) : reject(e)))
    server.listen({ path, exclusive: true }, () => {
      server.unref()
      resolve(server)
    })
  })
}
const close = (s: Server): Promise<void> => new Promise((r) => void s.close(() => r()))

/** Whether a process listens on the socket. It answers even when that process is busy. */
function answers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ path })
    s.once('connect', () => {
      s.destroy()
      resolve(true)
    })
    s.once('error', (e: NodeJS.ErrnoException) => resolve(e.code === 'EAGAIN'))
  })
}

async function exclusively(path: string, work: () => Promise<void>): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await fs.mkdir(path)
      break
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      const age = await fs.stat(path).then((s) => Date.now() - s.mtimeMs, () => 0)
      if (age > 5000) await fs.rmdir(path).catch(() => {})
      else if (i > 200) throw e
      else await new Promise((r) => setTimeout(r, 25 + Math.random() * 25))
    }
  }
  try {
    await work()
  } finally {
    await fs.rmdir(path).catch(() => {})
  }
}

/** For file systems without sockets: a file with the process id. */
async function lockWithFile(dir: string): Promise<() => Promise<void>> {
  const path = join(dir, 'lock.pid')
  const mine = `${process.pid} ${randomBytes(8).toString('hex')}`
  for (let i = 0; i < 3; i++) {
    try {
      await fs.writeFile(path, mine, { flag: 'wx' })
      return () => fs.rm(path, { force: true })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
    const other = Number((await fs.readFile(path, 'utf8').catch(() => '')).split(' ')[0])
    if (other > 0) {
      try {
        process.kill(other, 0)
        throw inUse(dir)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw inUse(dir)
      }
    }
    await exclusively(join(dir, 'lock.clearing'), async () => {
      const now = Number((await fs.readFile(path, 'utf8').catch(() => '')).split(' ')[0])
      if (now === other || !(now > 0)) await fs.rm(path, { force: true })
    })
  }
  throw inUse(dir)
}
