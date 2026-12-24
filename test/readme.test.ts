import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile, symlink, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { tempDir } from './helpers.ts'

const root = join(import.meta.dirname, '..')
const run = promisify(execFile)

test('the examples of the documentation compile and print what they say', async (t) => {
  const dir = await tempDir(t)
  const texts = await Promise.all(['README.md', 'docs/operations.md', 'docs/compatibility.md'].map((f) => readFile(join(root, f), 'utf8')))
  const blocks = texts.flatMap((text) => [...text.matchAll(/^```ts\n(.*?)^```/gms)].map((m) => m[1]!))
  assert.ok(blocks.length >= 8)
  const sources: Record<string, string> = { 'neo4j-typescript': 'index.ts', 'neo4j-typescript/server': 'server.ts', 'neo4j-typescript/client': 'client/index.ts' }
  const files = await Promise.all(blocks.map(async (text, i) => {
    const file = join(dir, `example-${i + 1}.mts`)
    await writeFile(file, text.replace(/from '(neo4j-typescript[^']*)'/g, (_, name: string) => `from '${relative(dir, join(root, 'src', sources[name]!))}'`))
    return file
  }))
  await symlink(join(root, 'node_modules'), join(dir, 'node_modules'))
  await writeFile(join(dir, 'tsconfig.json'), JSON.stringify({ extends: join(root, 'tsconfig.json'), compilerOptions: { noEmit: true, typeRoots: [join(root, 'node_modules/@types')] }, include: ['*.mts'] }))
  const compiled = run(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', dir]).catch((e: { stdout?: string; message: string }) => assert.fail(e.stdout || e.message))
  const printed = files.map(async (file, i) => {
    const { stdout } = await run(process.execPath, ['--no-warnings', file], { env: { ...process.env, NO_COLOR: '1' } })
    const expected = [...blocks[i]!.matchAll(/^ *\/\/ → (.*)$/gm)].map((m) => m[1]).join('\n')
    assert.equal(stdout.trimEnd(), expected, `example ${i + 1}`)
  })
  await Promise.all([compiled, ...printed])
})
