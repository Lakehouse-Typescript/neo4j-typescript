import type { GqlCause } from './errors.ts'

/** The GQL status of an error, and the more precise one that it has as its cause. */
export interface GqlStatus {
  gqlStatus: string
  /** Where it says more than the text that belongs to the status. */
  description?: string
  cause: GqlCause
}
type Rule = [message: RegExp, build: (...parts: string[]) => [status: string, cause: string, title: string, text: string, description?: string]]

const TYPES: Record<string, string> = {
  Boolean: 'BOOLEAN', String: 'STRING', Float: 'FLOAT', Integer: 'INTEGER', Map: 'MAP', Node: 'NODE', Relationship: 'RELATIONSHIP', Path: 'PATH', Point: 'POINT', Duration: 'DURATION', Date: 'DATE', Time: 'ZONED TIME',
  LocalTime: 'LOCAL TIME', LocalDateTime: 'LOCAL DATETIME', DateTime: 'ZONED DATETIME', ByteArray: 'BYTEARRAY', Vector: 'VECTOR', Any: 'ANY', Null: 'NULL', Number: 'NUMBER',
}
/** `Map, Node or List<T>` in the names that GQL uses. */
export function gqlTypes(names: string, wanted = true): string {
  return names.replace(/List<(\w+)>/g, (_, of: string) => (of === 'T' ? (wanted ? 'LIST' : 'LIST<ANY>') : `LIST<${TYPES[of] ?? of}>`)).replace(/[A-Z][A-Za-z]+/g, (n) => TYPES[n] ?? n)
}

const SYNTAX = 'syntax error or access rule violation - '
const DATA = 'data exception - '
const RANGE = '0 to 9223372036854775807'

const RULES: Rule[] = [
  [/^Variable `(.+)` not defined$/, (v) => ['42001', '42N62', `${SYNTAX}variable not defined`, `Variable \`${v}\` not defined.`]],
  [/^Variable `(.+)` already declared$/, (v) => ['42001', '42N59', `${SYNTAX}variable already defined`, `Variable \`${v}\` already declared.`]],
  [/^Can't create node `(.+)` with labels or properties here/, (v) => ['42001', '42N59', `${SYNTAX}variable already defined`, `Variable \`${v}\` already declared.`]],
  [/^Invalid input ('.*'): expected (.+)$/s, (got, want) => (got.endsWith("''") && got.length > 2
    ? ['42001', '42I47', `${SYNTAX}parser error`, `Parser Error: Invalid input ${got}: expected ${want}.`] : ['42001', '42I06', `${SYNTAX}invalid input`, `Invalid input ${got}, expected: ${want}.`])],
  [/^(Invalid input '.*')$/s, (all) => ['42001', '42I06', `${SYNTAX}invalid input`, `${all}.`]],
  [/^Type mismatch: (.+) defined with conflicting type (.+) \(expected (.+)\)$/, (name, was, want) => ['22G03', '22N27', `${DATA}invalid entity type`, `Invalid input '${gqlTypes(was, false)}' for ${name}. Expected to be ${gqlTypes(want)}.`]],
  [/^Type mismatch: list index must be given as Integer, but was (.+)$/, (was) => ['22G03', '22N27', `${DATA}invalid entity type`, `Invalid input '${gqlTypes(was, false)}' for list index. Expected to be INTEGER.`]],
  [/^Coercion of list to boolean is not allowed/, () => ['42001', '22N37', `${DATA}invalid coercion`, 'Cannot coerce LIST to BOOLEAN.']],
  [/^(?:Exactly one|A single) relationship type must be specified for (\w+)/, (c) => ['42001', '42I14', `${SYNTAX}invalid number of relationship types`, `Exactly one relationship type must be specified for \`${c}\`.`]],
  [/^Only directed relationships are supported in (\w+)/, (c) => ['42001', '42I56', `${SYNTAX}invalid relationship direction`, `Only directed relationships are supported in \`${c}\`.`]],
  [/^(Variable length relationships cannot be used in \w+)/, (all) => ['42001', '42I41', `${SYNTAX}invalid use of variable length relationship`, `${all}.`]],
  [/^DELETE doesn't support removing/, () => ['42001', '42I26', `${SYNTAX}invalid DELETE`, "'DELETE ...' does not support removing labels from a node. Use 'REMOVE ...' instead."]],
  [/^Invalid use of aggregating function (.+) in this context$/, (f) => ['42001', '42I24', `${SYNTAX}invalid use of aggregate function`, `Aggregate expression '${f}' is not allowed in this context.`]],
  [/^Illegal aggregation expression\(s\) in order by: (.+?)\. If an aggregation/, (f) => ['42001', '42I24', `${SYNTAX}invalid use of aggregate function`, `Aggregate expression '${f}' is not allowed in this context.`]],
  [/^Can't use aggregate functions inside of aggregate functions/, () => ['42001', '42I24', `${SYNTAX}invalid use of aggregate function`, 'An aggregate function is not allowed inside another one.']],
  [/^Can't use non-deterministic/, () => ['22000', '22N34', `${DATA}invalid use of aggregate function`, 'Cannot use non-deterministic function inside an aggregate function.']],
  [/^Parameter maps cannot be used in `(\w+)` patterns/, (c) => ['42001', '42N32', `${SYNTAX}invalid use of parameter map`, `Parameter maps cannot be used in '${c}' patterns. Use a literal map instead.`]],
  [/^In a WITH\/RETURN with DISTINCT or an aggregation.*: (.+)$/, (v) => ['42001', '42N44', `${SYNTAX}inaccessible variable`, `It is not possible to access the variable \`${v}\` declared before the RETURN clause when using \`DISTINCT\`, an aggregation, or a \`GROUP BY\` clause.`]],
  [/^Aggregation column contains implicit grouping expressions.*Illegal expression\(s\): (.*)$/s, (used) => {
    const names = [...new Set([...used.replace(/'[^']*'|"[^"]*"/g, '').matchAll(/(?<![\w.$:`])([A-Za-z_]\w*|`[^`]+`)(?!\w*\s*\()/g)].map((m) => `\`${m[1]!.replaceAll('`', '')}\``))]
    return ['42001', '42I18', `${SYNTAX}reference to non-grouping sub-expression`,
      `${names.length === 0 ? '' : `The expression contains a non-grouping sub-expression ${names.join(' and ')}. `}In an aggregating context only grouping sub-expressions and constants are allowed.`]
  }],
  [/^It is not allowed to refer to variables in (\w+)/, (c) => ['42001', '42N28', `${SYNTAX}patterns or variables not statically inferrable`, `Only statically inferrable patterns and variables are allowed in '${c}'.`]],
  [/^(SKIP|LIMIT): Invalid input\. '(.*)' is not a valid value/, (_, v) => ['22003', '22N03', `${DATA}specified numeric value out of range`, `Expected 'value' to be of type INTEGER and in the range ${RANGE} but found ${v}.`]],
  [/^Invalid input '(.*)' is not a valid argument, must be a number in the range 0\.0 to 1\.0/, (v) => ['22003', '22N03', `${DATA}specified numeric value out of range`, `Expected 'percentage' to be of type FLOAT and in the range 0 to 1 but found ${v}.`]],
  [/^Step argument to 'range\(\)' cannot be zero/, () => ['22N38', '22N03', `${DATA}specified numeric value out of range`, `Expected 'step' to be of type INTEGER and in the range ${RANGE.replace('0', '1')} but found 0.`]],
  [/^Multiple result columns with the same name/, () => ['42001', '42N38', `${SYNTAX}duplicate return item name`, 'Return items must have unique names.']],
  [/^RETURN \* is not allowed/, () => ['42001', '42I37', `${SYNTAX}invalid use of RETURN *`, "'RETURN *' is not allowed when there are no variables in scope."]],
  [/^All sub queries in an UNION must have/, () => ['42001', '42N39', `${SYNTAX}incompatible return column names`, 'All UNION subqueries must have the same return column names. Use `AS` to ensure columns have the same name.']],
  [/^Invalid combination of UNION and UNION ALL/, () => ['42001', '42I40', `${SYNTAX}invalid use of UNION and UNION ALL`, 'UNION and UNION ALL cannot be combined.']],
  [/^Expression in (\w+) must be aliased/, (c) => ['42001', '42N21', `${SYNTAX}unaliased return item`, `Expression in ${c} must be aliased (use AS).`]],
  [/^An? (\w+) Expression cannot contain any updates/, (e) => ['42001', '42N57', `${SYNTAX}invalid use of data-modifications in expressions`, `'${e}' cannot contain any updating clauses.`]],
  [/^(A pattern expression should only be used .* inside the function size\(\).*)$/, (all) => ['42001', '42I52', `${SYNTAX}no longer valid syntax`, all]],
  [/^A pattern expression should only be used/, () => ['42001', '42I34', `${SYNTAX}invalid use of pattern expression`, 'A pattern expression can only be used to test the existence of a pattern. Use a pattern comprehension instead.']],
  [/^PatternExpressions are not allowed to introduce new variables: '(.+)'\.$/, (v) => ['42001', '42N29', `${SYNTAX}unbound variables in pattern expression`, `Pattern expressions are not allowed to introduce new variables: \`${v}\`.`]],
  [/^Invalid input for function '(\S+)\(\)': Expected an? (.+), got: (.+)$/s, (f, want, got) => {
    const [value, type] = shown(got)
    return ['22N38', '22N01', `${DATA}invalid type`, `Expected the value ${value} to be of type ${gqlTypes(want)}, but was of type ${type} NOT NULL.`, `error: data exception - invalid function argument. Invalid argument to the function ${f}().`]
  }],
]

/** A value of an error message, such as `Long(1)`, as GQL writes it, with its type. */
function shown(v: string): [value: string, type: string] {
  const m = /^(Long|Double|Boolean|String)\((.*)\)$/s.exec(v)
  if (m) {
    const [, kind, x] = m as unknown as [string, string, string]
    if (kind === 'Long') return [x, 'INTEGER']
    if (kind === 'Double') return [Number.isInteger(Number(x)) ? Number(x).toFixed(1) : String(Number(x)), 'FLOAT']
    return kind === 'Boolean' ? [x.replaceAll("'", ''), 'BOOLEAN'] : [x, 'STRING']
  }
  if (v.startsWith('List{')) return [`[${v.slice(5, -1)}]`, v === 'List{}' ? 'LIST<NOTHING>' : 'LIST<ANY>']
  if (v.startsWith('Map{')) return [v.slice(3), 'MAP']
  if (v.startsWith('Path{')) return [v.slice(5, -1), 'PATH']
  if (v.startsWith('(')) return [v, 'NODE']
  if (v.startsWith('-[')) return [v, 'RELATIONSHIP']
  return [v, 'ANY']
}

/** Finds the GQL status that Neo4j gives an error with this message. */
export function gqlStatusOf(message: string): GqlStatus | null {
  for (const [pattern, build] of RULES) {
    const m = pattern.exec(message)
    if (m === null) continue
    const [gqlStatus, cause, title, text, description] = build(...m.slice(1))
    return { gqlStatus, ...(description === undefined ? {} : { description }), cause: { gqlStatus: cause, description: `error: ${title}. ${text}` } }
  }
  return null
}
