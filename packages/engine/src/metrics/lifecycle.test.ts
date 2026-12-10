import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cleanup, historyOf, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'

afterEach(cleanup)

async function clearSeededMetrics(engine: Awaited<ReturnType<typeof openTestEngine>>) {
  const root = workspaceOf(engine).root
  await rm(join(root, 'metrics'), { recursive: true, force: true })
  await mkdir(join(root, 'metrics'), { recursive: true })
  await rm(join(root, 'dashboards', 'sales.json'), { force: true })
}

async function engineWithOrders() {
  const engine = await openTestEngine({ blank: true })
  await clearSeededMetrics(engine)
  await engine.saveModel(
    owner,
    'orders',
    `select * from (values
      (1, date '2026-01-10', date '2026-01-12', 'EMEA', 'enterprise', true, 100.0),
      (2, date '2026-01-15', date '2026-01-20', 'US', 'smb', false, 50.0)
    ) t(id, created_at, closed_at, country_region, segment, is_won, amount)`,
    {
      description: 'Orders fact table',
      timeColumn: 'closed_at',
      dimensions: {
        region: { label: 'Region', column: 'country_region' },
        segment: { label: 'Segment' },
      },
    },
  )
  return engine
}

describe('saving, validating, and deleting single-model metrics', () => {
  test('saves valid single-model metrics, commits in git history, and supports update, delete, and undo', async () => {
    const engine = await engineWithOrders()

    const saved = await engine.saveMetric(owner, {
      id: 'won_revenue',
      label: 'Won Revenue',
      model: 'orders',
      sql: 'sum(amount)',
      rows: 'is_won',
      description: 'Closed-won revenue',
      synonyms: ['bookings'],
      category: 'Revenue',
      dimensions: ['region'],
      defaultGrain: 'month',
      defaultPeriod: 'last_90_days',
      target: 500,
      format: 'currency',
    })

    expect(saved.commit).not.toBeNull()
    expect(saved.result.metric.id).toBe('won_revenue')
    expect(saved.result.metric.target).toBe(500)

    const ratio = await engine.saveMetric(owner, {
      id: 'win_rate',
      label: 'Win Rate',
      model: 'orders',
      sql: 'count(*) filter (where is_won)::double / nullif(count(*), 0)',
      timeColumn: 'created_at',
      format: 'percent',
    })
    expect(ratio.result.metric.id).toBe('win_rate')

    const list = await engine.metricList(owner)
    expect(list.unreadable).toEqual([])
    expect(list.metrics.map((m) => m.id)).toEqual(['win_rate', 'won_revenue'])

    const deleted = await engine.deleteMetric(owner, 'win_rate')
    expect(deleted.commit).not.toBeNull()
    expect((await engine.metricList(owner)).metrics.map((m) => m.id)).toEqual(['won_revenue'])

    await engine.undo(owner, { id: deleted.commit! })
    expect((await engine.metricList(owner)).metrics.map((m) => m.id)).toEqual(['win_rate', 'won_revenue'])
  })

  test('refuses invalid SQL, non-aggregates, subqueries, forbidden functions, unknown columns, and bad metadata without saving', async () => {
    const engine = await engineWithOrders()
    const headBefore = await historyOf(engine).head()

    const invalidCases: { name: string; def: Parameters<typeof engine.saveMetric>[1]; match: RegExp }[] = [
      {
        name: 'unknown model',
        def: { id: 'bad_model', label: 'Bad', model: 'ghost', sql: 'count(*)' },
        match: /Unknown model "ghost".*orders/i,
      },
      {
        name: 'bare column non-aggregate',
        def: { id: 'bare_col', label: 'Bare', model: 'orders', sql: 'amount' },
        match: /aggregate/i,
      },
      {
        name: 'constant non-aggregate',
        def: { id: 'const_val', label: 'Const', model: 'orders', sql: '42' },
        match: /aggregate/i,
      },
      {
        name: 'mixed aggregate and ungrouped column',
        def: { id: 'mixed_col', label: 'Mixed', model: 'orders', sql: 'sum(amount) + amount' },
        match: /group by|aggregate/i,
      },
      {
        name: 'window function',
        def: { id: 'win_fn', label: 'Win', model: 'orders', sql: 'sum(amount) over ()' },
        match: /window/i,
      },
      {
        name: 'unknown column in sql',
        def: { id: 'bad_col', label: 'Bad Col', model: 'orders', sql: 'sum(nonexistent)' },
        match: /nonexistent/i,
      },
      {
        name: 'unknown column in rows',
        def: {
          id: 'bad_rows_col',
          label: 'Bad Rows',
          model: 'orders',
          sql: 'count(*)',
          rows: 'ghost_flag = true',
        },
        match: /ghost_flag/i,
      },
      {
        name: 'aggregate in rows',
        def: { id: 'agg_rows', label: 'Agg Rows', model: 'orders', sql: 'count(*)', rows: 'sum(amount) > 0' },
        match: /aggregate/i,
      },
      {
        name: 'subquery in sql',
        def: {
          id: 'subq_sql',
          label: 'Subq',
          model: 'orders',
          sql: '(select count(*) from models.orders)',
        },
        match: /subquer/i,
      },
      {
        name: 'subquery in rows',
        def: {
          id: 'subq_rows',
          label: 'Subq Rows',
          model: 'orders',
          sql: 'count(*)',
          rows: 'id in (select id from models.orders)',
        },
        match: /subquer/i,
      },
      {
        name: 'multi-statement injection',
        def: {
          id: 'multi_stmt',
          label: 'Multi',
          model: 'orders',
          sql: 'count(*)) from models.orders; select 1 --',
        },
        match: /single|parse|statement|invalid/i,
      },
      {
        name: 'forbidden system function',
        def: { id: 'sys_fn', label: 'Sys', model: 'orders', sql: "count(getenv('HOME'))" },
        match: /getenv|forbidden|refuse/i,
      },
      {
        name: 'forbidden file function',
        def: { id: 'file_fn', label: 'File', model: 'orders', sql: "count(read_csv('/etc/passwd'))" },
        match: /read_csv|forbidden|refuse/i,
      },
      {
        name: 'forbidden dynamic sql function',
        def: { id: 'dyn_fn', label: 'Dyn', model: 'orders', sql: "count(query('select 1'))" },
        match: /query|forbidden|refuse/i,
      },
      {
        name: 'undeclared dimension in metric subset',
        def: {
          id: 'bad_dim',
          label: 'Bad Dim',
          model: 'orders',
          sql: 'count(*)',
          dimensions: ['unknown_dim'],
        },
        match: /unknown_dim.*region.*segment/i,
      },
      {
        name: 'non-temporal timeColumn override',
        def: { id: 'bad_time', label: 'Bad Time', model: 'orders', sql: 'count(*)', timeColumn: 'amount' },
        match: /DATE or TIMESTAMP/i,
      },
    ]

    for (const { name, def, match } of invalidCases) {
      await expect(engine.saveMetric(owner, def), name).rejects.toThrow(match)
    }

    expect(await historyOf(engine).head()).toBe(headBefore)
    expect((await engine.metricList(owner)).metrics).toEqual([])
  })

  test('refuses timeMode latest when neither metric nor model declares a timeColumn', async () => {
    const engine = await openTestEngine({ blank: true })
    await engine.saveModel(owner, 'balances', 'select 1 as id, 500 as balance')

    await expect(
      engine.saveMetric(owner, {
        id: 'ending_balance',
        label: 'Ending Balance',
        model: 'balances',
        sql: 'sum(balance)',
        timeMode: 'latest',
      }),
    ).rejects.toThrow(/timeColumn/i)
  })

  test('isolates a metric broken by a model rebuild as an unreadable metric without affecting sibling metrics', async () => {
    const engine = await engineWithOrders()

    await engine.saveMetric(owner, {
      id: 'won_revenue',
      label: 'Won Revenue',
      model: 'orders',
      sql: 'sum(amount)',
    })
    await engine.saveMetric(owner, {
      id: 'order_count',
      label: 'Order Count',
      model: 'orders',
      sql: 'count(*)',
    })

    await engine.saveModel(
      owner,
      'orders',
      "select 1 as id, date '2026-01-12' as closed_at, 'EMEA' as country_region, 'enterprise' as segment",
    )

    const list = await engine.metricList(owner)
    expect(list.metrics.map((m) => m.id)).toEqual(['order_count'])
    expect(list.unreadable).toHaveLength(1)
    expect(list.unreadable[0]!.id).toBe('won_revenue')
    expect(list.unreadable[0]!.problem).toMatch(/amount/i)
    await expect(engine.metric(owner, 'won_revenue')).rejects.toThrow(/amount/i)

    await writeFile(join(workspaceOf(engine).root, 'metrics', 'broken_json.json'), '{oops')
    const afterHandEdit = await engine.metricList(owner)
    expect(afterHandEdit.metrics.map((m) => m.id)).toEqual(['order_count'])
    expect(afterHandEdit.unreadable.map((u) => u.id).sort()).toEqual(['broken_json', 'won_revenue'])
  })
})

describe('saving, validating, and isolating derived metrics', () => {
  async function engineWithTwoModels() {
    const engine = await openTestEngine({ blank: true })
    await clearSeededMetrics(engine)
    await engine.saveModel(
      owner,
      'ad_spend_daily',
      `select * from (values
        (date '2026-01-10', 'EMEA', 'google', 500.0),
        (date '2026-01-15', 'US',   'meta',   800.0)
      ) t(spend_date, geo_region, channel, spend)`,
      {
        timeColumn: 'spend_date',
        dimensions: {
          region: { label: 'Region', column: 'geo_region' },
          channel: { label: 'Channel' },
        },
      },
    )
    await engine.saveModel(
      owner,
      'customers',
      `select * from (values
        (1, date '2026-01-10', 'EMEA', 'pro', 1200.0),
        (2, date '2026-01-15', 'US',   'smb',  900.0)
      ) t(id, signup_date, country_region, plan, ltv_usd)`,
      {
        timeColumn: 'signup_date',
        dimensions: {
          region: { label: 'Region', column: 'country_region' },
          plan: { label: 'Plan' },
        },
      },
    )
    await engine.saveMetric(owner, {
      id: 'ad_spend',
      label: 'Ad Spend',
      model: 'ad_spend_daily',
      sql: 'sum(spend)',
      format: 'currency',
    })
    await engine.saveMetric(owner, {
      id: 'new_customers',
      label: 'New Customers',
      model: 'customers',
      sql: 'count(*)',
    })
    await engine.saveMetric(owner, {
      id: 'avg_ltv',
      label: 'Average LTV',
      model: 'customers',
      sql: 'avg(ltv_usd)',
      format: 'currency',
    })
    return engine
  }

  test('saves valid derived metrics up to nesting depth 4 and refuses depth 5', async () => {
    const engine = await engineWithTwoModels()

    const d1 = await engine.saveMetric(owner, {
      id: 'cac',
      label: 'CAC',
      metrics: { ad_spend: 'ad_spend', new_customers: 'new_customers' },
      sql: 'ad_spend / nullif(new_customers, 0)',
      category: 'Growth',
      defaultGrain: 'month',
      defaultPeriod: '2026-01-01..2026-03-31',
      target: 150,
      format: 'currency',
      lowerIsBetter: true,
    })
    expect(d1.result.metric.id).toBe('cac')

    await engine.saveMetric(owner, {
      id: 'ltv_cac',
      label: 'LTV / CAC',
      metrics: { ltv: 'avg_ltv', cac: 'cac' },
      sql: 'ltv / nullif(cac, 0)',
    })
    await engine.saveMetric(owner, {
      id: 'depth_3',
      label: 'Depth 3',
      metrics: { ratio: 'ltv_cac', spend: 'ad_spend' },
      sql: 'ratio + spend * 0',
    })
    await engine.saveMetric(owner, {
      id: 'depth_4',
      label: 'Depth 4',
      metrics: { d3: 'depth_3', cust: 'new_customers' },
      sql: 'd3 + cust * 0',
    })

    await expect(
      engine.saveMetric(owner, {
        id: 'depth_5',
        label: 'Depth 5',
        metrics: { d4: 'depth_4', spend: 'ad_spend' },
        sql: 'd4 + spend * 0',
      }),
    ).rejects.toThrow(/depth.*4/i)

    const listed = await engine.metricList(owner)
    expect(listed.unreadable).toEqual([])
    expect(listed.metrics.map((m) => m.id)).toContain('depth_4')
    expect(listed.metrics.map((m) => m.id)).not.toContain('depth_5')
  })

  test('refuses self-references, direct and indirect cycles, missing legs, and unsafe derived expressions', async () => {
    const engine = await engineWithTwoModels()
    await engine.saveMetric(owner, {
      id: 'cac',
      label: 'CAC',
      metrics: { ad_spend: 'ad_spend', new_customers: 'new_customers' },
      sql: 'ad_spend / nullif(new_customers, 0)',
    })
    await engine.saveMetric(owner, {
      id: 'ltv_cac',
      label: 'LTV / CAC',
      metrics: { ltv: 'avg_ltv', cac: 'cac' },
      sql: 'ltv / nullif(cac, 0)',
    })

    await expect(
      engine.saveMetric(owner, {
        id: 'self_ref',
        label: 'Self',
        metrics: { a: 'self_ref', b: 'ad_spend' },
        sql: 'a + b',
      }),
    ).rejects.toThrow(/cycle|circular|self/i)

    await expect(
      engine.saveMetric(owner, {
        id: 'ad_spend',
        label: 'Cyclic Ad Spend',
        metrics: { cac: 'cac', cust: 'new_customers' },
        sql: 'cac * cust',
      }),
    ).rejects.toThrow(/cycle|circular/i)

    await expect(
      engine.saveMetric(owner, {
        id: 'ad_spend',
        label: 'Indirect Cycle',
        metrics: { ratio: 'ltv_cac', cust: 'new_customers' },
        sql: 'ratio * cust',
      }),
    ).rejects.toThrow(/cycle|circular/i)

    await expect(
      engine.saveMetric(owner, {
        id: 'missing_leg',
        label: 'Missing Leg',
        metrics: { a: 'ad_spend', b: 'does_not_exist' },
        sql: 'a + b',
      }),
    ).rejects.toThrow(/does_not_exist.*ad_spend/i)

    const badExpressions = [
      { name: 'aggregate sum', sql: 'sum(ad_spend) / nullif(new_customers, 0)', match: /aggregate/i },
      { name: 'aggregate avg', sql: 'avg(ad_spend)', match: /aggregate/i },
      { name: 'unknown alias', sql: 'ad_spend / nullif(other_col, 0)', match: /other_col/i },
      { name: 'qualified column', sql: 't.ad_spend + new_customers', match: /qualif|alias|column/i },
      { name: 'constant only', sql: '42', match: /reference|input|alias/i },
      { name: 'subquery', sql: 'ad_spend + (select 1)', match: /subquer/i },
      { name: 'window function', sql: 'ad_spend + sum(new_customers) over ()', match: /window/i },
      { name: 'forbidden function', sql: "ad_spend + length(getenv('PATH'))", match: /getenv|forbidden/i },
      { name: 'star expression', sql: 'count(*)', match: /\*|star|aggregate/i },
      {
        name: 'multi statement',
        sql: 'ad_spend + new_customers); select 1 --',
        match: /single|parse|statement/i,
      },
    ]

    for (const { name, sql, match } of badExpressions) {
      await expect(
        engine.saveMetric(owner, {
          id: 'bad_derived',
          label: 'Bad Derived',
          metrics: { ad_spend: 'ad_spend', new_customers: 'new_customers' },
          sql,
        }),
        name,
      ).rejects.toThrow(match)
    }
  })

  test('isolates derived metrics as unreadable when an input metric breaks or disappears on disk', async () => {
    const engine = await engineWithTwoModels()
    await engine.saveMetric(owner, {
      id: 'cac',
      label: 'CAC',
      metrics: { ad_spend: 'ad_spend', new_customers: 'new_customers' },
      sql: 'ad_spend / nullif(new_customers, 0)',
    })
    await engine.saveMetric(owner, {
      id: 'ltv_cac',
      label: 'LTV / CAC',
      metrics: { ltv: 'avg_ltv', cac: 'cac' },
      sql: 'ltv / nullif(cac, 0)',
    })

    await writeFile(join(workspaceOf(engine).root, 'metrics', 'ad_spend.json'), '{broken')

    const listed = await engine.metricList(owner)
    expect(listed.metrics.map((m) => m.id)).toEqual(['avg_ltv', 'new_customers'])
    expect(listed.unreadable.map((u) => u.id)).toEqual(['ad_spend', 'cac', 'ltv_cac'])
    expect(listed.unreadable.find((u) => u.id === 'cac')?.problem).toMatch(/ad_spend/i)
    expect(listed.unreadable.find((u) => u.id === 'ltv_cac')?.problem).toMatch(/cac/i)
  })

  test('metricCatalog returns resolved dimensions, leaf models, and readers for valid and unreadable metrics in one pass', async () => {
    const engine = await engineWithTwoModels()
    await engine.saveMetric(owner, {
      id: 'cac',
      label: 'CAC',
      category: 'Efficiency',
      metrics: { ad_spend: 'ad_spend', new_customers: 'new_customers' },
      sql: 'ad_spend / nullif(new_customers, 0)',
    })
    await engine.saveDashboard(owner, {
      id: 'growth',
      title: 'Growth',
      blocks: [{ id: 'cac_kpi', title: 'CAC', type: 'kpi', metric: 'cac' }],
    })
    await writeFile(join(workspaceOf(engine).root, 'metrics', 'broken_one.json'), '{not-json')

    const catalog = await engine.metricCatalog(owner)
    expect(catalog.metrics.map((m) => m.id)).toEqual(['ad_spend', 'avg_ltv', 'cac', 'new_customers'])
    expect(catalog.unreadable.map((u) => u.id)).toEqual(['broken_one'])
    expect(catalog.readers).toEqual({
      ad_spend: [{ kind: 'metric', id: 'cac' }],
      avg_ltv: [],
      broken_one: [],
      cac: [{ kind: 'dashboard', id: 'growth' }],
      new_customers: [{ kind: 'metric', id: 'cac' }],
    })
    expect(catalog.dimensions.ad_spend).toEqual(['channel', 'region'])
    expect(catalog.dimensions.new_customers).toEqual(['plan', 'region'])
    expect(catalog.dimensions.cac).toEqual(['region'])
    expect(catalog.leafModels.ad_spend).toEqual(['ad_spend_daily'])
    expect(catalog.leafModels.cac).toEqual(['ad_spend_daily', 'customers'])
    expect(catalog.time).toEqual({
      ad_spend: { kind: 'column', column: 'spend_date' },
      avg_ltv: { kind: 'column', column: 'signup_date' },
      cac: { kind: 'derived' },
      new_customers: { kind: 'column', column: 'signup_date' },
    })
  })

  test('metricCatalog marks metrics without a timeColumn and derived metrics with a timeless leg as timeless', async () => {
    const engine = await engineWithTwoModels()
    await engine.saveModel(owner, 'timeless_plan', "select 'pro' as plan, 50 as seats", {
      dimensions: { plan: {} },
    })
    await engine.saveMetric(owner, {
      id: 'total_seats',
      label: 'Total seats',
      model: 'timeless_plan',
      sql: 'sum(seats)',
    })
    await engine.saveMetric(owner, {
      id: 'customers_per_seat',
      label: 'Customers per seat',
      metrics: { customers: 'new_customers', seats: 'total_seats' },
      sql: 'customers / nullif(seats, 0)',
    })

    const catalog = await engine.metricCatalog(owner)
    expect(catalog.time.total_seats).toEqual({ kind: 'timeless' })
    expect(catalog.time.customers_per_seat).toEqual({ kind: 'timeless' })
  })

  test('serializes concurrent metric saves so mutual cycles (A->B and B->A) cannot be committed', async () => {
    const engine = await engineWithTwoModels()
    await engine.saveMetric(owner, {
      id: 'metric_a',
      label: 'Metric A',
      metrics: { s: 'ad_spend', c: 'new_customers' },
      sql: 's + c',
    })
    await engine.saveMetric(owner, {
      id: 'metric_b',
      label: 'Metric B',
      metrics: { s: 'ad_spend', c: 'new_customers' },
      sql: 's - c',
    })

    const outcomes = await Promise.allSettled([
      engine.saveMetric(owner, {
        id: 'metric_a',
        label: 'Metric A',
        metrics: { b: 'metric_b', s: 'ad_spend' },
        sql: 'b + s',
      }),
      engine.saveMetric(owner, {
        id: 'metric_b',
        label: 'Metric B',
        metrics: { a: 'metric_a', c: 'new_customers' },
        sql: 'a + c',
      }),
    ])

    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled')
    const rejected = outcomes.filter((o) => o.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toMatch(/cycle|circular/i)

    const listed = await engine.metricList(owner)
    expect(listed.unreadable).toEqual([])
    expect(listed.metrics.map((m) => m.id)).toContain('metric_a')
    expect(listed.metrics.map((m) => m.id)).toContain('metric_b')
  })
})
