import { afterEach, describe, expect, test } from 'bun:test'
import { compileSqlForAnalysis } from '../dashboards/filters.ts'
import type { DashboardFilter } from '../shared/types.ts'
import { cleanup, duckdbOf, openTestEngine, onceForAllTests } from '../testing/harness.ts'
import { WAREHOUSE_CATALOG } from './duckdb.ts'
import { astTableDependencies, astTableDependenciesFromParsed, extractTablesFromAst } from './sql-ast.ts'

afterEach(cleanup)

const sharedEngine = onceForAllTests(() => openTestEngine())

const known = ['models.deals', 'models.deals_won', 'models.deal', 'demo.deal', 'demo.owner']
const shop = ['models.deals', 'shop.orders', 'shop.order_items']

describe('Warehouse.parseSqlAst', () => {
  test('parses valid SQL under the locked-down warehouse configuration', async () => {
    const db = duckdbOf(await sharedEngine())

    const parsed = await db.parseSqlAst('select amount from models.deals')
    expect(parsed.kind).toBe('parsed')
    if (parsed.kind !== 'parsed') throw new Error('expected parsed AST')
    expect(parsed.statements).toHaveLength(1)
    expect(parsed.statements[0]?.node.type).toBe('SELECT_NODE')
    expect(parsed.statements[0]?.node.from_table).toMatchObject({
      type: 'BASE_TABLE',
      schema_name: 'models',
      table_name: 'deals',
    })
  })

  test('returns an error result instead of throwing when SQL fails to parse', async () => {
    const db = duckdbOf(await sharedEngine())

    const failed = await db.parseSqlAst('select from where {{broken}}')
    expect(failed.kind).toBe('error')
    if (failed.kind !== 'error') throw new Error('expected parse error')
    expect(failed.errorType).toBe('parser')
    expect(failed.message.length).toBeGreaterThan(0)
  })

  test('returns an error result for non-SELECT statements DuckDB cannot serialize', async () => {
    const db = duckdbOf(await sharedEngine())

    const failed = await db.parseSqlAst('pivot models.deals on stage using sum(amount)')
    expect(failed.kind).toBe('error')
  })
})

describe('extractTablesFromAst', () => {
  test('extracts base tables while excluding CTEs across nested and recursive scopes', async () => {
    const db = duckdbOf(await sharedEngine())
    const parsed = await db.parseSqlAst(`
      with recursive
        seed as (
          with inner_cte as (select id from shop.orders)
          select id from inner_cte
        ),
        walk as (
          select id from seed
          union all
          select i.id from shop.order_items i join walk w on w.id = i.order_id
        )
      select * from walk
    `)
    if (parsed.kind !== 'parsed') throw new Error('expected parsed AST')

    const extracted = extractTablesFromAst(parsed.statements)
    expect([...extracted.tables].sort()).toEqual(['shop.order_items', 'shop.orders'])
    expect(extracted.hasDynamicQuery).toBe(false)
  })

  test('keeps a subquery CTE scoped so an outer reference to the same name still counts', async () => {
    const db = duckdbOf(await sharedEngine())
    const parsed = await db.parseSqlAst(
      'select * from (with deals as (select 1 as id) select * from deals) sub join deals on true',
    )
    if (parsed.kind !== 'parsed') throw new Error('expected parsed AST')

    const extracted = extractTablesFromAst(parsed.statements)
    expect([...extracted.tables]).toEqual(['deals'])
  })

  test('flags dynamic query() and query_table() calls while collecting their SQL/table arguments', async () => {
    const db = duckdbOf(await sharedEngine())
    const parsed = await db.parseSqlAst(
      "select * from query('select * from models.deals') join query_table('demo.owner') on true",
    )
    if (parsed.kind !== 'parsed') throw new Error('expected parsed AST')

    const extracted = extractTablesFromAst(parsed.statements)
    expect(extracted.hasDynamicQuery).toBe(true)
    expect(extracted.nestedQueries).toEqual(['select * from models.deals'])
    expect([...extracted.tables]).toEqual(['demo.owner'])
  })
})

describe('extractTablesFromAst, for checking a query before it runs', () => {
  test('lists every table reference with its catalog, each table function and function called, and each SHOW', async () => {
    const db = duckdbOf(await sharedEngine())
    const parsed = await db.parseSqlAst(`
      with checkpoints as (select * from _sync.stream_state)
      select current_setting('threads'), (select count(*) from other.shop.orders)
      from checkpoints, range(3), (describe shop.items)
    `)
    if (parsed.kind !== 'parsed') throw new Error('expected parsed AST')

    const extracted = extractTablesFromAst(parsed.statements)
    expect(extracted.references).toEqual([
      { catalog: '', schema: '_sync', table: 'stream_state' },
      { catalog: 'other', schema: 'shop', table: 'orders' },
      { catalog: '', schema: 'shop', table: 'items' },
    ])
    expect(extracted.tableFunctions).toEqual(['range'])
    expect(extracted.functions).toContain('current_setting')
    expect(extracted.functions).not.toContain('range')
    expect(extracted.shows).toEqual([{ showType: 'describe', ofQuery: true }])
  })
})

describe('astTableDependencies', () => {
  test('resolves base tables, catalog prefixes, quotes, and non-ASCII names', async () => {
    const db = duckdbOf(await sharedEngine())

    expect(
      await astTableDependencies(db, 'select * from MODELS . Deals d join demo.owner o on true', known),
    ).toEqual(['demo.owner', 'models.deals'])
    expect(await astTableDependencies(db, 'select * from "models"."deals"', known)).toEqual(['models.deals'])
    expect(await astTableDependencies(db, 'select * from "models.deals"', known)).toEqual([])
    expect(await astTableDependencies(db, 'select count(*) from wh.shop.orders', shop)).toEqual([
      'shop.orders',
    ])
    expect(await astTableDependencies(db, 'select * from "wh"."shop"."orders" o', shop)).toEqual([
      'shop.orders',
    ])
    expect(await astTableDependencies(db, 'select * from warehouse.shop.orders', shop)).toEqual([
      'shop.orders',
    ])
    expect(await astTableDependencies(db, `select * from ${WAREHOUSE_CATALOG}.shop.orders`, shop)).toEqual([
      'shop.orders',
    ])
    expect(await astTableDependencies(db, 'select * from other_catalog.shop.orders', shop)).toEqual([])
    expect(
      await astTableDependencies(db, 'select * from shop.verkäufe', ['shop.verkäufe', 'shop.verk']),
    ).toEqual(['shop.verkäufe'])
    const special = [...shop, 'shop.order/*items*/2024', "shop.o'neill -- staff", 'shop.my table']
    expect(await astTableDependencies(db, 'select * from shop."order/*items*/2024"', special)).toEqual([
      special[3]!,
    ])
    expect(await astTableDependencies(db, `select * from shop."O'Neill -- staff"`, special)).toEqual([
      special[4]!,
    ])
    expect(await astTableDependencies(db, 'select * from "shop" . "My Table" t', special)).toEqual([
      'shop.my table',
    ])
    expect(await astTableDependencies(db, 'SELECT * FROM Shop.Orders', ['Shop.Orders'])).toEqual([
      'Shop.Orders',
    ])
  })

  test('excludes CTEs and table aliases that shadow schema or table names', async () => {
    const db = duckdbOf(await sharedEngine())

    expect(
      await astTableDependencies(
        db,
        'with models as (select 1 as deals) select models.deals from models',
        known,
      ),
    ).toEqual([])
    expect(await astTableDependencies(db, 'select models.deals from demo.deal as models', known)).toEqual([
      'demo.deal',
    ])
    expect(
      await astTableDependencies(db, 'with deals as (select 1 as id) select * from deals', ['deals']),
    ).toEqual([])
    expect(
      await astTableDependencies(db, 'with deals as (select * from models.deals) select * from deals', known),
    ).toEqual(['models.deals'])
    expect(
      await astTableDependencies(
        db,
        'select s.models.deals as id from (select {deals: 1} as models) s',
        known,
      ),
    ).toEqual([])
  })

  test('follows set operations, subqueries across clauses, and unpivot sources', async () => {
    const db = duckdbOf(await sharedEngine())

    const unionSql = `
      with a as (select * from shop.orders)
      select * from a
      union all
      select * from shop.order_items
      except
      select * from models.deals
    `
    expect(await astTableDependencies(db, unionSql, shop)).toEqual([
      'models.deals',
      'shop.order_items',
      'shop.orders',
    ])

    const clauseSql = `
      select (select count(*) from demo.owner) as owners
      from demo.deal
      where id in (select id from models.deal)
      group by id
      having count(*) > (select count(*) from models.deals_won)
      qualify row_number() over () <= (select count(*) from models.deals)
    `
    expect(await astTableDependencies(db, clauseSql, known)).toEqual([
      'demo.deal',
      'demo.owner',
      'models.deal',
      'models.deals',
      'models.deals_won',
    ])

    expect(await astTableDependencies(db, 'select * from (unpivot models.deals on a, b)', known)).toEqual([
      'models.deals',
    ])
  })

  test('inspects query_table() and query() arguments including lists, multi-arg, and dynamic expressions', async () => {
    const db = duckdbOf(await sharedEngine())

    expect(await astTableDependencies(db, "select * from query_table('models.deals')", known)).toEqual([
      'models.deals',
    ])
    expect(
      await astTableDependencies(db, 'select * from QUERY_TABLE([\'"demo"."owner"\', \'demo.deal\'])', known),
    ).toEqual(['demo.deal', 'demo.owner'])
    expect(await astTableDependencies(db, "select * from query_table('models', 'deals')", known)).toEqual([
      'models.deals',
    ])
    expect(
      await astTableDependencies(db, "select * from query_table('wh', 'models', 'deals')", known),
    ).toEqual(['models.deals'])
    expect(
      await astTableDependencies(db, "select * from query_table('models.deals', by_name := true)", known),
    ).toEqual(['models.deals'])
    expect(await astTableDependencies(db, 'select * from query_table("models.deals")', known)).toEqual([
      'models.deals',
    ])
    expect(
      await astTableDependencies(
        db,
        "select * from query('select * from models.deals where stage = ''won''')",
        known,
      ),
    ).toEqual(['models.deals'])
    expect(
      await astTableDependencies(
        db,
        "select * from query('with models as (select 1 as deals) select models.deals from models')",
        known,
      ),
    ).toEqual([])
    expect(
      await astTableDependencies(
        db,
        "select * from query('select * from models.deals' || ' where 1 = 1')",
        known,
      ),
    ).toEqual(['models.deals'])
  })

  test('falls back to the token scanner when DuckDB cannot parse or serialize the SQL', async () => {
    const db = duckdbOf(await sharedEngine())

    expect(
      await astTableDependencies(db, 'select * from models.deals where {{period: created_at}}', known),
    ).toEqual(['models.deals'])
    expect(await astTableDependencies(db, 'pivot models.deals on stage using sum(amount)', known)).toEqual([
      'models.deals',
    ])
  })

  test('re-checks newly known tables against the cached parse result', async () => {
    const db = duckdbOf(await sharedEngine())
    const sql = 'select * from shop.refunds'

    expect(await astTableDependencies(db, sql, shop)).toEqual([])
    expect(await astTableDependencies(db, sql, [...shop, 'shop.refunds'])).toEqual(['shop.refunds'])
  })

  test('astTableDependenciesFromParsed reuses an existing parse result without re-parsing', async () => {
    const db = duckdbOf(await sharedEngine())
    const sql = 'select * from models.deals join demo.owner on true'
    const parsed = await db.parseSqlAst(sql)
    let nestedCalls = 0
    const spyParser = {
      parseSqlAst: async (query: string) => {
        nestedCalls++
        return db.parseSqlAst(query)
      },
    }

    expect(await astTableDependenciesFromParsed(spyParser, sql, parsed, known)).toEqual([
      'demo.owner',
      'models.deals',
    ])
    expect(nestedCalls).toBe(0)

    const brokenSql = 'select from where models.deals'
    const broken = await db.parseSqlAst(brokenSql)
    expect(await astTableDependenciesFromParsed(spyParser, brokenSql, broken, known)).toEqual([
      'models.deals',
    ])
    expect(nestedCalls).toBe(0)

    const nestedSql = "select * from query('select * from models.deals')"
    const nested = await db.parseSqlAst(nestedSql)
    expect(await astTableDependenciesFromParsed(spyParser, nestedSql, nested, known)).toEqual([
      'models.deals',
    ])
    expect(nestedCalls).toBe(1)
  })
})

describe('compileSqlForAnalysis', () => {
  const analysisFilters: DashboardFilter[] = [
    { id: 'period', label: 'Period', type: 'date_range', default: 'all_time' },
    { id: 'owner', label: 'Owner', type: 'select', multiple: true, options: ['Ada'] },
    { id: 'grain', label: 'Grain', type: 'grain', default: 'week' },
  ]

  test('expands date ranges, grains, and optional blocks into parseable SQL with bound parameters', async () => {
    const db = duckdbOf(await sharedEngine())
    const sql =
      'select {{grain: created_at}} as bucket, count(*) from models.deals where {{period: created_at}} [[and owner in {{owner}}]]'
    const compiled = compileSqlForAnalysis(sql, analysisFilters)

    expect(compiled).toContain('date_trunc($p1, local_time(created_at))')
    expect(compiled).toContain('created_at >= local_day_start(created_at, $p2)')
    expect(compiled).toContain('and owner in ($p4)')
    expect((await db.parseSqlAst(compiled)).kind).toBe('parsed')
  })

  test('returns raw SQL unchanged when placeholders cannot be compiled', () => {
    const broken = 'select * from models.deals where {{unknown_filter}}'
    expect(compileSqlForAnalysis(broken, analysisFilters)).toBe(broken)
  })
})
