import { UTC } from '@etlo/calendar'
import { DuckDBInstance } from '@duckdb/node-api'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Workspace } from '../../src/workspace/workspace.ts'
import {
  buildDenseDashboard,
  buildExtraDashboards,
  buildGeneratedMetrics,
  buildMaxContextMarkdown,
} from './seed-fixtures.ts'

export interface SeedScale {
  eventRows: number
  spendRows: number
  snapshotRows: number
  extraModels: number
  targetMetrics: number
  denseWidgets: number
  extraDashboards: number
}

export const DEFAULT_100X_SCALE: SeedScale = {
  eventRows: 10_000_000,
  spendRows: 2_000_000,
  snapshotRows: 1_000_000,
  extraModels: 48,
  targetMetrics: 204,
  denseWidgets: 28,
  extraDashboards: 4,
}

export interface SeedSummary {
  root: string
  scale: SeedScale
  modelCount: number
  metricCount: number
  unreadableCount: number
  dashboardCount: number
  widgetCount: number
  contextBytes: number
  seedDuckDbMs: number
  seedFilesMs: number
}

interface ModelSeedSpec {
  name: string
  sql: string
  sidecar: Record<string, unknown>
}

async function seedRawWarehouseTables(databasePath: string, scale: SeedScale): Promise<void> {
  const instance = await DuckDBInstance.create(databasePath)
  const conn = await instance.connect()
  try {
    await conn.run('CREATE SCHEMA IF NOT EXISTS raw_sales')
    await conn.run(`
      CREATE OR REPLACE TABLE raw_sales.events AS
      SELECT
        i::BIGINT AS event_id,
        TIMESTAMP '2024-12-01 00:00:00' + INTERVAL (CAST((i * 104729) % 63072000 AS BIGINT)) SECOND AS created_at,
        CASE i % 5
          WHEN 0 THEN 'NA' WHEN 1 THEN 'EMEA' WHEN 2 THEN 'APAC' WHEN 3 THEN 'LATAM' ELSE 'ANZ'
        END AS region,
        'ch_' || CAST(i % 12 AS VARCHAR) AS channel,
        CASE i % 6
          WHEN 0 THEN 'Enterprise' WHEN 1 THEN 'Mid-Market' WHEN 2 THEN 'SMB'
          WHEN 3 THEN 'Startup' WHEN 4 THEN 'Self-Serve' ELSE 'Partner'
        END AS segment,
        'acct_' || lpad(CAST(i % 50000 AS VARCHAR), 6, '0') AS account_id,
        'sku_' || lpad(CAST(i % 15000 AS VARCHAR), 5, '0') AS sku,
        ROUND(((i * 37) % 10000) / 10.0 + 10.0, 2)::DOUBLE AS amount,
        ROUND(((i * 19) % 4000) / 10.0 + 2.0, 2)::DOUBLE AS cost,
        (i % 11 = 0) AS refunded,
        CASE i % 4 WHEN 0 THEN 'won' WHEN 1 THEN 'won' WHEN 2 THEN 'open' ELSE 'lost' END AS status,
        'plan_' || CAST(i % 8 AS VARCHAR) AS plan_tier,
        'rep_' || CAST(i % 250 AS VARCHAR) AS owner_rep,
        'camp_' || CAST(i % 500 AS VARCHAR) AS campaign_code,
        'country_' || CAST(i % 45 AS VARCHAR) AS country_code,
        'payload_note_' || CAST(i % 1000 AS VARCHAR) || '_padding_for_wide_table_scan' AS notes_a,
        'metadata_blob_' || CAST(i % 500 AS VARCHAR) || '_extra_column_width_test' AS notes_b,
        ((i % 100) / 100.0)::DOUBLE AS discount_rate,
        ((i % 7) + 1)::INTEGER AS seat_delta
      FROM range(${scale.eventRows}) t(i)
    `)

    await conn.run(`
      CREATE OR REPLACE TABLE raw_sales.ad_spend AS
      SELECT
        i::BIGINT AS spend_id,
        DATE '2024-12-01' + CAST((i * 7919) % 730 AS INTEGER) AS spend_date,
        CASE i % 5
          WHEN 0 THEN 'NA' WHEN 1 THEN 'EMEA' WHEN 2 THEN 'APAC' WHEN 3 THEN 'LATAM' ELSE 'ANZ'
        END AS dim_region,
        'ch_' || CAST(i % 12 AS VARCHAR) AS dim_channel,
        CASE i % 6
          WHEN 0 THEN 'Enterprise' WHEN 1 THEN 'Mid-Market' WHEN 2 THEN 'SMB'
          WHEN 3 THEN 'Startup' WHEN 4 THEN 'Self-Serve' ELSE 'Partner'
        END AS segment,
        'acct_' || lpad(CAST(i % 50000 AS VARCHAR), 6, '0') AS account_id,
        'camp_' || lpad(CAST(i % 20000 AS VARCHAR), 5, '0') AS campaign_id,
        ROUND(((i * 29) % 2500) / 10.0 + 5.0, 2)::DOUBLE AS spend,
        ((i * 13) % 5000 + 100)::BIGINT AS impressions,
        ((i * 7) % 300 + 1)::BIGINT AS clicks
      FROM range(${scale.spendRows}) t(i)
    `)

    await conn.run(`
      CREATE OR REPLACE TABLE raw_sales.snapshots AS
      SELECT
        i::BIGINT AS snap_id,
        DATE '2024-12-01' + CAST(i % 730 AS INTEGER) AS snapshot_date,
        CASE (i // 730) % 5
          WHEN 0 THEN 'NA' WHEN 1 THEN 'EMEA' WHEN 2 THEN 'APAC' WHEN 3 THEN 'LATAM' ELSE 'ANZ'
        END AS region,
        'ch_' || CAST((i // 730) % 12 AS VARCHAR) AS channel,
        CASE (i // 730) % 6
          WHEN 0 THEN 'Enterprise' WHEN 1 THEN 'Mid-Market' WHEN 2 THEN 'SMB'
          WHEN 3 THEN 'Startup' WHEN 4 THEN 'Self-Serve' ELSE 'Partner'
        END AS segment,
        'acct_' || lpad(CAST((i // 730) % 50000 AS VARCHAR), 6, '0') AS account_id,
        ROUND(((i * 41) % 50000) / 10.0 + 100.0, 2)::DOUBLE AS arr,
        ((i % 200) + 1)::INTEGER AS seats,
        'tier_' || CAST(i % 5 AS VARCHAR) AS tier,
        'csm_' || CAST(i % 120 AS VARCHAR) AS csm_owner,
        'health_' || CAST(i % 4 AS VARCHAR) AS health_band,
        'notes_snapshot_wide_col_1_' || CAST(i % 1000 AS VARCHAR) AS extra_1,
        'notes_snapshot_wide_col_2_' || CAST(i % 1000 AS VARCHAR) AS extra_2,
        'notes_snapshot_wide_col_3_' || CAST(i % 1000 AS VARCHAR) AS extra_3,
        'notes_snapshot_wide_col_4_' || CAST(i % 1000 AS VARCHAR) AS extra_4,
        ((i % 90) / 100.0)::DOUBLE AS utilization
      FROM range(${scale.snapshotRows}) t(i)
    `)
    await conn.run('CHECKPOINT')
  } finally {
    conn.closeSync()
    instance.closeSync()
  }
}

function buildCoreModelSpecs(): ModelSeedSpec[] {
  const sharedDims = {
    region: { label: 'Region' },
    channel: { label: 'Channel' },
    segment: { label: 'Segment' },
    account_id: { label: 'Account' },
  }
  return [
    {
      name: 'events_clustered',
      sql: 'SELECT * FROM raw_sales.events',
      sidecar: {
        description: 'Clustered 10M-row revenue and pipeline events ordered by created_at',
        partitionBy: 'created_at',
        timeColumn: 'created_at',
        dimensions: { ...sharedDims, sku: { label: 'SKU' }, status: { label: 'Deal status' } },
        notes: 'Clustered on created_at for period pruning benchmarks',
      },
    },
    {
      name: 'events_unclustered',
      sql: 'SELECT * FROM raw_sales.events ORDER BY event_id',
      sidecar: {
        description: 'Unclustered 10M-row revenue events ordered by event_id (non-time-clustered baseline)',
        timeColumn: 'created_at',
        dimensions: { ...sharedDims, sku: { label: 'SKU' }, status: { label: 'Deal status' } },
      },
    },
    {
      name: 'ad_spend',
      sql: 'SELECT * FROM raw_sales.ad_spend',
      sidecar: {
        description: 'Marketing ad spend across channels with mapped physical dimension columns',
        partitionBy: 'spend_date',
        timeColumn: 'spend_date',
        dimensions: {
          region: { label: 'Region', column: 'dim_region' },
          channel: { label: 'Channel', column: 'dim_channel' },
          segment: { label: 'Segment' },
          account_id: { label: 'Account' },
          campaign_id: { label: 'Campaign' },
        },
      },
    },
    {
      name: 'account_snapshots',
      sql: 'SELECT * FROM raw_sales.snapshots',
      sidecar: {
        description: 'Daily point-in-time ARR and seat snapshots for timeMode latest queries',
        partitionBy: 'snapshot_date',
        timeColumn: 'snapshot_date',
        dimensions: sharedDims,
      },
    },
  ]
}

function buildExtraModelSpecs(count: number): ModelSeedSpec[] {
  const specs: ModelSeedSpec[] = []
  for (let i = 1; i <= count; i++) {
    const mod = i % 5
    const idx = String(i).padStart(2, '0')
    specs.push({
      name: `domain_rollup_${idx}`,
      sql: [
        'SELECT',
        "  date_trunc('day', created_at) AS metric_day,",
        '  region,',
        '  channel,',
        '  segment,',
        '  COUNT(*) AS event_count,',
        '  SUM(amount) AS total_amount,',
        '  SUM(cost) AS total_cost',
        'FROM raw_sales.events',
        `WHERE event_id % 500 = ${i % 500} AND (region IS NOT NULL OR ${mod} >= 0)`,
        'GROUP BY 1, 2, 3, 4',
      ].join('\n'),
      sidecar: {
        description: `Domain rollup model ${idx} summarizing regional channel activity`,
        timeColumn: 'metric_day',
        dimensions: {
          region: { label: 'Region' },
          channel: { label: 'Channel' },
          segment: { label: 'Segment' },
        },
      },
    })
  }
  return specs
}

async function writeUnreadableMetrics(metricsDir: string): Promise<number> {
  await writeFile(join(metricsDir, 'broken_json.json'), '{ invalid json\n', 'utf8')
  await writeFile(
    join(metricsDir, 'broken_model.json'),
    `${JSON.stringify({ id: 'broken_model', label: 'Broken Model Ref', model: 'nonexistent_model', sql: 'SUM(x)' }, null, 2)}\n`,
    'utf8',
  )
  await writeFile(
    join(metricsDir, 'broken_sql.json'),
    `${JSON.stringify({ id: 'broken_sql', label: 'Broken SQL', model: 'events_clustered', sql: 'SUM(no_such_col)' }, null, 2)}\n`,
    'utf8',
  )
  await writeFile(
    join(metricsDir, 'broken_cycle.json'),
    `${JSON.stringify({ id: 'broken_cycle', label: 'Broken Cycle', metrics: { a: 'broken_cycle', b: 'net_revenue' }, sql: 'a / b' }, null, 2)}\n`,
    'utf8',
  )
  return 4
}

export async function seedStressWorkspace(root: string, scale: SeedScale): Promise<SeedSummary> {
  const workspace = new Workspace(root)
  await workspace.init(UTC)

  const duckStart = performance.now()
  await seedRawWarehouseTables(workspace.databasePath, scale)
  const seedDuckDbMs = Math.round(performance.now() - duckStart)

  const filesStart = performance.now()
  const modelsDir = join(root, 'models')
  const metricsDir = join(root, 'metrics')
  const dashboardsDir = join(root, 'dashboards')
  await Promise.all([
    rm(modelsDir, { recursive: true, force: true }),
    rm(metricsDir, { recursive: true, force: true }),
    rm(dashboardsDir, { recursive: true, force: true }),
  ])
  await Promise.all([
    mkdir(modelsDir, { recursive: true }),
    mkdir(metricsDir, { recursive: true }),
    mkdir(dashboardsDir, { recursive: true }),
  ])

  const modelSpecs = [...buildCoreModelSpecs(), ...buildExtraModelSpecs(scale.extraModels)]
  await Promise.all(
    modelSpecs.flatMap((spec) => [
      writeFile(join(modelsDir, `${spec.name}.sql`), `${spec.sql}\n`, 'utf8'),
      writeFile(join(modelsDir, `${spec.name}.json`), `${JSON.stringify(spec.sidecar, null, 2)}\n`, 'utf8'),
    ]),
  )

  const unreadableCount = 4
  const validMetricTarget = Math.max(20, scale.targetMetrics - unreadableCount)
  const metrics = buildGeneratedMetrics(scale.extraModels, validMetricTarget)
  await Promise.all(
    metrics.map((metric) =>
      writeFile(join(metricsDir, `${metric.id}.json`), `${JSON.stringify(metric, null, 2)}\n`, 'utf8'),
    ),
  )
  await writeUnreadableMetrics(metricsDir)

  const dashboards = [
    buildDenseDashboard(scale.denseWidgets, metrics),
    ...buildExtraDashboards(scale.extraDashboards, metrics),
  ]
  await Promise.all(
    dashboards.map((dashboard) =>
      writeFile(
        join(dashboardsDir, `${dashboard.id}.json`),
        `${JSON.stringify(dashboard, null, 2)}\n`,
        'utf8',
      ),
    ),
  )

  const contextMd = buildMaxContextMarkdown()
  await writeFile(join(root, 'context.md'), contextMd, 'utf8')
  const seedFilesMs = Math.round(performance.now() - filesStart)

  const widgetCount = dashboards.reduce(
    (sum, dashboard) => sum + dashboard.blocks.filter((b) => b.type !== 'text').length,
    0,
  )

  return {
    root,
    scale,
    modelCount: modelSpecs.length,
    metricCount: metrics.length + unreadableCount,
    unreadableCount,
    dashboardCount: dashboards.length,
    widgetCount,
    contextBytes: Buffer.byteLength(contextMd, 'utf8'),
    seedDuckDbMs,
    seedFilesMs,
  }
}
