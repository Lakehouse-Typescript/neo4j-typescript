import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { split } from '../src/cli.ts'
import { startServer } from '../src/server.ts'
import { tempDir } from './helpers.ts'

const CODE = `import { main } from ${JSON.stringify(new URL('../src/cli.ts', import.meta.url).href)}; process.exitCode = await main(process.argv.slice(2))`
interface Done { code: number | null; out: string; err: string }
function cli(args: string[], input = '', env: Record<string, string> = {}, name = 'neo4j-ts'): Promise<Done> {
  const p = spawn(process.execPath, ['--input-type=module', '--no-warnings', '-e', CODE, '--', join('bin', name), ...args], { env: { PATH: process.env['PATH'], ...env } })
  let out = '', err = ''
  p.stdout.setEncoding('utf8').on('data', (d: string) => (out += d))
  p.stderr.setEncoding('utf8').on('data', (d: string) => (err += d))
  p.stdin.on('error', () => {}).end(input)
  return new Promise((r) => p.on('close', (code) => r({ code, out, err })))
}
async function serve(t: TestContext): Promise<Record<string, string>> {
  const s = await startServer({ boltPort: 0, httpPort: false, auth: { password: 'correct-horse' }, log: () => {} })
  t.after(() => s.close())
  return { NEO4J_URI: s.boltUrl, NEO4J_PASSWORD: 'correct-horse' }
}

test('statements are taken apart at semicolons', () => {
  assert.deepEqual(split("RETURN ';' AS `a;b`; // c;\n/* d; */ RETURN \"\\\";\"; MATCH (n"), { statements: ["RETURN ';' AS `a;b`", " // c;\n/* d; */ RETURN \"\\\";\""], rest: ' MATCH (n' })
  assert.deepEqual(split(" ; ;\n// only a comment\n;RETURN 'open; "), { statements: [], rest: "RETURN 'open; " })
})

test('help and usage errors show the invoked command', async () => {
  for (const name of ['neo4j', 'neo4j-ts', 'neo4j-typescript']) {
    const help = await cli(['--help'], '', {}, name)
    assert.equal(help.code, 0)
    assert.ok(help.out.startsWith(`${name}: `))
    assert.ok(help.out.includes(`${name} query [cypher]`))
    assert.ok(help.out.includes(`${name} query 'RETURN 1 AS value'`))
    const invalid = await cli(['--unknown'], '', {}, name)
    assert.equal(invalid.code, 2)
    assert.ok(invalid.err.includes(`Run "${name} --help"`))
  }
})

test('query', async (t) => {
  const env = await serve(t)
  const [table, csv, json, bad, wrong, failed] = await Promise.all([
    cli(['query', "RETURN 'Zoë' AS name, null AS n, [1, 2.5] AS l"], '', env), cli(['query', '--format', 'csv', '-P', 'x=1+1'], 'RETURN $x AS x;\nRETURN \'a,"b"\' AS y, null AS z', env), cli(['query', '--format', 'json', "RETURN 9007199254740993 AS big, {a: date('2020-01-01')} AS m"], '', env),
    cli(['query', 'RETURN 1/0'], '', env), cli(['query', '--nope'], '', env), cli(['query', 'RETURN 1'], '', { ...env, NEO4J_PASSWORD: 'wrong' }),
  ])
  assert.deepEqual([table.code, table.out], [0, "+-------+------+----------+\n| name  | n    | l        |\n+-------+------+----------+\n| 'Zoë' | null | [1, 2.5] |\n+-------+------+----------+\n"])
  assert.deepEqual([csv.code, csv.out], [0, 'x\n2\ny,z\n"a,""b""",\n'])
  assert.deepEqual([json.code, json.out], [0, '{"big":9007199254740993,"m":{"a":"2020-01-01"}}\n'])
  assert.deepEqual([bad.code, bad.err], [1, 'Neo.ClientError.Statement.ArithmeticError: / by zero\n'])
  assert.equal(wrong.code, 2)
  assert.match(failed.err, /Unauthorized/)
})

test('shell', async (t) => {
  const env = await serve(t)
  const { code, out, err } = await cli(['shell', '--format', 'csv'], ":begin\nCREATE (:T);\nMATCH (n:T)\nRETURN count(*) AS a;\n:rollback\n:param d => date('2020-01-02')\nMATCH (n:T) WITH count(*) AS b RETURN b, $d.year AS y;\nRETURN 1/0;\n:nope\n:use system\nSHOW DEFAULT DATABASE YIELD name;\n:exit\nRETURN 5;\n", env)
  assert.deepEqual([code, out], [0, 'a\n1\nb,y\n0,2020\nname\nneo4j\n'])
  assert.match(err, /by zero[^]*no command :nope/)
})

test('server, backup and set-password', async (t) => {
  const dir = await tempDir(t), data = join(dir, 'data'), copy = join(dir, 'copy')
  const p = spawn(process.execPath, ['--input-type=module', '--no-warnings', '-e', CODE, '--', 'neo4j-ts', 'server', '--data', data, '--bolt-port', '0', '--http-port', 'off'], { env: { NEO4J_AUTH: 'ada/correct-horse' } })
  t.after(() => p.kill('SIGKILL'))
  let log = ''
  p.stderr.pipe(process.stderr)
  await new Promise<void>((r) => p.stdout.setEncoding('utf8').on('data', (d: string) => (log += d).includes('Data is in') && r()))
  const env = { NEO4J_URI: /bolt:\S+/.exec(log)![0].replace(',', ''), NEO4J_USERNAME: 'ada', NEO4J_PASSWORD: 'correct-horse' }
  await writeFile(join(dir, 'q.cypher'), 'CREATE (:A);\nCREATE (:A);')
  assert.equal((await cli(['query', '-f', join(dir, 'q.cypher')], '', env)).code, 0)
  assert.match((await cli(['backup', copy, '--data', data])).err, /in use/)
  const stopped = new Promise((r) => p.on('close', r))
  p.kill('SIGTERM')
  assert.equal(await stopped, 0)
  assert.equal((await cli(['backup', copy, '--data', data])).code, 0)
  assert.equal((await cli(['query', '--data', copy, '--format', 'csv', 'MATCH (n:A) RETURN count(*) AS c'])).out, 'c\n2\n')
  assert.equal((await cli(['set-password', 'ada', '--data', data], '', { NEO4J_PASSWORD: 'battery-staple' })).code, 0)
  assert.match((await cli(['query', '--data', join(dir, 'none'), 'RETURN 1'])).err, /There is no database/)
  assert.equal((await cli([])).code, 2)
})
