import assert from 'node:assert/strict'
import { test } from 'node:test'
import { differs, runScenario, scenarios } from './tck/run.ts'

test('openCypher TCK', async () => {
  let passed = 0
  const failed: string[] = []
  for (const s of scenarios()) {
    const error = await runScenario(s).then(() => null, (e: Error) => e.message)
    if (differs(s)) {
      if (error === null) failed.push(`${s.feature} ${s.name}: passes although it is listed as different`)
    } else if (error === null) passed++
    else failed.push(`${s.feature} ${s.name}: ${error}`)
  }
  assert.deepEqual(failed, [])
  assert.ok(passed > 3800, `only ${passed} scenarios ran`)
})
