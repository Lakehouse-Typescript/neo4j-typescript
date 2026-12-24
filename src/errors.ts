import { gqlStatusOf } from './gql-status.ts'

/** Position of a token in the query text. `line` and `column` start at 1, `offset` at 0. */
export interface InputPosition {
  readonly offset: number
  readonly line: number
  readonly column: number
}

/** One entry of a GQLSTATUS cause chain, as sent over Bolt 5.7 and later. */
export interface GqlCause {
  readonly gqlStatus: string
  readonly description: string
  readonly message?: string
}

export interface Neo4jErrorOptions {
  gqlStatus?: string
  description?: string
  position?: InputPosition
  gqlCause?: GqlCause
  /** openCypher TCK name of the failure, such as `UndefinedVariable`. */
  detail?: string
  /** `true` when the query was rejected before it ran. */
  compileTime?: boolean
  cause?: unknown
}

/** Every failure raised by the database, the server and the client. Branch on {@link Neo4jError.code}. */
export class Neo4jError extends Error {
  override readonly name = 'Neo4jError'
  /** Neo4j status code, such as `Neo.ClientError.Statement.SyntaxError`. */
  readonly code: string
  /** Five character GQLSTATUS code. */
  readonly gqlStatus: string
  readonly gqlStatusDescription: string
  readonly gqlCause: GqlCause | undefined
  readonly position: InputPosition | undefined
  readonly detail: string | undefined
  readonly compileTime: boolean

  constructor(code: string, message: string, options: Neo4jErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.code = code
    this.gqlStatus = options.gqlStatus ?? '50N42'
    this.gqlStatusDescription =
      options.description ?? GQL_DESCRIPTIONS[this.gqlStatus] ?? `error: general processing exception - unexpected error. ${message}`
    this.position = options.position
    this.gqlCause = options.gqlCause
    this.detail = options.detail
    this.compileTime = options.compileTime ?? false
  }

  /** `true` when running the same transaction again may succeed. */
  get retryable(): boolean {
    return (
      this.code.startsWith('Neo.TransientError.') ||
      this.code === 'ServiceUnavailable' ||
      this.code === 'SessionExpired' ||
      this.code === 'Neo.ClientError.Security.AuthorizationExpired' ||
      this.code === 'Neo.ClientError.Cluster.NotALeader' ||
      this.code === 'Neo.ClientError.General.ForbiddenOnReadOnlyDatabase'
    )
  }

  /** `CLIENT_ERROR`, `TRANSIENT_ERROR` or `DATABASE_ERROR`. */
  get classification(): 'CLIENT_ERROR' | 'TRANSIENT_ERROR' | 'DATABASE_ERROR' {
    if (this.code.startsWith('Neo.ClientError.')) return 'CLIENT_ERROR'
    if (this.code.startsWith('Neo.TransientError.')) return 'TRANSIENT_ERROR'
    return 'DATABASE_ERROR'
  }
}

const GQL_DESCRIPTIONS: Record<string, string> = {
  '22000': 'error: data exception',
  '22003': 'error: data exception - numeric value out of range',
  '22007': 'error: data exception - invalid date, time, or datetime format',
  '22012': 'error: data exception - division by zero',
  '22G03': 'error: data exception - invalid value type',
  '22N79': 'error: data exception - property uniqueness constraint violated',
  '42001': 'error: syntax error or access rule violation - invalid syntax',
  '42NFF': 'error: syntax error or access rule violation - permission/access denied. Access denied, see the security logs for details.',
  G1001: 'error: dependent object error - edges still exist',
  '40N01': 'error: transaction rollback - integrity constraint violation',
  '25N05': 'error: invalid transaction state - transaction termination',
  '25N17': 'error: invalid transaction state - implicit transaction required. The attempted operation requires an implicit transaction.',
}

/** The GQL status that Neo4j gives the message, or a general one. */
function status(message: string, gqlStatus: string, inner: string, title: string, cause?: GqlCause): { gqlStatus: string; gqlCause: GqlCause; description?: string } {
  const found = cause ? null : gqlStatusOf(message)
  if (found) return { gqlStatus: found.gqlStatus, gqlCause: found.cause, ...(found.description === undefined ? {} : { description: found.description }) }
  return { gqlStatus, gqlCause: cause ?? { gqlStatus: inner, description: `error: ${title}. ${message}` } }
}

/** Rejects a query while it is being compiled. */
export function syntaxError(message: string, position?: InputPosition, detail = 'UnexpectedSyntax', cause?: GqlCause): Neo4jError {
  return new Neo4jError('Neo.ClientError.Statement.SyntaxError', message, {
    detail,
    compileTime: true,
    ...(position ? { position } : {}),
    ...status(message, '42001', '42N01', 'syntax error or access rule violation - invalid syntax', cause),
  })
}

/** A number in the text of a query that has more than 64 bits. */
export function numberTooLarge(message: string, literal: string, position: InputPosition, detail: string): Neo4jError {
  return new Neo4jError('Neo.ClientError.Statement.SyntaxError', message, {
    detail, compileTime: true, position, gqlStatus: '22003', description: `error: data exception - numeric value out of range. The numeric value ${literal} is outside the required range.`,
  })
}

/** A value of the wrong type met while the query runs. */
export function typeError(message: string, detail = 'InvalidArgumentType'): Neo4jError {
  return new Neo4jError('Neo.ClientError.Statement.TypeError', message, {
    detail,
    ...status(message, '22G03', '22N01', 'data exception - invalid type'),
  })
}

/** A value of the right type with content that cannot be used. */
export function argumentError(message: string, detail = 'InvalidArgumentValue'): Neo4jError {
  return new Neo4jError('Neo.ClientError.Statement.ArgumentError', message, {
    detail,
    ...status(message, '22000', '22N11', 'data exception - invalid argument'),
  })
}

export function arithmeticError(message: string, gqlStatus = '22003', detail = 'NumberOutOfRange'): Neo4jError {
  return new Neo4jError('Neo.ClientError.Statement.ArithmeticError', message, {
    gqlStatus,
    detail,
    gqlCause: {
      gqlStatus: '22N28',
      description: `error: data exception - overflow error. The result of the operation '${message}' has caused an overflow.`,
    },
  })
}

export function entityNotFound(message: string): Neo4jError {
  return new Neo4jError('Neo.ClientError.Statement.EntityNotFound', message, { gqlStatus: '22N51', detail: 'DeletedEntityAccess', description: `error: data exception - entity not found. ${message}` })
}

/** Adds the query line and a caret below the message, the way Neo4j prints syntax errors. */
export function withQueryContext(error: Neo4jError, query: string): Neo4jError {
  const position = error.position
  if (!position || !error.compileTime || error.message.includes('(offset: ')) return error
  const line = query.split('\n')[position.line - 1] ?? ''
  const text = `${error.message} (line ${position.line}, column ${position.column} (offset: ${position.offset}))\n"${line}"\n${' '.repeat(position.column)}^`
  return new Neo4jError(error.code, text, {
    gqlStatus: error.gqlStatus,
    description: error.gqlStatusDescription,
    position,
    compileTime: true,
    ...(error.gqlCause ? { gqlCause: error.gqlCause } : {}),
    ...(error.detail ? { detail: error.detail } : {}),
  })
}
