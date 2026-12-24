import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fails, open } from './helpers.ts'

const recorded = <T>(name: string): T[] => JSON.parse(readFileSync(new URL(`fixtures/${name}.json`, import.meta.url), 'utf8')) as T[]

// Recorded from Neo4j 2026.11. An answer that begins with `!` is an error: the end of its code and its GQL status.
test('patterns read and write dates, times and durations as in Neo4j', async (t) => {
  const db = await open(t)
  const wrong: string[] = []
  for (const [call, expected] of recorded<[string, string | null]>('patterns')) {
    const got = await db.query(`RETURN toString(${call}) AS v`).then((r) => r.rows[0]!.v, (e: { code: string; gqlStatus: string }) => `! ${e.code.split('.').at(-1)} ${e.gqlStatus}`)
    if (got !== expected) wrong.push(`${call}: ${String(got)} instead of ${expected}`)
  }
  assert.deepEqual(wrong, [])
})

test('what a pattern writes, the same pattern reads', async (t) => {
  const db = await open(t)
  const { rows } = await db.query(`
    UNWIND ['yyyy-MM-dd HH:mm:ss.SSSSSSSSSXXX', "d MMM uuuu, hh:mm:ss.SSSSSSSSS a X", "EEEE, d. MMMM yyyy 'at' H:m:s.SSSSSSSSS O", 'yyyyMMddHHmmssSSSSSSSSSxx', "YYYY-'W'ww-e N ZZZZ"] AS pattern
    UNWIND range(0, 400) AS i
    WITH pattern, datetime('1890-01-01T00:00:00.000000001-03:30') + duration({days: i * 181, seconds: i * 7919, nanoseconds: i * 86028121}) AS d
    WITH d, pattern, format(d, pattern) AS text WHERE datetime(text, pattern) <> d RETURN pattern, text LIMIT 3`)
  assert.deepEqual(rows, [])
  assert.deepEqual((await db.query(`UNWIND range(-50, 50) AS i WITH duration({months: i * 7, days: i * 11, seconds: i * 12345}) AS d
    WITH d, 'y M w d H m s' AS p WHERE duration(format(d, p), p) <> d RETURN d`)).rows, [])
})

test('text of time zones', async (t) => {
  const db = await open(t)
  const zone = async (at: string, pattern: string): Promise<unknown> => (await db.query(`RETURN format(datetime($at), $pattern) AS v`, { at, pattern })).rows[0]!.v
  assert.equal(await zone('2024-01-15T10:00[Europe/Paris]', 'z zzzz v'), 'CET Central European Standard Time CET')
  assert.equal(await zone('2024-07-15T10:00[America/New_York]', 'z zzzz v'), 'EDT Eastern Daylight Time ET')
  assert.equal(await zone('2024-07-15T10:00[Asia/Kolkata]', 'z VV O'), 'IST Asia/Kolkata GMT+5:30')
  assert.equal(await zone('2024-07-15T10:00[America/Sao_Paulo]', 'z'), 'GMT-03:00')
  assert.equal(await zone('2024-07-15T10:00+02:00', 'z VV'), '+02:00 +02:00')
  await fails(db.query(`RETURN datetime('2024-01-01 10:00 Mars/Base', 'yyyy-MM-dd HH:mm VV')`), 'Neo.ClientError.Statement.SyntaxError', /does not match input/)
  await fails(db.query(`RETURN date($d, 'yyyy')`, { d: 5 }), 'Neo.ClientError.Procedure.ProcedureCallFailed', /only be used in conjunction with a `STRING`/)
})
