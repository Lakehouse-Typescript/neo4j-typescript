import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { type DatabaseOptions, type EmbeddedDatabase, openDatabase } from '../src/index.ts'

/** A directory that is removed after the test. */
export async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'neo4j-ts-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** Checks the code of a rejection, and its message if given. */
export async function fails(p: Promise<unknown>, code: string, message?: RegExp): Promise<void> {
  await assert.rejects(p, (e: Error & { code?: string }) => {
    assert.equal(e.code, code, e.stack)
    if (message) assert.match(e.message, message)
    return true
  })
}
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** A database that is closed after the test. */
export async function open(t: TestContext, options: DatabaseOptions = {}): Promise<EmbeddedDatabase> {
  const db = await openDatabase(options)
  t.after(() => db.close())
  return db
}
