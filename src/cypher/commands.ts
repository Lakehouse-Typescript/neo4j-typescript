import { createHash } from 'node:crypto'
import { Neo4jError, syntaxError } from '../errors.ts'
import type { ConstraintDefinition, Graph, IndexDefinition } from '../store/graph.ts'
import { indexValues, RangeData, SchemaIndex } from '../store/graph.ts'
import { ANALYZERS } from '../store/fulltext.ts'
import type { NodeRecord, RelRecord } from '../store/records.ts'
import type { Cursor } from '../store/table.ts'
import { checkConstraint } from '../store/transaction.ts'
import { formatValue } from '../values/format.ts'
import { isInt } from '../values/int.ts'
import type { Command, Expr } from './ast.ts'
import type { Exec, Notification } from './exec.ts'
import { ExprCompiler } from './expr.ts'
import { CompileContext, Scope } from './scope.ts'
import { typeSpecName } from './types.ts'

type SchemaCommand = Extract<Command, { k: 'createIndex' | 'dropIndex' | 'createConstraint' | 'dropConstraint' }>
const PROVIDERS = { RANGE: 'range-1.0', TEXT: 'text-3.0', POINT: 'point-1.0', FULLTEXT: 'fulltext-2.0', VECTOR: 'vector-3.0', LOOKUP: 'token-lookup-1.0' }
export const providerOf = (d: IndexDefinition): string => PROVIDERS[d.kind]

const quote = (s: string): string => `\`${s.replaceAll('`', '``')}\``
const pattern = (entity: 'NODE' | 'RELATIONSHIP', tokens: readonly string[], v: string): string => {
  const t = tokens.map(quote).join('|')
  return entity === 'NODE' ? `(${v}:${t})` : `()-[${v}:${t}]-()`
}
const schemaText = (entity: 'NODE' | 'RELATIONSHIP', tokens: readonly string[], props: readonly string[]): string =>
  entity === 'NODE' ? `(:${tokens.join('|')} {${props.join(', ')}})` : `()-[:${tokens.join('|')} {${props.join(', ')}}]-()`
const optionText = (v: unknown): string => (Array.isArray(v) ? `[${v.map((x) => formatValue(x)).join(',')}]` : formatValue(v))

export function createStatement(graph: Graph, def: IndexDefinition): string {
  if (def.constraint !== null) return constraintStatement(graph.constraints.get(def.constraint)!)
  const v = def.entity === 'NODE' ? 'n' : 'r'
  if (def.kind === 'LOOKUP') return `CREATE LOOKUP INDEX ${quote(def.name)} FOR ${def.entity === 'NODE' ? '(n) ON EACH labels(n)' : '()-[r]-() ON EACH type(r)'}`
  const props = def.props.map((p) => `${v}.${quote(p)}`).join(', ')
  const options = Object.entries(def.options).map(([k, x]) => `${quote(k)}: ${optionText(x)}`).join(',')
  return `CREATE ${def.kind} INDEX ${quote(def.name)} FOR ${pattern(def.entity, def.tokens, v)} ON ${def.kind === 'FULLTEXT' ? `EACH [${props}]` : `(${props})`}${def.extra ? ` WITH [${def.extra.map((p) => `${v}.${quote(p)}`).join(', ')}]` : ''}${options ? ` OPTIONS {indexConfig: {${options}}}` : ''}`
}
export function constraintStatement(c: ConstraintDefinition): string {
  const v = c.entity === 'NODE' ? 'n' : 'r'
  const props = `(${c.props.map((p) => `${v}.${quote(p)}`).join(', ')})`
  const rule = { UNIQUE: 'IS UNIQUE', KEY: `IS ${c.entity === 'NODE' ? 'NODE' : 'RELATIONSHIP'} KEY`, EXISTENCE: 'IS NOT NULL', TYPE: `IS :: ${c.type ? typeSpecName(c.type) : ''}` }[c.kind]
  return `CREATE CONSTRAINT ${quote(c.name)} FOR ${pattern(c.entity, [c.token], v)} REQUIRE ${props} ${rule}`
}
export function constraintType(c: Pick<ConstraintDefinition, 'kind' | 'entity'>): string {
  const what = { UNIQUE: 'PROPERTY_UNIQUENESS', KEY: 'KEY', EXISTENCE: 'PROPERTY_EXISTENCE', TYPE: 'PROPERTY_TYPE' }[c.kind]
  return `${c.entity === 'NODE' ? 'NODE' : 'RELATIONSHIP'}_${what}`
}

const error = (code: string, message: string, gqlStatus: string): Neo4jError => new Neo4jError(`Neo.${code}`, message, { gqlStatus })
const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i])

function noEffect(ctx: Exec, code: string, title: string, description: string): void {
  const n: Notification = {
    code: `Neo.ClientNotification.Schema.${code}`, title: `\`${title}\` has no effect.`, description, severity: 'INFORMATION', category: 'SCHEMA',
    gqlStatus: code === 'IndexOrConstraintAlreadyExists' ? '00NA0' : '00NA1',
    statusDescription: `note: successful completion - index or constraint ${code === 'IndexOrConstraintAlreadyExists' ? 'already exists' : 'does not exist'}. The command \`${title}\` has no effect. ${description}`,
  }
  ctx.notifications.push(n)
}

/** Definitions as they will be once the transaction commits. */
function pending(ctx: Exec): { indexes: Map<string, IndexDefinition>; constraints: Map<string, ConstraintDefinition> } {
  const { graph, schema } = ctx.tx
  const indexes = new Map([...graph.indexes].map(([k, i]) => [k, i.def]))
  const constraints = new Map(graph.constraints)
  for (const c of schema) {
    if (c.k === 'addIndex') indexes.set(c.def.name, c.def)
    else if (c.k === 'dropIndex') indexes.delete(c.name)
    else if (c.k === 'addConstraint') constraints.set(c.def.name, c.def)
    else constraints.delete(c.name)
  }
  return { indexes, constraints }
}
function autoName(prefix: string, parts: unknown, taken: (name: string) => boolean): string {
  for (let i = 0; ; i++) {
    const name = `${prefix}_${createHash('sha256').update(JSON.stringify([parts, i])).digest('hex').slice(0, 8)}`
    if (!taken(name)) return name
  }
}

function options(ctx: Exec, text: string, e: Expr | null): Record<string, unknown> {
  if (!e) return {}
  const cc = new CompileContext(ctx.tx.graph, text)
  const v = new ExprCompiler(cc).compile(e, new Scope()).f([], ctx)
  if (!(v instanceof Map)) return {}
  const config: unknown = v.get('indexConfig')
  for (const k of v.keys()) if (k !== 'indexConfig' && k !== 'indexProvider') throw error('ClientError.Statement.ArgumentError', `Failed to create index: Invalid option provided, valid options are \`indexProvider\` and \`indexConfig\`.`, '22N03')
  if (!(config instanceof Map)) return {}
  return Object.fromEntries([...(config as Map<string, unknown>)].map(([k, x]) => [k, isInt(x) ? Number(x) : x]))
}

function checkOptions(def: IndexDefinition): void {
  const o = def.options
  const bad = (message: string): Neo4jError => error('ClientError.Statement.ArgumentError', message, '22N03')
  const known: Record<string, string[]> = {
    VECTOR: ['vector.dimensions', 'vector.similarity_function', 'vector.quantization.enabled', 'vector.hnsw.m', 'vector.hnsw.ef_construction', 'vector.quantization.type', 'vector.default_search_expansion_factor'],
    FULLTEXT: ['fulltext.analyzer', 'fulltext.eventually_consistent'],
  }
  const allowed = known[def.kind]
  for (const k of Object.keys(o)) {
    if (allowed ? !allowed.includes(k) : def.kind !== 'POINT') throw bad(`Invalid index config key '${k}' for a ${def.kind} index.${allowed ? ` Expected one of: ${allowed.join(', ')}.` : ' It takes no settings.'}`)
  }
  if (def.kind === 'VECTOR') {
    const d = o['vector.dimensions']
    if (d !== undefined && !(typeof d === 'number' && Number.isInteger(d) && d >= 1 && d <= 4096)) throw bad(`Invalid 'vector.dimensions': ${String(d)}. It must be between 1 and 4096 inclusively.`)
    const s = o['vector.similarity_function']
    if (s !== undefined && !['cosine', 'euclidean'].includes(String(s).toLowerCase())) throw bad(`'${String(s)}' is an unsupported vector similarity function. Supported: COSINE, EUCLIDEAN`)
    const m = o['vector.hnsw.m'], ef = o['vector.hnsw.ef_construction']
    if (m !== undefined && !(typeof m === 'number' && m >= 1 && m <= 512)) throw bad("'vector.hnsw.m' must be between 1 and 512 inclusively.")
    if (ef !== undefined && !(typeof ef === 'number' && ef >= 1 && ef <= 3200)) throw bad("'vector.hnsw.ef_construction' must be between 1 and 3200 inclusively.")
  }
  if (def.kind === 'FULLTEXT') {
    const a = o['fulltext.analyzer']
    if (a !== undefined && !Object.hasOwn(ANALYZERS, String(a))) throw bad(`No such full-text analyzer: '${String(a)}'.`)
  }
}

/** Work of a schema command. Each call does a bit and returns `true` when finished. It can be called again after a lock wait. */
export function schemaCommand(c: SchemaCommand, ctx: Exec, text: string): () => boolean {
  const { tx } = ctx
  const { graph } = tx
  if (tx.readOnly) throw error('ClientError.Statement.AccessMode', 'Schema operations on database are not allowed for user in read access mode.', '25N02')
  switch (c.k) {
    case 'createIndex': return () => {
      const { indexes, constraints } = pending(ctx)
      const { entity, props, kind } = c
      const tokens = entity.names
      if (kind !== 'RANGE' && kind !== 'FULLTEXT' && props.length > 1) throw syntaxError(`Only single property ${kind.toLowerCase()} indexes are supported`, { offset: c.pos, line: 0, column: 0 })
      const equal = [...indexes.values()].find((d) => d.kind === kind && d.entity === entity.type && same([...d.tokens].sort(), [...tokens].sort()) && same(d.props, props))
      const named = c.name === null ? undefined : (indexes.get(c.name) ?? constraints.get(c.name))
      if (c.ifNotExists && (equal || named)) {
        const other = equal ?? (named as IndexDefinition)
        const show = (n: string | null, t: readonly string[], p: readonly string[]): string => `${n === null ? '' : `${n} `}${n === c.name ? 'IF NOT EXISTS ' : ''}FOR ${entity.type === 'NODE' ? `(e:${t.join('|')})` : `()-[e:${t.join('|')}]-()`} ON (${p.map((x) => `e.${x}`).join(', ')})`
        noEffect(ctx, 'IndexOrConstraintAlreadyExists', `CREATE ${kind} INDEX ${show(c.name, tokens, props)}`, `\`${kind} INDEX ${other.name} FOR ${entity.type === 'NODE' ? `(e:${(other.tokens ?? tokens).join('|')})` : `()-[e:${(other.tokens ?? tokens).join('|')}]-()`} ON (${other.props.map((x) => `e.${x}`).join(', ')})\` already exists.`)
        return true
      }
      if (equal && equal.constraint === null && (c.name === null || c.name === equal.name)) throw error('ClientError.Schema.EquivalentSchemaRuleAlreadyExists', `An equivalent index already exists, 'Index( id=${equal.id}, name='${equal.name}', type='${kind}', schema=${schemaText(equal.entity, equal.tokens, equal.props)}, indexProvider='${providerOf(equal)}' )'.`, '22N70')
      if (c.name !== null && constraints.has(c.name)) throw error('ClientError.Schema.ConstraintWithNameAlreadyExists', `There already exists a constraint called '${c.name}'.`, '22N67')
      if (c.name !== null && indexes.has(c.name)) throw error('ClientError.Schema.IndexWithNameAlreadyExists', `There already exists an index called '${c.name}'.`, '22N71')
      if (equal?.constraint) throw error('ClientError.Schema.ConstraintAlreadyExists', `There is a uniqueness constraint on ${schemaText(equal.entity, equal.tokens, equal.props)}, so an index is already created that matches this.`, '22N74')
      if (equal) throw error('ClientError.Schema.IndexAlreadyExists', `There already exists an index ${schemaText(equal.entity, equal.tokens, equal.props)}.`, '22N70')
      let config = options(ctx, text, c.options)
      if (kind === 'FULLTEXT') config = { 'fulltext.analyzer': 'standard-no-stop-words', 'fulltext.eventually_consistent': false, ...config }
      if (kind === 'VECTOR') config = { 'vector.similarity_function': 'cosine', ...config }
      const def: IndexDefinition = {
        id: graph.nextSchemaId + tx.schema.length, name: c.name ?? autoName('index', [kind, entity, props], (n) => indexes.has(n) || constraints.has(n)), kind, entity: entity.type, tokens: [...tokens], props: [...props], ...(c.extra.length > 0 ? { extra: [...c.extra] } : {}), options: config, constraint: null,
      }
      checkOptions(def)
      tx.schema.push({ k: 'addIndex', def })
      tx.counters.indexesAdded++
      return true
    }
    case 'dropIndex': return () => {
      const d = pending(ctx).indexes.get(c.name)
      if (!d) {
        if (!c.ifExists) throw error('DatabaseError.Schema.IndexDropFailed', `Unable to drop index called \`${c.name}\`. There is no such index.`, '50N10')
        noEffect(ctx, 'IndexOrConstraintDoesNotExist', `DROP INDEX ${c.name} IF EXISTS`, `\`${c.name}\` does not exist.`)
        return true
      }
      if (d.constraint !== null) throw error('DatabaseError.Schema.IndexDropFailed', `Unable to drop index: Index belongs to constraint: \`${c.name}\``, '50N10')
      tx.schema.push({ k: 'dropIndex', name: c.name })
      tx.counters.indexesRemoved++
      return true
    }
    case 'dropConstraint': return () => {
      const d = pending(ctx).constraints.get(c.name)
      if (!d) {
        if (!c.ifExists) throw error('DatabaseError.Schema.ConstraintDropFailed', `Unable to drop constraint \`${c.name}\`: No such constraint ${c.name}.`, '50N12')
        noEffect(ctx, 'IndexOrConstraintDoesNotExist', `DROP CONSTRAINT ${c.name} IF EXISTS`, `\`${c.name}\` does not exist.`)
        return true
      }
      tx.lockSchema()
      tx.schema.push({ k: 'dropConstraint', name: c.name })
      if (d.index !== null) tx.schema.push({ k: 'dropIndex', name: d.index })
      tx.counters.constraintsRemoved++
      return true
    }
    case 'createConstraint': return createConstraint(c, ctx)
  }
}

function createConstraint(c: Extract<Command, { k: 'createConstraint' }>, ctx: Exec): () => boolean {
  const { tx } = ctx
  const { graph } = tx
  const token = c.entity.names[0]!
  const entity = c.entity.type
  let def: ConstraintDefinition | null = null
  let index: SchemaIndex | null = null
  let cursor: Cursor<NodeRecord | RelRecord> | null = null
  const describe = (): string => `Constraint( name='${def!.name}', type='${constraintType(def!).replaceAll('_', ' ')}', schema=${schemaText(entity, [token], c.props)} )`
  return () => {
    if (def === null) {
      const { indexes, constraints } = pending(ctx)
      const equal = [...constraints.values()].find((d) => d.kind === c.kind && d.entity === entity && d.token === token && same(d.props, c.props))
      const named = c.name === null ? undefined : constraints.get(c.name)
      if (c.ifNotExists && (equal || named)) {
        const show = (d: { name: string | null; props: string[]; token: string }, plain: boolean): string => `CONSTRAINT ${d.name === null ? '' : `${d.name} `}${plain ? '' : 'IF NOT EXISTS '}FOR ${entity === 'NODE' ? `(e:${d.token})` : `()-[e:${d.token}]-()`} REQUIRE (${d.props.map((x) => `e.${x}`).join(', ')}) ${constraintStatement({ ...(equal ?? named!), kind: c.kind, type: c.type }).split(') ').at(-1)}`
        noEffect(ctx, 'IndexOrConstraintAlreadyExists', `CREATE ${show({ name: c.name, props: c.props, token }, false)}`, `\`${show(equal ?? named!, true)}\` already exists.`)
        return true
      }
      if (named && !equal) throw error('ClientError.Schema.ConstraintWithNameAlreadyExists', `There already exists a constraint called '${named.name}'.`, '22N67')
      if (equal) {
        if (c.kind === 'TYPE' && equal.type && c.type && typeSpecName(equal.type) !== typeSpecName(c.type)) throw error('ClientError.Schema.ConstraintAlreadyExists', `Conflicting constraint already exists: Constraint( id=${equal.id}, name='${equal.name}', type='${constraintType(equal).replaceAll('_', ' ')}', schema=${schemaText(entity, [token], c.props)} )`, '22N65')
        throw error('ClientError.Schema.ConstraintAlreadyExists', `Constraint already exists: Constraint( id=${equal.id}, name='${equal.name}', type='${constraintType(equal).replaceAll('_', ' ')}', schema=${schemaText(entity, [token], c.props)}${equal.index === null ? '' : `, ownedIndex=${indexes.get(equal.index)?.id}`} )`, '22N65')
      }
      if (c.name !== null && indexes.has(c.name)) throw error('ClientError.Schema.IndexWithNameAlreadyExists', `There already exists an index called '${c.name}'.`, '22N71')
      const owns = c.kind === 'UNIQUE' || c.kind === 'KEY'
      if (owns) {
        const taken = [...indexes.values()].find((d) => d.kind === 'RANGE' && d.entity === entity && same(d.tokens, [token]) && same(d.props, c.props))
        if (taken) throw error('ClientError.Schema.IndexAlreadyExists', `There already exists an index ${schemaText(entity, [token], c.props)}. A constraint cannot be created until the index has been dropped.`, '22N73')
      }
      // From here on nobody else can write, so what is checked now still holds at commit.
      tx.lockSchema()
      const name = c.name ?? autoName('constraint', [c.kind, c.entity, c.props], (n) => indexes.has(n) || constraints.has(n))
      const id = graph.nextSchemaId + tx.schema.length
      def = { id: owns ? id + 1 : id, name, kind: c.kind, entity, token, props: [...c.props], type: c.type, index: owns ? name : null }
      if (owns) index = new SchemaIndex({ id, name, kind: 'RANGE', entity, tokens: [token], props: [...c.props], options: {}, constraint: name }, [(entity === 'NODE' ? graph.labels : graph.types).ensure(token)])
      const at = (entity === 'NODE' ? graph.labels : graph.types).id(token)
      cursor = at < 0 ? { next: () => null } : entity === 'NODE' ? tx.nodesByLabel(at) : tx.relsByType(at)
    }
    for (;;) {
      const rec = cursor!.next()
      if (rec === null) break
      const { shape, values } = tx.props(rec)
      if (def.kind !== 'UNIQUE') {
        try {
          checkConstraint(def, rec, shape, values)
        } catch (e) {
          throw error('DatabaseError.Schema.ConstraintCreationFailed', `Unable to create ${describe()}:\n${(e as Error).message}. Note that only the first found violation is shown.`, '50N11')
        }
      }
      if (index !== null) {
        const row = indexValues(index, shape, values)
        const data = index.data as RangeData
        const key = data.key(row)
        if (key !== undefined) {
          const other = data.tree.equal(key)[0]
          if (other) {
            const kind = entity === 'NODE' ? 'Node' : 'Relationship'
            const props = c.props.map((p, i) => `\`${p}\` = ${formatValue(row[i])}`).join(', ')
            throw error('DatabaseError.Schema.ConstraintCreationFailed', `Unable to create ${describe()}:\nBoth ${kind}(${other.id}) and ${kind}(${rec.id}) have the ${entity === 'NODE' ? 'label' : 'type'} \`${token}\` and propert${c.props.length > 1 ? 'ies' : 'y'} ${props}. Note that only the first found violation is shown.`, '50N11')
          }
          data.add(rec, row)
        }
      }
      if (ctx.tick()) return false
    }
    if (index !== null) tx.schema.push({ k: 'addIndex', def: index.def, built: index })
    tx.schema.push({ k: 'addConstraint', def })
    tx.counters.constraintsAdded++
    return true
  }
}
