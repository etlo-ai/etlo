import { afterEach, describe, expect, test } from 'bun:test'
import { ROLLUP_SCHEMA } from '../shared/warehouse-names.ts'
import {
  cleanup,
  duckdbOf,
  metaOf,
  openTestEngine,
  owner,
  recordingLogger,
  saveSourceSecrets,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'

afterEach(cleanup)

async function engineWithRollup() {
  const engine = await openTestEngine({ blank: true, rollups: { minModelRows: 10 } })
  await duckdbOf(engine).write((conn) =>
    conn.run(
      `create schema raw;
       create table raw.sales as
       select
         i as id,
         (i % 50) * 10.0 as amount,
         case when i % 3 = 0 then 'EMEA' else 'NA' end as region,
         date '2026-01-01' + ((i % 30) * interval 1 day) as sold_at
       from range(1, 41) t(i);`,
    ),
  )
  await engine.saveModel(owner, 'sales', 'select id, amount, region, sold_at from raw.sales', {
    timeColumn: 'sold_at',
    dimensions: { region: { label: 'Region' } },
  })
  await engine.saveMetric(owner, {
    id: 'total_sales',
    label: 'Total sales',
    model: 'sales',
    sql: 'sum(amount)',
  })
  await engine.queryMetric(owner, { metric: 'total_sales', period: 'all_time', grain: null })
  const records = metaOf(engine).rollups.all()
  expect(records.length).toBeGreaterThan(0)
  return { engine, tableName: records[0]?.tableName ?? '' }
}

describe('metric rollup security boundaries', () => {
  test('refuses direct SQL access to _rollup schema across qualified and table-function forms', async () => {
    const { engine, tableName } = await engineWithRollup()
    expect(tableName.length).toBeGreaterThan(0)

    const attempts = [
      `SELECT * FROM ${ROLLUP_SCHEMA}.${tableName}`,
      `SELECT * FROM "${ROLLUP_SCHEMA}"."${tableName}"`,
      `SELECT * FROM wh.${ROLLUP_SCHEMA}.${tableName}`,
      `SELECT * FROM query_table('${ROLLUP_SCHEMA}.${tableName}')`,
      `SELECT * FROM information_schema.tables WHERE table_schema = '${ROLLUP_SCHEMA}'`,
    ]

    for (const sql of attempts) {
      await expect(engine.query(owner, sql)).rejects.toThrow()
      await expect(engine.query(viewer, sql)).rejects.toThrow()
    }
  })

  test('hides _rollup tables from catalog, warehouse table listing, and returned SQL surfaces', async () => {
    const { engine } = await engineWithRollup()

    const tables = await duckdbOf(engine).tables()
    expect(tables.some((t) => t.schema === ROLLUP_SCHEMA)).toBe(false)

    const catalog = await engine.catalog(owner)
    expect(catalog.some((entry) => entry.table.includes(ROLLUP_SCHEMA))).toBe(false)

    const metricResult = await engine.queryMetric(owner, {
      metric: 'total_sales',
      period: 'all_time',
      grain: 'day',
      breakdown: 'region',
    })
    expect(metricResult.sql).not.toContain(ROLLUP_SCHEMA)
    expect(metricResult.tables).toEqual(['models.sales'])

    const batch = await engine.queryMetricBatch(owner, [
      { metric: 'total_sales', period: 'all_time', grain: null },
    ])
    const first = batch.results[0]
    expect(first?.ok).toBe(true)
    if (first?.ok) {
      expect(first.result.sql).not.toContain(ROLLUP_SCHEMA)
      expect(first.result.tables).toEqual(['models.sales'])
    }

    await engine.saveDashboard(owner, {
      id: 'exec',
      title: 'Exec',
      blocks: [{ type: 'kpi', id: 'k1', title: 'Sales', metric: 'total_sales', period: 'all_time' }],
    })
    const loaded = await engine.dashboard(owner, 'exec')
    expect(loaded.widgets.length).toBe(1)
    expect(loaded.widgets[0]?.error).toBeNull()
    expect(JSON.stringify(loaded)).not.toContain(ROLLUP_SCHEMA)

    const explored = await engine.exploreMetric(owner, 'total_sales', {
      breakdown: 'region',
    })
    expect(JSON.stringify(explored)).not.toContain(ROLLUP_SCHEMA)
  })

  test('redacts workspace secrets before logging rollup build failures', async () => {
    const secret = 'etlo_rollup_log_secret_778899'
    const recorder = recordingLogger()
    const engine = await openTestEngine({ blank: true, log: recorder.log, rollups: { minModelRows: 10 } })
    await workspaceOf(engine).saveSource({ id: 'billing', name: 'Billing', connector: 'demo', config: {} })
    await saveSourceSecrets(engine, 'billing', { apiKey: secret })
    await duckdbOf(engine).write((conn) =>
      conn.run(
        `create schema raw;
         create table raw.events as
         select i as id, '${secret}' as payload, date '2026-01-01' as occurred_at
         from range(1, 31) t(i);`,
      ),
    )
    await engine.saveModel(owner, 'events', 'select id, payload, occurred_at from raw.events', {
      timeColumn: 'occurred_at',
    })
    await engine.saveMetric(owner, {
      id: 'bad_cast',
      label: 'Bad cast',
      model: 'events',
      sql: 'sum(cast(payload as integer))',
    })
    await engine['parts'].rollups.refresh()
    const logs = recorder.lines.map((entry) => entry.message).join('\n')
    expect(logs).toContain('metric rollup')
    expect(logs).not.toContain(secret)
  })
})
