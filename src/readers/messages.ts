import type { Notification } from '../cypher/exec.ts'
import { type GqlCause, type InputPosition, Neo4jError } from '../errors.ts'
import type { RowFormat } from './format.ts'

/** What the main thread sends to a reader thread. */
export type Request =
  /** A piece of the graph, as in a snapshot file. */
  | { k: 'graph'; data: Uint8Array }
  /** The graph is complete. Changes that arrived before this are applied now. */
  | { k: 'complete' }
  /** Relationships of nodes that are not in the order of their ids. */
  | { k: 'order'; data: Uint8Array }
  /** Commits, each with its length before it. */
  | { k: 'changes'; data: Uint8Array }
  /** Answer when everything before this has been done. */
  | { k: 'ready' }
  | ({ k: 'run'; id: number } & Statement)
  | { k: 'pull'; id: number; limit: number }
  /** A piece of rows has been used. */
  | { k: 'used'; id: number }
  | { k: 'close'; id: number }

export interface Statement {
  text: string
  /** In PackStream. */
  params: Uint8Array
  user: string
  statementTime: Date
  transactionTime: Date
  deadline: number
  timeoutAsked: boolean
  /** Shared; the first element becomes 1 when the result is not needed any more. */
  stop: Int32Array
  format: RowFormat
}

/** What a reader thread answers. */
export type Reply =
  | { k: 'got' }
  | { k: 'ready' }
  | { k: 'rows'; id: number; data: Uint8Array | string; rows: number }
  /** The end of one `pull`. `heavy`: whether the statement took long enough to be worth the way. */
  | { k: 'page'; id: number; more: boolean; heavy: boolean; notifications: Notification[] }
  | { k: 'failed'; id: number; error: FlatError }

/** An error without its class, which does not survive the way between threads. */
export interface FlatError {
  message: string
  stack: string | undefined
  neo4j: { code: string; gqlStatus: string; description: string; position: InputPosition | undefined; gqlCause: GqlCause | undefined; detail: string | undefined; compileTime: boolean } | null
}
export function flatten(e: unknown): FlatError {
  if (e instanceof Neo4jError) {
    return { message: e.message, stack: e.stack, neo4j: { code: e.code, gqlStatus: e.gqlStatus, description: e.gqlStatusDescription, position: e.position, gqlCause: e.gqlCause, detail: e.detail, compileTime: e.compileTime } }
  }
  return { message: e instanceof Error ? e.message : String(e), stack: e instanceof Error ? e.stack : undefined, neo4j: null }
}
export function unflatten({ message, stack, neo4j }: FlatError): Error {
  if (neo4j === null) {
    const e = new Error(message)
    if (stack !== undefined) e.stack = stack
    return e
  }
  const { code, position, gqlCause, detail, ...rest } = neo4j
  return new Neo4jError(code, message, { ...rest, ...(position ? { position } : {}), ...(gqlCause ? { gqlCause } : {}), ...(detail === undefined ? {} : { detail }) })
}

/** Why a reader thread ends when the graph has grown too large for it. */
export const NO_ROOM = 'There is not enough memory for a copy of the graph.'
