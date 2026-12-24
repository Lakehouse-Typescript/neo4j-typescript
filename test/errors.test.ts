import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import neo4j from 'neo4j-driver'
import { connect } from '../src/client/index.ts'
import type { Neo4jError } from '../src/index.ts'
import { type Server, startServer } from '../src/server.ts'

async function serve(t: TestContext): Promise<Server> {
  const s = await startServer({ boltPort: 0, httpPort: false, auth: false, log: () => {} })
  t.after(() => s.close())
  return s
}

type At = [line: number, column: number, offset: number] | null
type Recorded = [query: string, code: string, message: string, gqlStatus: string, description: string, at: At, cause: string | null, causeDescription: string | null, causeAt: At]
interface DriverError {
  code: string
  message: string
  gqlStatus: string
  gqlStatusDescription: string
  diagnosticRecord?: { _position?: { line: number; column: number; offset: number } }
  cause?: DriverError
}

// Recorded from Neo4j 2026.11 with the same driver.
test('errors have the code, text, GQL status, cause and position that Neo4j gives them', async (t) => {
  const s = await serve(t)
  const driver = neo4j.driver(s.boltUrl, undefined, { disableLosslessIntegers: true })
  t.after(() => driver.close())
  const at = (e: DriverError | undefined): At => {
    const p = e?.diagnosticRecord?._position
    return p ? [p.line, p.column, p.offset] : null
  }
  const session = driver.session()
  const wrong: unknown[] = []
  for (const [query, ...expected] of JSON.parse(readFileSync(new URL('fixtures/errors.json', import.meta.url), 'utf8')) as Recorded[]) {
    const tx = session.beginTransaction()
    try {
      await tx.run(query, { p: 1, s: 'x' })
      wrong.push([query, 'did not fail'])
    } catch (error) {
      const e = error as DriverError
      const got = [e.code, e.message.split('\n')[0], e.gqlStatus, e.gqlStatusDescription, at(e), e.cause?.gqlStatus ?? null, e.cause?.gqlStatusDescription ?? null, at(e.cause)]
      if (JSON.stringify(got) !== JSON.stringify(expected)) wrong.push([query, got, expected])
    } finally {
      await tx.close()
    }
  }
  await session.close()
  assert.deepEqual(wrong, [])
})

test('the typed client gets the position and the cause too', async (t) => {
  const s = await serve(t)
  const db = await connect(s.boltUrl)
  t.after(() => db.close())
  await assert.rejects(db.query('MATCH (n)\nRETURN m.x'), (e: Neo4jError) => {
    assert.deepEqual([e.code, e.gqlStatus, e.position], ['Neo.ClientError.Statement.SyntaxError', '42001', { offset: 17, line: 2, column: 8 }])
    assert.deepEqual([e.gqlCause?.gqlStatus, e.gqlCause?.description], ['42N62', 'error: syntax error or access rule violation - variable not defined. Variable `m` not defined.'])
    return true
  })
})

test('the status of a statement says whether there were rows', async (t) => {
  const s = await serve(t)
  const driver = neo4j.driver(s.boltUrl)
  t.after(() => driver.close())
  for (const [query, status] of [['RETURN 1 AS a', '00000'], ['UNWIND [] AS a RETURN a', '02000'], ['CREATE (:A)', '00001'], ['EXPLAIN RETURN 1 AS a', '00001']] as const) {
    assert.deepEqual((await driver.executeQuery(query)).summary.gqlStatusObjects.map((x) => x.gqlStatus), [status], query)
  }
})
