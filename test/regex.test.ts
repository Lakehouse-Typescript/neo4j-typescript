import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bothEngines, matchesWhole } from '../src/cypher/regex.ts'

test('patterns that could take forever are quick', () => {
  const started = performance.now()
  assert.equal(matchesWhole(`${'a'.repeat(5000)}!`, '(a+)+b'), false)
  assert.equal(matchesWhole(`${'a'.repeat(5000)}b`, '(a+)+b'), true)
  assert.equal(matchesWhole('ab'.repeat(5000), '(a|b|ab)*c'), false)
  assert.equal(matchesWhole('x'.repeat(5000), '.*.*.*.*y'), false)
  assert.equal(matchesWhole(`${'a'.repeat(200)}`, '(a?){200}a{200}'), true)
  assert.ok(performance.now() - started < 2000)
})

test('inline flags and Java forms', () => {
  const cases: [string, string, boolean][] = [
    ['HELLO', '(?i)hel+o', true], ['a\nb', 'a.b', false], ['a\nb', '(?s)a.b', true], ['a\nb', '(?m)a', false], ['a.b', '\\Qa.b\\E', true], ['axb', '\\Qa.b\\E', false], ['é', '\\p{L}', true], ['Ab1', '\\p{Alnum}+', true],
    ['😀😀', '.{2}', true], ['ÉÉ', '(?i)(é+)+', true], ['aba', '(a)b\\1', true], ['+++', '\\++', true], ['héé', '\\p{L}+', true], ['aaa', 'a++', true], ['a+', '[a+]+', true], ['1-', '\\P{Alpha}+', true], ['a b', '[\\h\\p{Alpha}]+', true], ['a]', '[]a]+', true], ['foobar', '(?=foo).*', true], ['x', 'x|', true], ['', 'x|', true], ['ab', '^ab$', true],
  ]
  for (const [text, re, want] of cases) assert.equal(matchesWhole(text, re), want, `${text} =~ ${re}`)
})

test('both engines agree on random patterns', () => {
  let seed = 7
  const random = (n: number): number => (seed = (seed * 48271) % 2147483647) % n
  const atoms = ['a', 'b', 'é', '.', '[ab]', '[^a]', '\\w', '\\d', '😀', '\\.', '[\\]b]']
  const make = (depth: number): string => {
    const r = random(depth > 3 ? 3 : 10)
    if (r < 4) return atoms[random(atoms.length)]!
    if (r < 6) return make(depth + 1) + make(depth + 1)
    if (r < 7) return `(${make(depth + 1)}|${make(depth + 1)})`
    if (r < 8) return `(?:${make(depth + 1)}|)`
    return `(${make(depth + 1)})${['*', '+', '?', '{2}', '{1,3}', '{2,}', '*?'][random(7)]}`
  }
  const letters = ['a', 'b', 'é', '1', '😀', '.', ']', '\n']
  let checked = 0, matched = 0
  for (let i = 0; i < 3000; i++) {
    const source = make(0)
    const { plain, own } = bothEngines(source)
    assert.ok(own, source)
    for (let j = 0; j < 12; j++) {
      const text = Array.from({ length: random(7) }, () => letters[random(random(2) === 0 ? 2 : letters.length)]).join('')
      assert.equal(own.test(text), plain.test(text), `${JSON.stringify(text)} =~ ${source}`)
      checked++
      if (plain.test(text)) matched++
    }
  }
  assert.ok(matched > checked / 20)
})
