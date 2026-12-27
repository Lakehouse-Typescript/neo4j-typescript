/**
 * A graph database that speaks Cypher.
 *
 * - {@link openDatabase} runs one inside this process, in memory or in a directory.
 * - `neo4j-database/server` serves it to Neo4j drivers and tools.
 * - `neo4j-database/client` connects to a server, this one or Neo4j itself.
 *
 * @module
 */
export { type Counters, Database, ident, type Notification, type PlanDescription, type QueryOptions, type QueryResult, type QueryStream, type RetryOptions, type Summary, Transaction, type TransactionOptions } from './api.ts'
export { type CustomProcedure, type DatabaseOptions, defineProcedure, EmbeddedDatabase, openDatabase } from './database.ts'
export { type GqlCause, type InputPosition, Neo4jError } from './errors.ts'
export { Vector, type VectorType } from './store/records.ts'
export { float, Node, Path, type Properties, Relationship, vector } from './values/js.ts'
export { Float } from './values/int.ts'
export { Point } from './values/spatial.ts'
export { CypherDate, DateTime, Duration, LocalDateTime, LocalTime, Time } from './values/temporal.ts'
export { isNeo4jError } from './error-catalog.ts'
