import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Neo4jError, isNeo4jError } from '../src/error-catalog.ts'
import { isNeo4jError as fromRoot } from '../src/index.ts'

test('Neo4jError matches by class and code', () => {
  assert.equal(fromRoot, isNeo4jError)
  const error: unknown = new Neo4jError('Neo.ClientError.Statement.SyntaxError', 'Unexpected token')
  assert.equal(isNeo4jError(error, 'Neo.ClientError.Statement.TypeError'), false)
  assert.equal(isNeo4jError(error, 'Neo.ClientError.Statement.TypeError', 'Neo.ClientError.Statement.SyntaxError'), true)
  assert.ok(isNeo4jError(error, 'Neo.ClientError.Statement.SyntaxError'))
  const actual: 'Neo.ClientError.Statement.SyntaxError' = error.code
  assert.equal(actual, 'Neo.ClientError.Statement.SyntaxError')
  assert.ok(isNeo4jError(error))
  assert.equal(isNeo4jError({ code: 'Neo.ClientError.Statement.SyntaxError' }), false)
  assert.equal(isNeo4jError(null), false)
})
