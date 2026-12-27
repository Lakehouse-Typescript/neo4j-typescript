import { Neo4jError } from './errors.ts'

export {
  Neo4jError,
  type GqlCause,
  type InputPosition,
  type Neo4jErrorOptions,
} from './errors.ts'

/** Match Neo4jError and optionally narrow its code. */
export function isNeo4jError<Code extends Neo4jError['code']>(
  error: unknown, code: Code, ...others: Code[]
): error is Neo4jError & { readonly code: Code }
export function isNeo4jError(
  error: unknown, ...codes: Neo4jError['code'][]
): error is Neo4jError
export function isNeo4jError(
  error: unknown, ...codes: Neo4jError['code'][]
): error is Neo4jError {
  return error instanceof Neo4jError &&
    (codes.length === 0 || codes.includes(error.code))
}
