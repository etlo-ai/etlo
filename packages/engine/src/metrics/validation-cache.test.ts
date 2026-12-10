import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { WidgetCache } from '../dashboards/widgets.ts'
import { cleanup, duckdbOf, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'

afterEach(cleanup)

async function engineWithTwoModels() {
  const engine = await openTestEngine()
  const root = workspaceOf(engine).root
  await rm(join(root, 'metrics'), { recursive: true, force: true })
  await mkdir(join(root, 'metrics'), { recursive: true })
  await rm(join(root, 'dashboards', 'sales.json'), { force: true })
  await engine.saveModel(
    owner,
    'ad_spend_daily',
    [
      "select date '2026-01-01' as day, 'NA' as region, 'paid' as channel, 100.0 as spend",
      "union all select date '2026-01-02', 'EMEA', 'organic', 50.0",
    ].join('\n'),
    {
      timeColumn: 'day',
      dimensions: {
        region: { column: 'region', label: 'Region' },
        channel: { column: 'channel', label: 'Channel' },
      },
    },
  )
  await engine.saveModel(
    owner,
    'customers',
    [
      "select date '2026-01-01' as signup_date, 'NA' as region, 'pro' as plan, 1 as customer_id, 500.0 as ltv",
      "union all select date '2026-01-02', 'EMEA', 'starter', 2, 200.0",
    ].join('\n'),
    {
      timeColumn: 'signup_date',
      dimensions: {
        region: { column: 'region', label: 'Region' },
        plan: { column: 'plan', label: 'Plan' },
      },
    },
  )
  await engine.saveMetric(owner, {
    id: 'ad_spend',
    label: 'Ad Spend',
    model: 'ad_spend_daily',
    sql: 'sum(spend)',
  })
  await engine.saveMetric(owner, {
    id: 'ad_spend_2',
    label: 'Ad Spend 2',
    model: 'ad_spend_daily',
    sql: 'sum(spend) * 2',
  })
  await engine.saveMetric(owner, {
    id: 'new_customers',
    label: 'New Customers',
    model: 'customers',
    sql: 'count(distinct customer_id)',
  })
  await engine.saveMetric(owner, {
    id: 'avg_ltv',
    label: 'Avg LTV',
    model: 'customers',
    sql: 'avg(ltv)',
  })
  return engine
}

describe('metric validation and query performance caches', () => {
  test('incremental validation cache re-validates only the edited metric and its downstream dependents', async () => {
    const engine = await engineWithTwoModels()
    await engine.saveMetric(owner, {
      id: 'cac',
      label: 'CAC',
      metrics: { ad_spend: 'ad_spend', new_customers: 'new_customers' },
      sql: 'ad_spend / nullif(new_customers, 0)',
    })
    await engine.metricCatalog(owner)

    const db = (engine as unknown as { db: { parseSqlAst: (sql: string) => Promise<unknown> } }).db
    const parsedSqls: string[] = []
    const origParse = db.parseSqlAst.bind(db)
    db.parseSqlAst = async (sql: string) => {
      parsedSqls.push(sql)
      return origParse(sql)
    }

    try {
      await engine.saveMetric(owner, {
        id: 'ad_spend',
        label: 'Ad Spend Updated',
        model: 'ad_spend_daily',
        sql: 'sum(spend)',
      })
      parsedSqls.length = 0
      const catalog = await engine.metricCatalog(owner)
      expect(catalog.metrics.map((m) => m.id)).toEqual([
        'ad_spend',
        'ad_spend_2',
        'avg_ltv',
        'cac',
        'new_customers',
      ])
      expect(parsedSqls.some((sql) => sql.includes('ad_spend_daily'))).toBe(true)
      expect(parsedSqls.some((sql) => sql.includes('ad_spend / nullif(new_customers, 0)'))).toBe(true)
      expect(parsedSqls.some((sql) => sql.includes('avg(ltv)'))).toBe(false)
      expect(parsedSqls.some((sql) => sql.includes('count(distinct customer_id)'))).toBe(false)
    } finally {
      db.parseSqlAst = origParse
    }
  })

  test('exploreMetric caches standalone filter options, deduplicates leaf models, and invalidates on model rebuild', async () => {
    const engine = await engineWithTwoModels()
    await engine.saveMetric(owner, {
      id: 'cac_combo',
      label: 'CAC Combo',
      metrics: { s1: 'ad_spend', s2: 'ad_spend_2', c: 'new_customers' },
      sql: '(s1 + s2) / nullif(c, 0)',
    })

    const db = (engine as unknown as { db: { select: (...args: unknown[]) => Promise<unknown> } }).db
    const coldSelects: string[] = []
    const origSelect = db.select.bind(db)
    db.select = async (...args: unknown[]) => {
      coldSelects.push(String(args[0] ?? ''))
      return origSelect(...args)
    }

    try {
      const first = await engine.exploreMetric(owner, 'cac_combo', {})
      expect(first.dashboard.filters?.find((f) => f.id === 'region')?.options).toEqual(['EMEA', 'NA'])
      const regionSql = coldSelects.find((sql) => sql.includes('SELECT DISTINCT "region"'))
      expect(regionSql).toBeDefined()
      expect(regionSql?.match(/ad_spend_daily/g)?.length).toBe(1)

      coldSelects.length = 0
      const warm = await engine.exploreMetric(owner, 'cac_combo', {})
      expect(warm.dashboard.filters?.find((f) => f.id === 'region')?.options).toEqual(['EMEA', 'NA'])
      expect(coldSelects.filter((sql) => sql.includes('SELECT DISTINCT'))).toHaveLength(0)
    } finally {
      db.select = origSelect
    }

    await engine.saveModel(
      owner,
      'ad_spend_daily',
      [
        "select date '2026-01-01' as day, 'NA' as region, 'paid' as channel, 100.0 as spend",
        "union all select date '2026-01-02', 'APAC', 'organic', 50.0",
      ].join('\n'),
    )
    const afterRebuild = await engine.exploreMetric(owner, 'cac_combo', {})
    expect(afterRebuild.dashboard.filters?.find((f) => f.id === 'region')?.options).toEqual([
      'APAC',
      'EMEA',
      'NA',
    ])
  })

  test('queryMetric runs comparison concurrently and invalidates cached results & lineage on model rebuild', async () => {
    const engine = await engineWithTwoModels()
    const first = await engine.queryMetric(owner, {
      metric: 'ad_spend',
      period: '2026-01-01..2026-01-31',
      compare: 'previous',
    })
    expect(first.cached).toBe(false)
    expect(first.rows[0]?.value).toBe(150)

    const warm = await engine.queryMetric(owner, {
      metric: 'ad_spend',
      period: '2026-01-01..2026-01-31',
      compare: 'previous',
    })
    expect(warm.cached).toBe(true)
    expect(warm.rows[0]?.value).toBe(150)

    await engine.saveModel(
      owner,
      'ad_spend_daily',
      "select date '2026-01-01' as day, 'NA' as region, 'paid' as channel, 275.0 as spend",
    )
    const refreshed = await engine.queryMetric(owner, {
      metric: 'ad_spend',
      period: '2026-01-01..2026-01-31',
      compare: 'previous',
    })
    expect(refreshed.cached).toBe(false)
    expect(refreshed.rows[0]?.value).toBe(275)
  })

  test('pure model-metadata saveModel skips rebuildAfterCommit and validates against built table (#43)', async () => {
    const engine = await engineWithTwoModels()
    await engine.saveDashboard(owner, {
      id: 'exec',
      title: 'Exec',
      blocks: [
        { id: 'w_spend', title: 'Spend', type: 'kpi', metric: 'ad_spend' },
        { id: 'w_customers', title: 'Customers', type: 'kpi', metric: 'new_customers' },
      ],
    })
    const currentSql = [
      "select date '2026-01-01' as day, 'NA' as region, 'paid' as channel, 100.0 as spend",
      "union all select date '2026-01-02', 'EMEA', 'organic', 50.0",
    ].join('\n')

    const db = duckdbOf(engine)
    const origSelect = db.select.bind(db)
    const queries: string[] = []
    db.select = (async (sql: string, limit: number, params?: Record<string, unknown>) => {
      queries.push(sql)
      return origSelect(sql, limit, params as never)
    }) as typeof db.select
    const runSpy = spyOn(WidgetCache.prototype, 'runWidget')
    try {
      const saved = await engine.saveModel(owner, 'ad_spend_daily', currentSql, {
        description: 'Updated metadata description',
        timeColumn: 'day',
        dimensions: { region: {}, channel: {} },
      })
      expect(saved.work.widgets).toEqual([])
      expect(runSpy).toHaveBeenCalledTimes(0)
      expect(queries.some((sql) => sql.includes('union all'))).toBe(false)
    } finally {
      runSpy.mockRestore()
      db.select = origSelect
    }

    await expect(
      engine.saveModel(owner, 'ad_spend_daily', currentSql, {
        dimensions: { nonexistent_col: {} },
      }),
    ).rejects.toThrow(/nonexistent_col/)
  })

  test('TurnValues single-metric edit only re-evaluates downstream widgets (#43)', async () => {
    const engine = await engineWithTwoModels()
    await engine.saveDashboard(owner, {
      id: 'd_spend',
      title: 'Spend Dash',
      blocks: [{ id: 'w_spend', title: 'Spend', type: 'kpi', metric: 'ad_spend' }],
    })
    await engine.saveDashboard(owner, {
      id: 'd_customers',
      title: 'Customers Dash',
      blocks: [{ id: 'w_customers', title: 'Customers', type: 'kpi', metric: 'new_customers' }],
    })

    const turnId = 'turn-metric'
    await engine.beginAgentTurn(owner, turnId)
    try {
      await engine.saveMetric(
        owner,
        {
          id: 'ad_spend',
          label: 'Ad Spend',
          model: 'ad_spend_daily',
          sql: 'sum(spend) * 2',
        },
        { changes: engine.turnChanges },
      )

      const runSpy = spyOn(WidgetCache.prototype, 'runWidget')
      try {
        const changes = await engine.turnValueChanges(owner)
        expect(changes.changed.map((c) => `${c.dashboard.id}/${c.widget.id}`)).toEqual(['d_spend/w_spend'])
        expect(changes.unchanged).toBe(1)
        const evaluatedIds = runSpy.mock.calls.map((call) => call[0].widget.id)
        expect(evaluatedIds).toEqual(['w_spend'])
      } finally {
        runSpy.mockRestore()
      }
    } finally {
      await engine.endAgentTurn(owner, turnId, 'Update ad_spend formula')
    }

    const modelTurn = 'turn-model'
    await engine.beginAgentTurn(owner, modelTurn)
    try {
      await engine.saveModel(
        owner,
        'ad_spend_daily',
        "select date '2026-01-01' as day, 'NA' as region, 'paid' as channel, 500.0 as spend",
        { changes: engine.turnChanges },
      )
      const changes = await engine.turnValueChanges(owner)
      expect(changes.changed.map((c) => `${c.dashboard.id}/${c.widget.id}`)).toEqual(['d_spend/w_spend'])
      expect(changes.unchanged).toBe(1)
    } finally {
      await engine.endAgentTurn(owner, modelTurn, 'Update ad_spend_daily SQL')
    }

    const tzTurn = 'turn-tz'
    await engine.beginAgentTurn(owner, tzTurn)
    try {
      await engine.setProjectTimezone(owner, 'America/New_York', { changes: engine.turnChanges })
      await engine.saveDashboard(
        owner,
        {
          id: 'd_customers',
          title: 'Customers Dash Renamed',
          blocks: [{ id: 'w_customers', title: 'Customers', type: 'kpi', metric: 'new_customers' }],
        },
        { changes: engine.turnChanges },
      )
      const changes = await engine.turnValueChanges(owner)
      expect(changes.unchanged + changes.changed.length).toBe(2)
    } finally {
      await engine.endAgentTurn(owner, tzTurn, 'Update timezone and dashboard')
    }
  })

  test('queryMetric coalesces concurrent cold queries and serves settled state without blocking during model rebuilds', async () => {
    const engine = await engineWithTwoModels()
    const db = duckdbOf(engine)
    const runner = engine['parts'].metricQuery
    const execSpy = spyOn(runner as never, 'executeAndCache')
    try {
      const [first, second] = await Promise.all([
        engine.queryMetric(owner, { metric: 'ad_spend', period: '2026-01-01..2026-01-31' }),
        engine.queryMetric(owner, { metric: 'ad_spend', period: '2026-01-01..2026-01-31' }),
      ])
      expect(first.rows[0]?.value).toBe(150)
      expect(second.rows[0]?.value).toBe(150)
      expect(execSpy).toHaveBeenCalledTimes(1)
    } finally {
      execSpy.mockRestore()
    }

    const runtime = engine['modelRuntime']
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const stageSpy = spyOn(db, 'stageModel').mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
    })
    try {
      await engine['workspace'].saveModel({
        name: 'ad_spend_daily',
        sql: "select date '2026-01-01' as day, 'NA' as region, 'paid' as channel, 999.0 as spend",
      })
      const rebuilding = runtime.buildModels()
      await entered.promise
      expect(runtime.settledStateWhenBusy()).not.toBeNull()

      const served = await engine.queryMetric(owner, {
        metric: 'ad_spend',
        period: '2026-01-01..2026-01-31',
      })
      expect(served.cached).toBe(true)
      expect(served.rows[0]?.value).toBe(150)

      release.resolve()
      await rebuilding
    } finally {
      release.resolve()
      stageSpy.mockRestore()
    }
  })
})
