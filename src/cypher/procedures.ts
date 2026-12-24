import { Neo4jError } from '../errors.ts'
import type { SchemaIndex } from '../store/graph.ts'
import { ANALYZERS } from '../store/fulltext.ts'
import { LIVE, NodeRecord, LabelSet, RelRecord, Shape, Vector } from '../store/records.ts'
import { toFloats, VectorIndex } from '../store/vector.ts'
import { dateTimeFromEpoch, Duration } from '../values/temporal.ts'
import { mkFloat } from '../values/int.ts'
import { type Procedure, type ProcedureField, signatureOf } from './calls.ts'
import { constraintStatement, constraintType, createStatement, providerOf } from './commands.ts'
import type { Exec } from './exec.ts'
import { AGGREGATES, ANY, FUNCTIONS, T, typeNames } from './functions.ts'
import { rankText, rankVectors } from './search.ts'
import { valueTypeName } from './types.ts'

/** Version that is reported to drivers and tools, which use it to choose features. */
export const NEO4J_VERSION = '2026.11.0'

export const BUILT_IN = new Map<string, Procedure>()

type Run = Procedure['run']
/** `name :: TYPE` or `name = default :: TYPE`, separated by commas. */
function fields(text: string): ProcedureField[] {
  if (text === '') return []
  return text.split(/, (?=\w+ (?:=|::))/).map((f) => {
    const m = /^(\w+)(?: = (.*?))? :: (.*)$/.exec(f)!
    const d = m[2]
    return { name: m[1]!, type: m[3]!, ...(d === undefined ? {} : { default: d === '{}' ? new Map() : d === 'null' ? null : d === 'true' ? true : d === "''" ? '' : Number(d) }) }
  })
}
function define(name: string, mode: Procedure['mode'], args: string, yields: string | null, description: string, run: Run, brief?: number): void {
  BUILT_IN.set(name, { name, mode, description, args: fields(args), yields: yields === null ? null : fields(yields), run, ...(brief === undefined ? {} : { brief }) })
}
const failed = (name: string, message: string): Neo4jError => new Neo4jError('Neo.ClientError.Procedure.ProcedureCallFailed', `Failed to invoke procedure \`${name}\`: ${message}`, { gqlStatus: '52N37' })
const noIndex = (name: string): Neo4jError => new Neo4jError('Neo.ClientError.Schema.IndexNotFound', `No such index '${name}'`, { gqlStatus: '22N69' })
const map = (o: Record<string, unknown>): Map<string, unknown> => new Map(Object.entries(o))
const when = (d: Date | number): unknown => {
  const ms = Number(d)
  return dateTimeFromEpoch(Math.floor(ms / 1000), (ms % 1000) * 1e6)
}
/** Runs once when nothing is returned. */
const act = (f: (args: unknown[], ctx: Exec) => void): Run => (args, ctx) => {
  f(args, ctx)
  return [[]]
}

// ---------------------------------------------------------------- the graph
function liveLabels(ctx: Exec): string[] {
  return ctx.tx.graph.labels.names.filter((_, id) => ctx.tx.nodesByLabel(id).next() !== null)
}
function liveTypes(ctx: Exec): string[] {
  return ctx.tx.graph.types.names.filter((_, id) => ctx.tx.relsByType(id).next() !== null)
}
define('db.labels', 'READ', '', 'label :: STRING', 'List all labels attached to nodes within a database.', (_, ctx) => liveLabels(ctx).map((l) => [l]))
define('db.relationshipTypes', 'READ', '', 'relationshipType :: STRING', 'List all types attached to relationships within a database.', (_, ctx) => liveTypes(ctx).map((l) => [l]))
define('db.propertyKeys', 'READ', '', 'propertyKey :: STRING', 'List all property keys in the database.', (_, ctx) => ctx.tx.graph.propertyKeys().map((k) => [k]))
define('db.createLabel', 'WRITE', 'newLabel :: STRING', null, 'Create a label', act(([l], ctx) => ctx.tx.graph.labels.ensure(l as string)))
define('db.createRelationshipType', 'WRITE', 'newRelationshipType :: STRING', null, 'Create a relationship type', act(([l], ctx) => ctx.tx.graph.types.ensure(l as string)))
define('db.createProperty', 'WRITE', 'newProperty :: STRING', null, 'Create a property key', act(([l], ctx) => ctx.tx.graph.keys.ensure(l as string)))
define('db.info', 'READ', '', 'id :: STRING, name :: STRING, creationDate :: STRING', 'Provides information regarding the database.', (_, { db }) => [[db.id.replaceAll('-', '').toUpperCase(), db.name, db.created.toISOString()]])
define('db.ping', 'READ', '', 'success :: BOOLEAN', 'Tests whether a client is correctly connected to a database.', () => [[true]])

interface Seen {
  names: readonly string[]
  count: number
  props: Map<string, { types: Set<string>; count: number }>
}
/** Collects which properties and types occur, passing control back now and then. */
function* survey(ctx: Exec, node: boolean): Generator<null, Seen[]> {
  const all = new Map<string, Seen>()
  const cursor = node ? ctx.tx.allNodes() : ctx.tx.allRels()
  for (let i = 0; ; i++) {
    if ((i & 1023) === 1023) yield null
    const rec = cursor.next()
    if (rec === null) return [...all.values()]
    const names = rec instanceof NodeRecord ? [...ctx.tx.labels(rec).names].sort() : [ctx.tx.graph.types.names[rec.type]!]
    const key = names.join('\0')
    let seen = all.get(key)
    if (!seen) all.set(key, (seen = { names, count: 0, props: new Map() }))
    seen.count++
    const { shape, values } = ctx.tx.props(rec)
    for (let k = 0; k < values.length; k++) {
      let p = seen.props.get(shape.keys[k]!)
      if (!p) seen.props.set(shape.keys[k]!, (p = { types: new Set(), count: 0 }))
      p.count++
      p.types.add(valueTypeName(values[k]))
    }
  }
}
const rowsOf = (seen: Seen[], head: (s: Seen) => unknown[]): unknown[][] =>
  seen.flatMap((s) => (s.props.size === 0 ? [[...head(s), null, null, false]] : [...s.props].map(([k, p]) => [...head(s), k, [...p.types].sort(), p.count === s.count])))
define('db.schema.nodeTypeProperties', 'READ', '', 'nodeType :: STRING, nodeLabels :: LIST<STRING>, propertyName :: STRING, propertyTypes :: LIST<STRING>, mandatory :: BOOLEAN', 'Show the derived property schema of the nodes in tabular form.', function* (_, ctx) {
  yield* rowsOf(yield* survey(ctx, true), (s) => [s.names.map((l) => `:\`${l}\``).join(''), s.names])
})
define('db.schema.relTypeProperties', 'READ', '', 'relType :: STRING, propertyName :: STRING, propertyTypes :: LIST<STRING>, mandatory :: BOOLEAN', 'Show the derived property schema of the relationships in tabular form.', function* (_, ctx) {
  yield* rowsOf(yield* survey(ctx, false), (s) => [`:\`${s.names[0]!}\``])
})
define('db.schema.visualization', 'READ', 'estimate = true :: BOOLEAN', 'nodes :: LIST<NODE>, relationships :: LIST<RELATIONSHIP>', 'Visualizes the schema of the data. A new node is returned for each label, and a relationship for each type between two labels.', function* (_, ctx) {
  const { graph } = ctx.tx
  const shape = ['name', 'indexes', 'constraints'].reduce((s, k) => s.with(k), Shape.EMPTY)
  const nodes = new Map<string, NodeRecord>()
  let id = -100
  for (const l of liveLabels(ctx)) {
    const indexes = [...graph.indexes.values()].filter((i) => i.def.kind === 'RANGE' && i.def.constraint === null && i.def.tokens.includes(l)).map((i) => i.def.props.join(','))
    const constraints = [...graph.constraints.values()].filter((c) => c.entity === 'NODE' && c.token === l).map((c) => constraintStatement(c))
    const n = new NodeRecord(id--, new LabelSet([], [l]), shape, [l, indexes, constraints])
    n.state = LIVE
    nodes.set(l, n)
  }
  const rels = new Map<string, RelRecord>()
  id = -100
  const cursor = ctx.tx.allRels()
  for (let i = 0; ; i++) {
    if ((i & 1023) === 1023) yield null
    const r = cursor.next()
    if (r === null) break
    for (const a of ctx.tx.labels(r.start).names) for (const b of ctx.tx.labels(r.end).names) {
      const key = `${r.type} ${a}\0${b}`
      if (rels.has(key)) continue
      const v = new RelRecord(id--, r.type, nodes.get(a)!, nodes.get(b)!, Shape.EMPTY.with('name'), [graph.types.names[r.type]!])
      v.state = LIVE
      rels.set(key, v)
    }
  }
  yield [[...nodes.values()], [...rels.values()]]
})

// ---------------------------------------------------------------- indexes
function* await_(pick: () => SchemaIndex[], seconds: unknown): Generator<null | unknown[]> {
  const end = Date.now() + Number(seconds) * 1000
  for (;;) {
    const list = pick()
    const bad = list.find((i) => i.failure !== null)
    if (bad) throw new Neo4jError('Neo.ClientError.Procedure.ProcedureCallFailed', `Index '${bad.def.name}' is in failed state: ${bad.failure}`, { gqlStatus: '52N37' })
    if (list.every((i) => i.online && !(i.data instanceof VectorIndex && i.data.pending > 0))) break
    if (Date.now() > end) throw new Neo4jError('Neo.ClientError.Procedure.ProcedureTimedOut', `Index '${list.find((i) => !i.online)?.def.name ?? ''}' did not come online in ${String(seconds)} seconds.`, { gqlStatus: '52N37' })
    yield null
  }
  yield []
}
const find = (ctx: Exec, name: unknown): SchemaIndex => {
  const i = ctx.tx.graph.indexes.get(name as string)
  if (!i) throw noIndex(String(name))
  return i
}
define('db.awaitIndex', 'READ', 'indexName :: STRING, timeOutSeconds = 300 :: INTEGER', null, 'Wait for an index to come online (for example: CALL db.awaitIndex("MyIndex", 300)).', ([name, s], ctx) => await_(() => [find(ctx, name)], s))
define('db.awaitIndexes', 'READ', 'timeOutSeconds = 300 :: INTEGER', null, 'Wait for all indexes to come online (for example: CALL db.awaitIndexes(300)).', ([s], ctx) => await_(() => [...ctx.tx.graph.indexes.values()], s))
define('db.resampleIndex', 'READ', 'indexName :: STRING', null, 'Checks that the index exists. Statistics are always up to date here.', act(([name], ctx) => find(ctx, name)))
define('db.resampleOutdatedIndexes', 'READ', '', null, 'Does nothing. Statistics are always up to date here.', act(() => {}))
define('db.prepareForReplanning', 'READ', 'timeOutSeconds = 300 :: INTEGER', null, 'Clears the query plan cache.', act((_, ctx) => void ctx.db.clearPlans()))
define('db.clearQueryCaches', 'DBMS', '', 'value :: STRING', 'Clears all query caches.', (_, ctx) => {
  const n = ctx.db.clearPlans()
  return [[n === 0 ? 'Query cache already empty.' : `Query caches successfully cleared of ${n} queries.`]]
})

define('db.index.fulltext.listAvailableAnalyzers', 'READ', '', 'analyzer :: STRING, description :: STRING, stopwords :: LIST<STRING>', 'List the available analyzers that the full-text indexes can be configured with.', () =>
  Object.entries(ANALYZERS).map(([name, a]) => [name, a.description, [...a.stopWords]]))
define('db.index.fulltext.awaitEventuallyConsistentIndexRefresh', 'READ', '', null, 'Does nothing. Full-text indexes are always up to date here.', act(() => {}))

function fullText(proc: string, entity: 'NODE' | 'RELATIONSHIP'): Run {
  return ([name, query, options], ctx) => {
    const index = ctx.tx.graph.indexes.get(name as string)
    if (index?.def.kind !== 'FULLTEXT') throw failed(proc, `There is no such fulltext schema index: ${String(name)}`)
    if (index.def.entity !== entity) throw failed(proc, `The '${String(name)}' index (${index.def.entity === 'NODE' ? 'nodes' : 'relationships'}) is an index on ${index.def.entity === 'NODE' ? 'nodes' : 'relationships'}, so it cannot be queried for ${entity === 'NODE' ? 'nodes' : 'relationships'}.`)
    if (!index.online) throw failed(proc, `The index '${String(name)}' is still being built.`)
    const o = options as Map<string, unknown>
    const analyzer = o.get('analyzer')
    if (analyzer !== undefined && !Object.hasOwn(ANALYZERS, String(analyzer))) throw failed(proc, `Could not create fulltext analyzer: ${String(analyzer)}`)
    let hits: ReturnType<typeof rankText>
    try {
      hits = rankText(ctx, index, query as string, analyzer === undefined ? undefined : ANALYZERS[String(analyzer)]!)
    } catch (e) {
      throw e instanceof Neo4jError ? failed(proc, e.message) : e
    }
    const skip = Number(o.get('skip') ?? 0), limit = o.get('limit')
    return hits.slice(skip, limit === undefined || limit === null ? undefined : skip + Number(limit)).map((h) => [h.rec, mkFloat(h.score)])
  }
}
define('db.index.fulltext.queryNodes', 'READ', 'indexName :: STRING, queryString :: STRING, options = {} :: MAP', 'node :: NODE, score :: FLOAT', "Query the given full-text index. Returns the matching nodes and their score, best first. `options` takes 'skip', 'limit' and 'analyzer'.", fullText('db.index.fulltext.queryNodes', 'NODE'))
define('db.index.fulltext.queryRelationships', 'READ', 'indexName :: STRING, queryString :: STRING, options = {} :: MAP', 'relationship :: RELATIONSHIP, score :: FLOAT', "Query the given full-text index. Returns the matching relationships and their score, best first. `options` takes 'skip', 'limit' and 'analyzer'.", fullText('db.index.fulltext.queryRelationships', 'RELATIONSHIP'))

function vectorQuery(proc: string, entity: 'NODE' | 'RELATIONSHIP'): Run {
  return ([name, k, query], ctx) => {
    const index = find(ctx, name)
    if (index.def.kind !== 'VECTOR' || index.def.entity !== entity) throw failed(proc, `The index '${String(name)}' is not a vector index on ${entity === 'NODE' ? 'nodes' : 'relationships'}.`)
    const count = Number(k)
    if (count < 1) throw failed(proc, `'numberOfNearestNeighbours' must be positive`)
    const q = toFloats(query)
    const data = index.data as VectorIndex
    if (q === null) throw failed(proc, "'query' must be a non-empty list of finite numbers")
    if (data.dimensions !== null && data.dimensions !== q.length) throw failed(proc, `Index query vector has ${q.length} dimensions, but indexed vectors have ${data.dimensions}.`)
    return rankVectors(ctx, index, q, count).map((h) => [h.rec, mkFloat(h.score)])
  }
}
define('db.index.vector.queryNodes', 'READ', 'indexName :: STRING, numberOfNearestNeighbours :: INTEGER, query :: ANY', 'node :: NODE, score :: FLOAT', 'Query the given node vector index. Returns the nearest neighbors to the query vector and their similarity score, best first.', vectorQuery('db.index.vector.queryNodes', 'NODE'))
define('db.index.vector.queryRelationships', 'READ', 'indexName :: STRING, numberOfNearestNeighbours :: INTEGER, query :: ANY', 'relationship :: RELATIONSHIP, score :: FLOAT', 'Query the given relationship vector index. Returns the nearest neighbors to the query vector and their similarity score, best first.', vectorQuery('db.index.vector.queryRelationships', 'RELATIONSHIP'))
function setVector(proc: string, what: string): Run {
  return act(([rec, key, vector], ctx) => {
    if (!(rec instanceof NodeRecord || rec instanceof RelRecord)) throw failed(proc, `'${what}' must not be null`)
    const v = toFloats(vector)
    if (v === null) throw failed(proc, "'vector' must be a non-empty list of finite numbers")
    ctx.tx.setProp(rec, key as string, vector instanceof Vector ? vector : [...v].map(mkFloat))
  })
}
define('db.create.setNodeVectorProperty', 'WRITE', 'node :: NODE, key :: STRING, vector :: ANY', null, 'Set a vector property on a given node, as 32-bit floats.', setVector('db.create.setNodeVectorProperty', 'node'))
define('db.create.setRelationshipVectorProperty', 'WRITE', 'relationship :: RELATIONSHIP, key :: STRING, vector :: ANY', null, 'Set a vector property on a given relationship, as 32-bit floats.', setVector('db.create.setRelationshipVectorProperty', 'relationship'))

define('db.stats.retrieve', 'READ', 'section :: STRING, config = {} :: MAP', 'section :: STRING, data :: MAP', "Retrieve statistical data about the current database. The only section is 'GRAPH COUNTS'.", ([section], ctx) => {
  if (String(section).toUpperCase() !== 'GRAPH COUNTS') throw failed('db.stats.retrieve', `Unknown retrieve section '${String(section)}'. The only section is 'GRAPH COUNTS'.`)
  const { graph } = ctx.tx
  return [['GRAPH COUNTS', map({
    relationships: [map({ count: graph.rels.size }), ...graph.types.names.map((n, i) => map({ relationshipType: n, count: graph.typeCount(i) }))],
    nodes: [map({ count: graph.nodes.size }), ...graph.labels.names.map((n, i) => map({ label: n, count: graph.labelCount(i) }))],
    indexes: [...graph.indexes.values()].map((i) => map({ labels: i.def.tokens, properties: i.def.props, indexType: i.def.kind })),
    constraints: [...graph.constraints.values()].map((c) => map({ label: c.token, properties: c.props, type: constraintType(c) })),
  })]]
})

// ---------------------------------------------------------------- the server
define('dbms.components', 'DBMS', '', 'name :: STRING, versions :: LIST<STRING>, edition :: STRING', 'List DBMS components and their versions.', () => [['Neo4j Kernel', [NEO4J_VERSION], 'community'], ['Cypher', ['5', '25'], '']])
define('dbms.info', 'DBMS', '', 'id :: STRING, name :: STRING, creationDate :: STRING', 'Provides information regarding the DBMS.', (_, { db }) => [[db.id.replaceAll('-', '').toUpperCase(), 'system', db.created.toISOString()]])
define('dbms.showCurrentUser', 'DBMS', '', 'username :: STRING, roles :: LIST<STRING>, flags :: LIST<STRING>', 'Show the current user.', (_, ctx) => [[ctx.user, null, []]])
define('dbms.listConfig', 'DBMS', "searchString = '' :: STRING", 'name :: STRING, description :: STRING, value :: STRING, dynamic :: BOOLEAN, defaultValue :: STRING, startupValue :: STRING, explicitlySet :: BOOLEAN, validValues :: STRING', 'List the currently active configuration settings.', ([s], { db }) =>
  db.admin.settings().filter((x) => x.name.includes(String(s).toLowerCase())).map((x) => [x.name, x.description, x.value, false, x.value, x.value, false, '']))
define('dbms.clientConfig', 'DBMS', '', 'name :: STRING, description :: STRING, value :: STRING, dynamic :: BOOLEAN, defaultValue :: STRING, startupValue :: STRING, explicitlySet :: BOOLEAN, validValues :: STRING', 'Settings for client applications such as the Neo4j Browser.', (_, { db }) => [
  ['browser.post_connect_cmd', 'Commands that the Neo4j Browser runs after it connects.', '', 'A string.'],
  ['browser.remote_content_hostname_whitelist', 'Hosts from which the Neo4j Browser may load guides.', 'guides.neo4j.com,localhost', 'A string.'],
  ['client.allow_telemetry', 'Whether client applications may report how they are used.', 'false', 'A boolean.'],
  ['dbms.security.auth_enabled', 'Whether a password is needed.', db.admin.settings().find((x) => x.name === 'dbms.security.auth_enabled')?.value ?? 'false', 'A boolean.'],
].map(([name, description, value, valid]) => [name, description, value, false, value, value, false, valid]))
define('dbms.listConnections', 'DBMS', '', 'connectionId :: STRING, connectTime :: STRING, connector :: STRING, username :: STRING, userAgent :: STRING, serverAddress :: STRING, clientAddress :: STRING', 'List all accepted network connections.', (_, { db }) =>
  db.admin.connections().map((c) => ['connectionId', 'connectTime', 'connector', 'username', 'userAgent', 'serverAddress', 'clientAddress'].map((k) => c[k] ?? null)))
const kill: Run = ([ids], { db }) => (Array.isArray(ids) ? ids : [ids]).map((id) => {
  const r = db.admin.killConnection(String(id))
  return [id, r ?? 'n/a', r === null ? 'No connection found with this id' : 'Connection found']
})
define('dbms.killConnection', 'DBMS', 'id :: STRING', 'connectionId :: STRING, username :: STRING, message :: STRING', 'Kill network connection with the given connection id.', kill)
define('dbms.killConnections', 'DBMS', 'ids :: LIST<STRING>', 'connectionId :: STRING, username :: STRING, message :: STRING', 'Kill all network connections with the given connection ids.', kill)
define('dbms.listCapabilities', 'DBMS', '', 'name :: STRING, description :: STRING, value :: ANY', 'List capabilities.', () => [])
for (const name of ['dbms.routing.getRoutingTable', 'dbms.cluster.routing.getRoutingTable']) {
  define(name, 'DBMS', 'context :: MAP, database = null :: STRING', 'ttl :: INTEGER, servers :: LIST<MAP>', "Returns the advertised bolt capable endpoints for a given database, divided by each endpoint's capabilities.", ([context], { db }) => {
    const address = (context as Map<string, unknown>).get('address') ?? db.admin.address()
    return [[300, ['WRITE', 'READ', 'ROUTE'].map((role) => map({ addresses: [address], role }))]]
  })
}
define('tx.getMetaData', 'DBMS', '', 'metadata :: MAP', 'Provides attached transaction metadata.', (_, ctx) => [[new Map(ctx.txMetadata)]])
define('tx.setMetaData', 'DBMS', 'data :: MAP', null, 'Attaches a map of data to the transaction. It shows up in SHOW TRANSACTIONS.', act(([data], ctx) => {
  ctx.txMetadata.clear()
  for (const [k, v] of data as Map<string, unknown>) ctx.txMetadata.set(k, v)
}))

// ---------------------------------------------------------------- SHOW
function show(name: string, brief: string, more: string, run: (args: unknown[], ctx: Exec) => Iterable<Record<string, unknown>>, mode: Procedure['mode'] = 'READ'): void {
  const columns = fields(more === '' ? brief : `${brief}, ${more}`)
  BUILT_IN.set(name, {
    name, mode, description: '', args: [], yields: columns, brief: fields(brief).length,
    run: function* (args, ctx) {
      for (const r of run(args, ctx)) yield columns.map((c) => r[c.name] ?? null)
    },
  })
}
show('show:index', 'id :: INTEGER, name :: STRING, state :: STRING, populationPercent :: FLOAT, type :: STRING, entityType :: STRING, labelsOrTypes :: LIST<STRING>, properties :: LIST<STRING>, indexProvider :: STRING, owningConstraint :: STRING, lastRead :: ZONED DATETIME, readCount :: INTEGER',
  'trackedSince :: ZONED DATETIME, options :: MAP, failureMessage :: STRING, createStatement :: STRING', ([kind], ctx) => {
    const { graph } = ctx.tx
    const wanted = kind === undefined || kind === 'ALL' ? null : kind
    return [...graph.indexes.values()].filter((i) => wanted === null || i.def.kind === wanted).sort((a, b) => (a.def.name < b.def.name ? -1 : 1)).map((i) => {
      const { def } = i
      const last = def.entity === 'NODE' ? graph.nextNodeId : graph.nextRelId
      const left = i.data instanceof VectorIndex ? i.data.pending : 0
      const percent = i.failure !== null ? 0 : i.filled !== Infinity ? Math.max(0, (100 * (i.filled + 1)) / Math.max(last, 1)) : left > 0 ? (100 * (1 - left / Math.max((i.data as VectorIndex).size, 1))) : 100
      return {
        id: def.id, name: def.name, state: i.failure !== null ? 'FAILED' : i.online ? 'ONLINE' : 'POPULATING', populationPercent: mkFloat(percent), type: def.kind, entityType: def.entity,
        labelsOrTypes: def.kind === 'LOOKUP' ? null : [...def.tokens], properties: def.kind === 'LOOKUP' ? null : [...def.props, ...(def.extra ?? [])], indexProvider: providerOf(def), owningConstraint: def.constraint,
        lastRead: i.lastRead === null ? null : when(i.lastRead), readCount: i.readCount, trackedSince: when(ctx.db.created), options: map({ indexConfig: map(def.options) }), failureMessage: i.failure ?? '', createStatement: createStatement(graph, def),
      }
    })
  })
show('show:constraint', 'id :: INTEGER, name :: STRING, type :: STRING, entityType :: STRING, labelsOrTypes :: LIST<STRING>, properties :: LIST<STRING>, enforcedLabel :: STRING, ownedIndex :: STRING, propertyType :: STRING',
  'classification :: STRING, options :: MAP, createStatement :: STRING', ([kind], ctx) => {
    const wanted = kind === undefined || kind === 'ALL' ? null : String(kind)
    return [...ctx.tx.graph.constraints.values()].filter((c) => wanted === null || constraintType(c).includes(wanted)).sort((a, b) => (a.name < b.name ? -1 : 1)).map((c) => {
      const statement = constraintStatement(c)
      return {
        id: c.id, name: c.name, type: constraintType(c), entityType: c.entity, labelsOrTypes: [c.token], properties: [...c.props], enforcedLabel: null, ownedIndex: c.index,
        propertyType: c.type === null ? null : statement.slice(statement.lastIndexOf(':: ') + 3), classification: 'undesignated', options: c.index === null ? null : map({ indexConfig: new Map() }), createStatement: statement,
      }
    })
  })
for (const [name, brief] of [['show:procedure', 'name :: STRING, description :: STRING, mode :: STRING, worksOnSystem :: BOOLEAN'], ['show:function', 'name :: STRING, category :: STRING, description :: STRING']] as const) {
  const more = 'signature :: STRING, argumentDescription :: LIST<MAP>, returnDescription :: ANY, admin :: BOOLEAN, aggregating :: BOOLEAN, isBuiltIn :: BOOLEAN, rolesExecution :: LIST<STRING>, rolesBoostedExecution :: LIST<STRING>, isDeprecated :: BOOLEAN, deprecatedBy :: STRING, option :: MAP'
  const drop = name === 'show:procedure' ? /, (aggregating|isBuiltIn) :: BOOLEAN/g : /, admin :: BOOLEAN|, option :: MAP/g
  show(name, brief, more.replace(drop, ''), (_, ctx) => (name === 'show:procedure' ? procedures(ctx) : functions()))
}
const argument = (f: ProcedureField): Map<string, unknown> => map({ name: f.name, description: `${f.name} :: ${f.type}`, isDeprecated: false, ...('default' in f ? { default: `DefaultParameterValue{value=${JSON.stringify(f.default) ?? 'null'}, type=${f.type}}` } : {}), type: f.type })
function procedures(ctx: Exec): Record<string, unknown>[] {
  return [...ctx.db.procedures.values()].filter((p) => !p.name.includes(':')).sort((a, b) => (a.name < b.name ? -1 : 1)).map((p) => ({
    name: p.name, description: p.description, mode: p.mode, worksOnSystem: p.mode === 'DBMS', signature: signatureOf(p), argumentDescription: p.args.map(argument), returnDescription: (p.yields ?? []).map(argument),
    admin: false, rolesExecution: null, rolesBoostedExecution: null, isDeprecated: false, deprecatedBy: null, option: map({ deprecated: false }),
  }))
}
const typeText = (mask: number): string => (typeNames(mask) === 'Any' ? 'ANY' : typeNames(mask & ~T.NULL).replace(/ or |, /g, ' | ').toUpperCase().replace(/LIST<T>/, 'LIST<ANY>').replace('LOCALDATETIME', 'LOCAL DATETIME').replace('LOCALTIME', 'LOCAL TIME').replace(/\bDATETIME/, 'ZONED DATETIME'))
const AGGREGATE_NAMES: Record<string, string> = { stdev: 'stDev', stdevp: 'stDevP', percentilecont: 'percentileCont', percentiledisc: 'percentileDisc' }
function functions(): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  const add = (name: string, category: string, args: readonly number[], min: number, ret: number, aggregating: boolean): void => {
    const list = args.map((a, i) => ({ name: args.length === 1 ? 'input' : `input${i + 1}`, type: typeText(a) }))
    const signature = `${name}(${list.map((a, i) => `${i >= min ? '[' : ''}${a.name} :: ${a.type}${i >= min ? ']' : ''}`).join(', ')}) :: ${typeText(ret)}`
    out.push({ name, category, description: `${name}(${list.map((a) => a.name).join(', ')})`, signature, isBuiltIn: true, argumentDescription: list.map((a) => argument(a)), returnDescription: typeText(ret), aggregating, rolesExecution: null, rolesBoostedExecution: null, isDeprecated: false, deprecatedBy: null })
  }
  for (const f of FUNCTIONS.values()) add(f.name, f.category, f.args, f.min, f.ret, false)
  for (const [name, a] of Object.entries(AGGREGATES)) add(AGGREGATE_NAMES[name] ?? name, 'Aggregating', a.args, a.args.length, a.ret, true)
  for (const name of ['all', 'any', 'none', 'single']) add(name, 'Predicate', [T.LIST], 1, T.BOOL, false)
  // These are read by the parser.
  add('allReduce', 'Predicate', [T.LIST], 1, T.BOOL, false)
  add('exists', 'Predicate', [T.PATH], 1, T.BOOL, false)
  add('property_exists', 'Predicate', [T.NODE | T.REL | T.MAP, T.STR], 2, T.BOOL, false)
  add('reduce', 'List', [T.LIST], 1, ANY, false)
  add('shortestPath', 'Path', [T.PATH], 1, T.PATH, false)
  add('allShortestPaths', 'Path', [T.PATH], 1, T.LIST, false)
  return out.sort((a, b) => (String(a['name']) < String(b['name']) ? -1 : 1))
}
show('show:setting', 'name :: STRING, value :: STRING, isDynamic :: BOOLEAN, defaultValue :: STRING, description :: STRING', 'startupValue :: STRING, isExplicitlySet :: BOOLEAN, validValues :: STRING, isDeprecated :: BOOLEAN', (args, { db }) => {
  const names = args.flat().map(String)
  return db.admin.settings().filter((s) => names.length === 0 || names.includes(s.name)).map((s) => ({ ...s, isDynamic: false, defaultValue: s.value, startupValue: s.value, isExplicitlySet: false, validValues: '', isDeprecated: false }))
})
show('show:transaction', 'database :: STRING, transactionId :: STRING, currentQueryId :: STRING, connectionId :: STRING, clientAddress :: STRING, username :: STRING, currentQuery :: STRING, startTime :: ZONED DATETIME, status :: STRING, elapsedTime :: DURATION',
  'outerTransactionId :: STRING, metaData :: MAP, parameters :: MAP, planner :: STRING, runtime :: STRING, indexes :: LIST<MAP>, currentQueryStartTime :: ZONED DATETIME, protocol :: STRING, requestUri :: STRING, statusDetails :: STRING, resourceInformation :: MAP, activeLockCount :: INTEGER, currentQueryElapsedTime :: DURATION, waitTime :: DURATION, idleTime :: DURATION', (args, { db }) => {
    const ids = args.flat().map(String)
    const now = Date.now()
    const span = (since: unknown): Duration => {
      const ms = Math.max(now - Number(since), 0)
      return new Duration(0, 0, Math.floor(ms / 1000), (ms % 1000) * 1e6)
    }
    return db.admin.transactions().filter((t) => ids.length === 0 || ids.includes(String(t['transactionId']))).map((t) => ({
      ...t, startTime: when(t['startTime'] as Date), elapsedTime: span(t['startTime']), currentQueryStartTime: when((t['queryStart'] ?? t['startTime']) as Date), currentQueryElapsedTime: span(t['queryStart'] ?? t['startTime']), planner: 'cost', runtime: 'slotted', indexes: [], resourceInformation: new Map(),
    }))
  }, 'DBMS')
show('terminate:transaction', 'transactionId :: STRING, username :: STRING, message :: STRING', '', (args, ctx) => args.flat().map((id) => {
  const r = ctx.db.admin.terminate(String(id), ctx.user)
  return { transactionId: r.id, username: r.username, message: r.message }
}), 'DBMS')
show('show:database', 'name :: STRING, type :: STRING, aliases :: LIST<STRING>, access :: STRING, address :: STRING, role :: STRING, writer :: BOOLEAN, requestedStatus :: STRING, currentStatus :: STRING, statusMessage :: STRING, default :: BOOLEAN, home :: BOOLEAN, constituents :: LIST<STRING>',
  'databaseID :: STRING, serverID :: STRING, currentPrimariesCount :: INTEGER, currentSecondariesCount :: INTEGER, creationTime :: ZONED DATETIME, lastStartTime :: ZONED DATETIME, store :: STRING, lastCommittedTxn :: INTEGER, replicationLag :: INTEGER', ([which], { db }) =>
    db.admin.databases().filter((d) => which === undefined || which === 'ALL' || (which === 'HOME' || which === 'DEFAULT' ? d['default'] === true : d['name'] === which)).map((d) => ({ ...d, creationTime: when(db.created), lastStartTime: when(d['started'] as Date ?? db.created) })), 'DBMS')
for (const name of ['show:user', 'show:currentuser']) {
  show(name, 'user :: STRING, roles :: LIST<STRING>, passwordChangeRequired :: BOOLEAN, suspended :: BOOLEAN, home :: STRING', '', (_, ctx) => {
    const all = ctx.db.admin.users()
    return name === 'show:user' ? all : all.filter((u) => u['user'] === ctx.user)
  }, 'DBMS')
}
