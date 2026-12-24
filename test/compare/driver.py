# Uses the official Python driver in many ways and prints the answers, to compare two servers:
#   pip install neo4j pytz; python test/compare/driver.py bolt://localhost:7687 user password
# Deletes everything in the database.
import sys, asyncio, datetime, warnings
warnings.filterwarnings('ignore')
import neo4j
from neo4j import GraphDatabase, AsyncGraphDatabase
from neo4j.time import Date, DateTime, Duration, Time
from neo4j.spatial import CartesianPoint, WGS84Point
from neo4j.vector import Vector
import pytz
url, *auth = sys.argv[1:4]
auth = tuple(auth)
with GraphDatabase.driver(url, auth=auth) as d:
    d.verify_connectivity(); d.verify_authentication()
    print(d.get_server_info().protocol_version, d.supports_multi_db())
    d.execute_query('MATCH (n) DETACH DELETE n')
    vals = dict(a=1, b=2**62, c=1.0, d='é😀', e=[1, None, 2.5], f={'x': [1]}, g=Date(2024, 2, 29), h=DateTime(2024, 1, 1, 10, 0, 0, 123456789, tzinfo=pytz.timezone('Europe/Paris')), i=Time(1, 2, 3, 4),
      j=Duration(months=1, days=2, seconds=3, nanoseconds=4), k=CartesianPoint((1.5, 2)), l=WGS84Point((1, 2, 3)), m=b'\x00\xff', n=True, o=None, p=datetime.timedelta(days=1, seconds=5), q=datetime.datetime(2024, 1, 1), v=Vector([1, 2, 3], 'i8'))
    r = d.execute_query('RETURN ' + ', '.join(f'${k} AS {k}' for k in vals), vals)
    print({k: v for k, v in r.records[0].data().items()})
    r = d.execute_query('CREATE (a:P $p)-[r:K {w: 1}]->(b:P:Q) RETURN a, r, b, valueType($p.a) AS t', p={'a': 1, 'b': b'xy'})
    print(r.records[0]['a']._properties, sorted(r.records[0]['b'].labels), r.records[0]['r'].type, r.records[0]['t'], r.summary.counters)
    with d.session() as s:
        s.run('MATCH (n:C) DELETE n').consume()
        s.run('CREATE (:C {v: 0})').consume()
        def inc(tx):
            v = tx.run('MATCH (c:C) SET c.lock = 1 RETURN c.v AS v').single(strict=True)['v']
            tx.run('MATCH (c:C) SET c.v = $v', v=v + 1)
        from concurrent.futures import ThreadPoolExecutor
        def one(_):
            with d.session() as s2: s2.execute_write(inc)
        with ThreadPoolExecutor(16) as ex: list(ex.map(one, range(200)))
        print('counter', s.run('MATCH (c:C) RETURN c.v AS v').single()['v'], 'bookmarks', len(s.last_bookmarks().raw_values))
        print('streamed', sum(rec[0] for rec in s.run('UNWIND range(1, 50000) AS i RETURN i')))
        res = s.run('UNWIND range(1, 1000000) AS i RETURN i'); next(iter(res)); print('early end', res.consume().query_type)
        try: s.run('RETURN 1/0').consume()
        except neo4j.exceptions.ClientError as e: print(type(e).__name__, e.code, e.gql_status, e.message, e.is_retryable())
        try: s.run('RETRUN 1').consume()
        except neo4j.exceptions.CypherSyntaxError as e: print(type(e).__name__, e.message.split('\n')[0][:70])
        s.run('CREATE CONSTRAINT IF NOT EXISTS FOR (u:U) REQUIRE u.id IS UNIQUE').consume(); s.run('MERGE (:U {id: 1})').consume()
        try: s.run('CREATE (:U {id: 1})').consume()
        except neo4j.exceptions.ConstraintError as e: print(type(e).__name__, e.gql_status, e.message.split('Node(')[0], [str(e.__cause__)[:60]])
        try:
            with s.begin_transaction(timeout=0.3) as tx: tx.run('UNWIND range(1, 100000000000) AS i RETURN count(*)').consume()
        except Exception as e: print(type(e).__name__, e.code)
    if neo4j.__version__: print('graph', len(d.execute_query('MATCH p = (:P)-[:K]->() RETURN p', result_transformer_=neo4j.Result.graph).nodes))
    print(d.execute_query('RETURN 1 AS a', database_='neo4j').summary.database, d.execute_query('SHOW DATABASES YIELD name RETURN collect(name) AS n', database_='system').records[0]['n'])
async def main():
    async with AsyncGraphDatabase.driver(url.replace('bolt', 'neo4j'), auth=auth) as d:
        async def q(i): return (await d.execute_query('RETURN $i AS i', i=i, routing_='r')).records[0]['i']
        print('async', sum(await asyncio.gather(*[q(i) for i in range(500)])))
asyncio.run(main())
