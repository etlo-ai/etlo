import { afterEach, describe, expect, test } from 'bun:test'
import { compileSqlForAnalysis } from '../dashboards/filters.ts'
import type { DashboardFilter } from '../shared/types.ts'
import { cleanup, duckdbOf, openTestEngine, onceForAllTests } from '../testing/harness.ts'
import { extractColumnLineage } from '../db/sql-column-lineage.ts'

afterEach(cleanup)

const sharedEngine = onceForAllTests(() => openTestEngine())

const schemas = new Map<string, readonly string[]>([
  ['demo.deal', ['id', 'owner_id', 'amount', 'stage', 'closed_at', '_deleted', '_synced_at']],
  ['demo.owner', ['id', 'owner_id', 'name', 'bonus', '_deleted']],
  ['demo.invoice', ['id', 'total', 'issued_at', '_deleted']],
  ['models.deals', ['id', 'amount', 'closed_at', 'owner_name']],
])

async function analyze(sql: string, tableColumns: ReadonlyMap<string, readonly string[]> = schemas) {
  const db = duckdbOf(await sharedEngine())
  const parsed = await db.parseSqlAst(sql)
  if (parsed.kind !== 'parsed') throw new Error(`Expected SQL to parse: ${parsed.message}`)
  return extractColumnLineage(parsed.statements, tableColumns)
}

describe('extractColumnLineage', () => {
  test('traces projections, aliases, expressions, aggregates, and window functions while keeping filters separate', async () => {
    const lineage = await analyze(`
      select
        d.id,
        coalesce(d.amount, 0) + o.bonus as total_value,
        case when d.stage = 'won' then d.amount else 0 end as won_amount,
        count(*) filter (where d.stage = 'won') as won_count,
        sum(d.amount) over (partition by d.owner_id order by d.closed_at) as running_total
      from demo.deal d
      join demo.owner o on d.owner_id = o.id
      where not d._deleted
      group by d.id, d.amount, o.bonus, d.stage, d.owner_id, d.closed_at
    `)

    expect(lineage.partial).toBe(false)
    expect(lineage.outputs).toEqual([
      { column: 'id', sources: [{ table: 'demo.deal', column: 'id' }] },
      {
        column: 'total_value',
        sources: [
          { table: 'demo.deal', column: 'amount' },
          { table: 'demo.owner', column: 'bonus' },
        ],
      },
      {
        column: 'won_amount',
        sources: [
          { table: 'demo.deal', column: 'amount' },
          { table: 'demo.deal', column: 'stage' },
        ],
      },
      {
        column: 'won_count',
        sources: [{ table: 'demo.deal', column: 'stage' }],
      },
      {
        column: 'running_total',
        sources: [
          { table: 'demo.deal', column: 'amount' },
          { table: 'demo.deal', column: 'closed_at' },
          { table: 'demo.deal', column: 'owner_id' },
        ],
      },
    ])

    for (const output of lineage.outputs) {
      expect(output.sources.some((source) => source.column === '_deleted')).toBe(false)
    }

    expect(lineage.filters).toContainEqual({
      table: 'demo.deal',
      column: '_deleted',
      clauses: ['where'],
    })
    expect(lineage.filters).toContainEqual({
      table: 'demo.owner',
      column: 'id',
      clauses: ['join'],
    })
    expect(lineage.filters).toContainEqual({
      table: 'demo.deal',
      column: 'owner_id',
      clauses: ['group_by', 'join'],
    })
  })

  test('expands SELECT *, table.*, EXCLUDE, REPLACE, and RENAME against table column lists', async () => {
    const excluded = await analyze(
      'select * exclude (_deleted, _synced_at) from demo.deal where not _deleted',
    )
    expect(excluded.partial).toBe(false)
    expect(excluded.outputs.map((output) => output.column)).toEqual([
      'id',
      'owner_id',
      'amount',
      'stage',
      'closed_at',
    ])
    expect(excluded.outputs.find((output) => output.column === 'amount')?.sources).toEqual([
      { table: 'demo.deal', column: 'amount' },
    ])
    expect(excluded.filters).toEqual([{ table: 'demo.deal', column: '_deleted', clauses: ['where'] }])

    const qualified = await analyze(`
      select
        d.* exclude (d._deleted, d._synced_at) replace (d.amount + o.bonus as amount) rename (d.stage as deal_stage),
        o.name as owner_name
      from demo.deal d
      join demo.owner o on d.owner_id = o.id
    `)
    expect(qualified.partial).toBe(false)
    expect(qualified.outputs.map((output) => output.column)).toEqual([
      'id',
      'owner_id',
      'amount',
      'deal_stage',
      'closed_at',
      'owner_name',
    ])
    expect(qualified.outputs.find((output) => output.column === 'amount')?.sources).toEqual([
      { table: 'demo.deal', column: 'amount' },
      { table: 'demo.owner', column: 'bonus' },
    ])
    expect(qualified.outputs.find((output) => output.column === 'deal_stage')?.sources).toEqual([
      { table: 'demo.deal', column: 'stage' },
    ])
  })

  test('traces through chained CTEs, CTE column aliases, recursive CTEs, and FROM subqueries', async () => {
    const cteLineage = await analyze(`
      with
        clean (deal_id, deal_amount, owner_id) as (
          select id, amount, owner_id from demo.deal where not _deleted
        ),
        enriched as (
          select c.deal_id, c.deal_amount + o.bonus as total
          from clean c
          join demo.owner o on c.owner_id = o.id
        )
      select sub.id_out, sub.total_out
      from (select deal_id, total from enriched) sub (id_out, total_out)
    `)

    expect(cteLineage.partial).toBe(false)
    expect(cteLineage.outputs).toEqual([
      { column: 'id_out', sources: [{ table: 'demo.deal', column: 'id' }] },
      {
        column: 'total_out',
        sources: [
          { table: 'demo.deal', column: 'amount' },
          { table: 'demo.owner', column: 'bonus' },
        ],
      },
    ])
    expect(cteLineage.filters).toContainEqual({
      table: 'demo.deal',
      column: '_deleted',
      clauses: ['where'],
    })

    const recursive = await analyze(`
      with recursive tree as (
        select id, amount from demo.deal
        union all
        select i.id, i.total from demo.invoice i join tree t on t.id = i.id
      )
      select id, amount from tree
    `)
    expect(recursive.partial).toBe(false)
    expect(recursive.outputs).toEqual([
      {
        column: 'id',
        sources: [
          { table: 'demo.deal', column: 'id' },
          { table: 'demo.invoice', column: 'id' },
        ],
      },
      {
        column: 'amount',
        sources: [
          { table: 'demo.deal', column: 'amount' },
          { table: 'demo.invoice', column: 'total' },
        ],
      },
    ])
  })

  test('follows UNION branches by column position and UNION BY NAME by column name', async () => {
    const positional = await analyze(`
      select id, amount as revenue from demo.deal where not _deleted
      union all
      select id, total from demo.invoice where not _deleted
    `)
    expect(positional.partial).toBe(false)
    expect(positional.outputs).toEqual([
      {
        column: 'id',
        sources: [
          { table: 'demo.deal', column: 'id' },
          { table: 'demo.invoice', column: 'id' },
        ],
      },
      {
        column: 'revenue',
        sources: [
          { table: 'demo.deal', column: 'amount' },
          { table: 'demo.invoice', column: 'total' },
        ],
      },
    ])
    expect(positional.filters).toEqual([
      { table: 'demo.deal', column: '_deleted', clauses: ['where'] },
      { table: 'demo.invoice', column: '_deleted', clauses: ['where'] },
    ])

    const byName = await analyze(`
      select id, amount from demo.deal
      union all by name
      select total as amount, id from demo.invoice
    `)
    expect(byName.outputs).toEqual([
      {
        column: 'id',
        sources: [
          { table: 'demo.deal', column: 'id' },
          { table: 'demo.invoice', column: 'id' },
        ],
      },
      {
        column: 'amount',
        sources: [
          { table: 'demo.deal', column: 'amount' },
          { table: 'demo.invoice', column: 'total' },
        ],
      },
    ])
  })

  test('traces compiled widget SQL with {{period}}, {{grain}}, and [[optional]] placeholders', async () => {
    const filters: DashboardFilter[] = [
      { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
      { id: 'grain', label: 'Grain', type: 'grain', default: 'month' },
      { id: 'owner', label: 'Owner', type: 'select', options: ['Alice'] },
    ]
    const widgetSql = `
      select
        {{grain: closed_at}} as bucket,
        sum(amount) as revenue
      from models.deals
      where {{period: closed_at}}
        [[and owner_name = {{owner}}]]
      group by 1
    `
    const compiled = compileSqlForAnalysis(widgetSql, filters)
    const lineage = await analyze(compiled)

    expect(lineage.partial).toBe(false)
    expect(lineage.outputs).toEqual([
      { column: 'bucket', sources: [{ table: 'models.deals', column: 'closed_at' }] },
      { column: 'revenue', sources: [{ table: 'models.deals', column: 'amount' }] },
    ])
    expect(lineage.filters).toEqual([
      { table: 'models.deals', column: 'closed_at', clauses: ['where'] },
      { table: 'models.deals', column: 'owner_name', clauses: ['where'] },
    ])
  })

  test('marks dynamic query()/query_table() and unresolvable star expansion as partial', async () => {
    const dynamic = await analyze("select * from query_table('demo.deal')")
    expect(dynamic.partial).toBe(true)
    expect(dynamic.tables).toContain('demo.deal')
    expect(dynamic.partialReasons.length).toBeGreaterThan(0)

    const unknownStar = await analyze('select * from demo.unknown_table')
    expect(unknownStar.partial).toBe(true)
    expect(unknownStar.tables).toEqual(['demo.unknown_table'])

    const dynamicSql = await analyze("select * from query('select id from demo.deal')")
    expect(dynamicSql.partial).toBe(true)
    expect(dynamicSql.tables).toContain('demo.deal')
  })

  test('handles JOIN USING, correlated scalar subqueries, and catalog-qualified column references', async () => {
    const joined = await analyze('select * from demo.deal join demo.owner using (owner_id)')
    expect(joined.partial).toBe(false)
    expect(joined.outputs.find((output) => output.column === 'owner_id')?.sources).toEqual([
      { table: 'demo.deal', column: 'owner_id' },
      { table: 'demo.owner', column: 'owner_id' },
    ])
    expect(joined.filters).toContainEqual({
      table: 'demo.deal',
      column: 'owner_id',
      clauses: ['join'],
    })
    expect(joined.filters).toContainEqual({
      table: 'demo.owner',
      column: 'owner_id',
      clauses: ['join'],
    })

    const correlated = await analyze(`
      select
        d.id,
        (select max(i.total) from demo.invoice i where i.id = d.id) as max_invoice
      from wh.demo.deal d
    `)
    expect(correlated.partial).toBe(false)
    expect(correlated.outputs).toEqual([
      { column: 'id', sources: [{ table: 'demo.deal', column: 'id' }] },
      { column: 'max_invoice', sources: [{ table: 'demo.invoice', column: 'total' }] },
    ])
    expect(correlated.filters).toContainEqual({
      table: 'demo.deal',
      column: 'id',
      clauses: ['where'],
    })
    expect(correlated.filters).toContainEqual({
      table: 'demo.invoice',
      column: 'id',
      clauses: ['where'],
    })
  })

  test('resolves zero-source aliases and CTE literal columns without partial warnings while still flagging missing columns', async () => {
    const countOrderBy = await analyze(`
      select
        stage,
        count(*) as orders,
        sum(amount) as revenue
      from demo.deal
      group by stage
      order by orders desc
    `)
    expect(countOrderBy.partial).toBe(false)
    expect(countOrderBy.partialReasons).toEqual([])
    expect(countOrderBy.outputs).toEqual([
      { column: 'stage', sources: [{ table: 'demo.deal', column: 'stage' }] },
      { column: 'orders', sources: [] },
      { column: 'revenue', sources: [{ table: 'demo.deal', column: 'amount' }] },
    ])

    const cteWaterfall = await analyze(`
      with steps as (
        select 1 as n, 'List value' as step, sum(amount) as total from demo.deal
        union all
        select 2 as n, 'Revenue' as step, sum(total) as total from demo.invoice
      )
      select step, total
      from steps
      order by n
    `)
    expect(cteWaterfall.partial).toBe(false)
    expect(cteWaterfall.partialReasons).toEqual([])
    expect(cteWaterfall.outputs).toEqual([
      { column: 'step', sources: [] },
      {
        column: 'total',
        sources: [
          { table: 'demo.deal', column: 'amount' },
          { table: 'demo.invoice', column: 'total' },
        ],
      },
    ])

    const missing = await analyze(`
      with steps as (
        select 1 as n, amount from demo.deal
      )
      select s.missing from steps s
    `)
    expect(missing.partial).toBe(true)
    expect(missing.partialReasons).toEqual(['Unresolved column s.missing'])
  })

  test('resolves lateral SELECT aliases, VALUES relations, table functions, lambdas, and UNION ORDER BY', async () => {
    const lateralAlias = await analyze(`
      select
        amount * 2 as doubled,
        doubled + 1 as plus_one
      from demo.deal
    `)
    expect(lateralAlias.partial).toBe(false)
    expect(lateralAlias.outputs).toEqual([
      { column: 'doubled', sources: [{ table: 'demo.deal', column: 'amount' }] },
      { column: 'plus_one', sources: [{ table: 'demo.deal', column: 'amount' }] },
    ])

    const valuesCross = await analyze(`
      select t.n, t.step, t.val
      from demo.deal d
      cross join (values (1, 'List value', d.amount), (2, 'Closed', d.amount)) as t(n, step, val)
      order by t.n
    `)
    expect(valuesCross.partial).toBe(false)
    expect(valuesCross.outputs).toEqual([
      { column: 'n', sources: [] },
      { column: 'step', sources: [] },
      { column: 'val', sources: [{ table: 'demo.deal', column: 'amount' }] },
    ])

    const tableFunctions = await analyze(`
      select g.n, u.x
      from generate_series(1, 3) as g(n)
      cross join demo.deal d
      cross join unnest([d.id, d.owner_id]) as u(x)
    `)
    expect(tableFunctions.partial).toBe(false)
    expect(tableFunctions.outputs).toEqual([
      { column: 'n', sources: [] },
      {
        column: 'x',
        sources: [
          { table: 'demo.deal', column: 'id' },
          { table: 'demo.deal', column: 'owner_id' },
        ],
      },
    ])

    const lambda = await analyze(`
      select
        list_transform([amount], lambda x, i: x + i) as bumped,
        list_transform([stage], lambda s: s.code) as codes,
        stage -> 'code' as json_code,
        list_transform([0], lambda d: d.amount) as aliased_col
      from demo.deal d
    `)
    expect(lambda.partial).toBe(false)
    expect(lambda.outputs).toEqual([
      { column: 'bumped', sources: [{ table: 'demo.deal', column: 'amount' }] },
      { column: 'codes', sources: [{ table: 'demo.deal', column: 'stage' }] },
      { column: 'json_code', sources: [{ table: 'demo.deal', column: 'stage' }] },
      { column: 'aliased_col', sources: [{ table: 'demo.deal', column: 'amount' }] },
    ])

    const rangeAliased = await analyze('select * from range(2) as r')
    expect(rangeAliased.partial).toBe(false)
    expect(rangeAliased.outputs).toEqual([{ column: 'r', sources: [] }])

    const ordinality = await analyze(
      'select u.x, u.ordinality from demo.deal d, unnest([d.id]) with ordinality as u(x)',
    )
    expect(ordinality.partial).toBe(false)
    expect(ordinality.outputs).toEqual([
      { column: 'x', sources: [{ table: 'demo.deal', column: 'id' }] },
      { column: 'ordinality', sources: [] },
    ])

    const structNamedUnnest = await analyze(`
      with t as (select {'field': amount} as unnest from demo.deal)
      select unnest.field from t cross join unnest([3]) u(field)
    `)
    expect(structNamedUnnest.partial).toBe(false)
    expect(structNamedUnnest.outputs).toEqual([
      { column: 'field', sources: [{ table: 'demo.deal', column: 'amount' }] },
    ])

    const innerStructOverOuterAlias = await analyze(
      'select (select d.amount from demo.owner o) as a from demo.deal d',
      new Map<string, readonly string[]>([
        ['demo.deal', ['id', 'amount']],
        ['demo.owner', ['id', 'd']],
      ]),
    )
    expect(innerStructOverOuterAlias.partial).toBe(false)
    expect(innerStructOverOuterAlias.outputs).toEqual([
      { column: 'a', sources: [{ table: 'demo.owner', column: 'd' }] },
    ])

    const unknownTableFnStar = await analyze('select * from demo.deal cross join repeat(5, 2)')
    expect(unknownTableFnStar.partial).toBe(true)

    const unionOrder = await analyze(`
      select 1 as n, amount from demo.deal
      union all
      select 2 as n, total as amount from demo.invoice
      order by n, amount
    `)
    expect(unionOrder.partial).toBe(false)
    expect(unionOrder.filters).toEqual([
      { table: 'demo.deal', column: 'amount', clauses: ['order_by'] },
      { table: 'demo.invoice', column: 'total', clauses: ['order_by'] },
    ])
  })
})
