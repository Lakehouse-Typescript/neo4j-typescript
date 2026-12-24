import type { TypeSpec } from './types.ts'

/** Offsets point into the query text. */
export type Pos = number

export type Expr =
  | { k: 'lit'; value: unknown; pos: Pos }
  | { k: 'param'; name: string; pos: Pos }
  | { k: 'var'; name: string; pos: Pos }
  | { k: 'prop'; expr: Expr; key: string; pos: Pos }
  | { k: 'index'; expr: Expr; index: Expr; pos: Pos }
  | { k: 'slice'; expr: Expr; from: Expr | null; to: Expr | null; pos: Pos }
  | { k: 'list'; items: Expr[]; pos: Pos }
  | { k: 'map'; entries: [string, Expr][]; pos: Pos }
  | { k: 'mapProj'; name: string; items: MapProjectionItem[]; pos: Pos }
  | { k: 'fn'; name: string; args: Expr[]; distinct: boolean; pos: Pos }
  | { k: 'countStar'; pos: Pos }
  | { k: 'not'; expr: Expr; pos: Pos }
  | { k: 'neg'; expr: Expr; pos: Pos }
  | { k: 'plus'; expr: Expr; pos: Pos }
  | { k: 'bin'; op: BinaryOp; l: Expr; r: Expr; pos: Pos }
  | { k: 'and'; items: Expr[]; pos: Pos }
  | { k: 'or'; items: Expr[]; pos: Pos }
  | { k: 'isNull'; expr: Expr; not: boolean; pos: Pos }
  | { k: 'isTyped'; expr: Expr; type: TypeSpec; not: boolean; pos: Pos }
  | { k: 'isNorm'; expr: Expr; form: string; not: boolean; pos: Pos }
  | { k: 'labels'; expr: Expr; label: LabelExpr; pos: Pos }
  | { k: 'case'; subject: Expr | null; whens: { conds: Expr[]; then: Expr }[]; else: Expr | null; pos: Pos }
  | { k: 'listComp'; name: string; list: Expr; where: Expr | null; map: Expr | null; pos: Pos }
  | { k: 'quant'; type: 'all' | 'any' | 'none' | 'single'; name: string; list: Expr; where: Expr | null; pos: Pos }
  | { k: 'reduce'; acc: string; init: Expr; name: string; list: Expr; expr: Expr; until?: Expr; pos: Pos }
  | { k: 'patComp'; pattern: PathPattern; where: Expr | null; map: Expr; pos: Pos }
  | { k: 'pattern'; pattern: PathPattern; pos: Pos }
  | { k: 'shortest'; pattern: PathPattern; pos: Pos }
  | { k: 'subquery'; type: 'exists' | 'count' | 'collect'; query: Query; pos: Pos }
  /** Value the planner has already placed in a row slot. */
  | { k: 'slot'; slot: number; pos: Pos }

export type BinaryOp =
  | '=' | '<>' | '<' | '<=' | '>' | '>='
  | '+' | '-' | '*' | '/' | '%' | '^' | '||'
  | 'xor' | 'in' | 'startsWith' | 'endsWith' | 'contains' | '=~'

export type MapProjectionItem =
  | { k: 'all' }
  | { k: 'prop'; key: string; pos: Pos }
  | { k: 'entry'; key: string; expr: Expr }
  | { k: 'var'; name: string; pos: Pos }

export type LabelExpr =
  | { k: 'name'; name: string; pos: Pos }
  | { k: 'dynamic'; expr: Expr; any: boolean; pos: Pos }
  | { k: 'any'; pos: Pos }
  | { k: 'and' | 'or'; l: LabelExpr; r: LabelExpr; pos: Pos }
  | { k: 'not'; e: LabelExpr; pos: Pos }

export interface NodePattern {
  k: 'node'
  name: string | null
  labels: LabelExpr | null
  props: Expr | null
  where: Expr | null
  pos: Pos
  /** Place of the variable, or of the pattern without one. */
  at: Pos
}
export type Direction = 'out' | 'in' | 'both'
export interface RelPattern {
  k: 'rel'
  name: string | null
  types: LabelExpr | null
  props: Expr | null
  where: Expr | null
  dir: Direction
  /** `*1..3`: binds the variable to a list. */
  length: { min: number; max: number } | null
  /** `{1,3}` or `+` after the relationship. */
  quantifier: { min: number; max: number } | null
  pos: Pos
  at: Pos
}
export interface QuantifiedPattern {
  k: 'group'
  elements: PatternElement[]
  where: Expr | null
  min: number
  max: number
  pos: Pos
}
export type PatternElement = NodePattern | RelPattern | QuantifiedPattern

export interface PathSelector {
  k: 'any' | 'shortest' | 'allShortest' | 'shortestGroups'
  count: Expr | number
}
export interface PathPattern {
  name: string | null
  selector: PathSelector | null
  /** `shortestPath()` or `allShortestPaths()` around the pattern. */
  shortest: 'single' | 'all' | null
  elements: PatternElement[]
  /** WHERE inside a parenthesised path pattern. */
  where: Expr | null
  pos: Pos
}

export interface ReturnItem {
  expr: Expr
  name: string
  aliased: boolean
  pos: Pos
  /** Place of the alias, or of the operator that makes the value. */
  named?: Pos
}
export interface SortItem {
  expr: Expr
  desc: boolean
}
export interface Projection {
  distinct: boolean
  star: boolean
  items: ReturnItem[]
  /** Keys of GROUP BY, empty for `GROUP BY ()`, `null` without it. */
  groupBy: Expr[] | null
  orderBy: SortItem[]
  skip: Expr | null
  limit: Expr | null
}

export type SetItem =
  | { k: 'prop'; target: Expr; key: string; value: Expr; pos: Pos }
  | { k: 'dynProp'; target: Expr; key: Expr; value: Expr; pos: Pos }
  | { k: 'all'; name: string; value: Expr; merge: boolean; pos: Pos }
  | { k: 'labels'; name: string; labels: LabelExpr; pos: Pos }
export type RemoveItem =
  | { k: 'prop'; target: Expr; key: string; pos: Pos }
  | { k: 'dynProp'; target: Expr; key: Expr; pos: Pos }
  | { k: 'labels'; name: string; labels: LabelExpr; pos: Pos }

export type Clause =
  | { k: 'match'; optional: boolean; patterns: PathPattern[]; where: Expr | null; hints: Hint[]; repeatable: boolean; search: Search | null; pos: Pos; /** Where the patterns end. */ end: Pos }
  | { k: 'unwind'; expr: Expr; name: string; /** Where the name is. */ at: Pos; pos: Pos }
  | { k: 'with'; proj: Projection; where: Expr | null; pos: Pos; /** LET: keeps everything already in scope. */ extend?: boolean; /** Was a RETURN with NEXT after it. */ next?: boolean }
  | { k: 'return'; proj: Projection; pos: Pos }
  | { k: 'finish'; pos: Pos }
  | { k: 'create'; patterns: PathPattern[]; pos: Pos }
  | { k: 'merge'; pattern: PathPattern; /** One list for each `ON CREATE SET`. */ onCreate: SetItem[][]; onMatch: SetItem[][]; pos: Pos }
  | { k: 'set'; items: SetItem[]; pos: Pos }
  | { k: 'remove'; items: RemoveItem[]; pos: Pos }
  | { k: 'delete'; detach: boolean; exprs: Expr[]; pos: Pos }
  | { k: 'foreach'; name: string; list: Expr; clauses: Clause[]; pos: Pos }
  | { k: 'call'; proc: string; args: Expr[] | null; yields: YieldItem[] | '*' | null; where: Expr | null; optional: boolean; pos: Pos }
  | { k: 'subquery'; query: Query; imports: string[] | '*' | null; optional: boolean; transactions: InTransactions | null; pos: Pos }
  /** A query that starts from the rows so far and leaves only its own columns. */
  | { k: 'next'; query: Query; pos: Pos }
  /** Reads all rows and passes on a single empty one. */
  | { k: 'once'; pos: Pos }
  | { k: 'loadCsv'; headers: boolean; url: Expr; name: string; at: Pos; separator: string; pos: Pos }
  | { k: 'use'; graph: string; pos: Pos }

export interface Hint {
  k: 'index' | 'scan' | 'join'
  name: string
  label: string | null
  props: string[]
  pos: Pos
}
/** `SEARCH d IN (VECTOR INDEX name FOR query LIMIT 5) SCORE AS s` */
export interface Search {
  kind: 'VECTOR' | 'FULLTEXT'
  name: string
  index: string
  query: Expr
  analyzer: Expr | null
  where: Expr | null
  skip: Expr | null
  limit: Expr
  score: string | null
  scorePos: Pos
  pos: Pos
}
export interface YieldItem {
  field: string
  alias: string
  /** Where the alias is. */
  at: Pos
  pos: Pos
}
export interface InTransactions {
  size: Expr | null
  onError: 'fail' | 'continue' | 'break'
  report: string | null
}

export interface SingleQuery {
  clauses: Clause[]
  pos: Pos
  /** Place of the UNION before it. */
  unionPos?: Pos
  /** Set instead of clauses for `WHEN ... THEN ... ELSE ...`. */
  branches?: Branch[]
}
export interface Branch {
  /** `null` for ELSE. */
  when: Expr | null
  query: SingleQuery
  pos: Pos
}
export interface Query {
  parts: SingleQuery[]
  /** `true` for UNION ALL. Applies to all parts, since Cypher does not allow a mix. */
  all: boolean
}

export type SchemaEntity = { type: 'NODE' | 'RELATIONSHIP'; names: string[] }
export type IndexKind = 'RANGE' | 'TEXT' | 'POINT' | 'FULLTEXT' | 'VECTOR' | 'LOOKUP'

export type Command =
  | { k: 'createIndex'; kind: IndexKind; name: string | null; ifNotExists: boolean; entity: SchemaEntity; props: string[]; /** Further properties, for filters of a vector index. */ extra: string[]; options: Expr | null; pos: Pos }
  | { k: 'dropIndex'; name: string; ifExists: boolean; pos: Pos }
  | { k: 'createConstraint'; kind: 'UNIQUE' | 'KEY' | 'EXISTENCE' | 'TYPE'; name: string | null; ifNotExists: boolean; entity: SchemaEntity; props: string[]; type: TypeSpec | null; options: Expr | null; pos: Pos }
  | { k: 'dropConstraint'; name: string; ifExists: boolean; pos: Pos }
  | { k: 'createUser'; name: Expr | string; ifNotExists: boolean; orReplace: boolean; password: Expr; changeRequired: boolean; pos: Pos }
  | { k: 'alterUser'; name: Expr | string; ifExists: boolean; password: Expr | null; changeRequired: boolean | null; pos: Pos }
  | { k: 'alterCurrentUser'; from: Expr; to: Expr; pos: Pos }
  | { k: 'dropUser'; name: Expr | string; ifExists: boolean; pos: Pos }
  | { k: 'renameUser'; from: Expr | string; to: Expr | string; ifExists: boolean; pos: Pos }
  | { k: 'unsupportedAdmin'; pos: Pos }

export type Statement = {
  mode: 'run' | 'explain' | 'profile'
} & ({ k: 'query'; query: Query } | { k: 'command'; command: Command })
