import { afterEach, describe, expect, test } from 'bun:test'
import { DuckDB } from '../db/duckdb.ts'
import { redactQueryProfile, summarizeAnalyzedPlan, type QueryProfileOperator } from './query-profile.ts'

const openDbs: DuckDB[] = []

afterEach(async () => {
  while (openDbs.length > 0) {
    const db = openDbs.pop()
    if (db) await db.close()
  }
})

async function openClusteredWarehouse() {
  const db = await DuckDB.open(':memory:')
  openDbs.push(db)
  await db.write(async (conn) => {
    await conn.run(`
      create schema raw;
      create table raw.events as
      select i::bigint as id,
             timestamp '2025-01-01 00:00:00' + interval (i) minute as created_at,
             'val_' || i::varchar as label
      from range(250000) t(i)
      order by created_at
    `)
  })
  return db
}

describe('summarizeAnalyzedPlan on real DuckDB 2.0.1 plans', () => {
  test('distinguishes pruned range scan from unpruned strftime scan on a clustered 250k-row table', async () => {
    const db = await openClusteredWarehouse()
    const prunedJson = await db.explainAnalyzeJson(
      "select count(*) from raw.events where created_at >= timestamp '2025-06-15 00:00:00'",
      5_000,
    )
    const unprunedJson = await db.explainAnalyzeJson(
      "select count(*) from raw.events where strftime(created_at, '%Y-%m-%d') >= '2025-06-15'",
      5_000,
    )

    expect(prunedJson).not.toBeNull()
    expect(unprunedJson).not.toBeNull()
    const pruned = summarizeAnalyzedPlan(prunedJson ?? '')
    const unpruned = summarizeAnalyzedPlan(unprunedJson ?? '')

    expect(pruned).not.toBeNull()
    expect(unpruned).not.toBeNull()
    expect(pruned?.totalRowGroups).toBeGreaterThanOrEqual(2)
    expect(pruned?.rowGroupsScanned).toBeLessThan(pruned?.totalRowGroups ?? 0)
    expect(pruned?.zeroRowGroupPruning).toBe(false)
    expect(pruned?.spilledToDisk).toBe(false)
    expect(pruned?.totalTimeMs).toBeGreaterThan(0)
    expect(pruned?.topOperators.length).toBeGreaterThanOrEqual(1)
    expect(pruned?.topOperators.length).toBeLessThanOrEqual(3)

    expect(unpruned?.totalRowGroups).toBeGreaterThanOrEqual(2)
    expect(unpruned?.rowGroupsScanned).toBe(unpruned?.totalRowGroups)
    expect(unpruned?.zeroRowGroupPruning).toBe(true)
    expect(unpruned?.rowsScanned).toBe(250_000)
  })

  test('derives spilledToDisk, highRowAmplification, and handles invalid JSON', () => {
    const synthetic = JSON.stringify({
      query: {
        total_time: 0.25,
        cpu_time: 0.2,
        total_rows_scanned: 1000,
        total_row_groups_scanned: 4,
        total_row_groups_to_scan: 4,
        total_intermediate_rows: 5000,
        total_intermediate_size_bytes: 80000,
      },
      system: {
        peak_buffer_memory: 10_000_000,
        peak_temp_dir_size: 4_000_000,
        total_bytes_spilled: 2_000_000,
      },
      io: { total_bytes_read: 500_000, total_bytes_written: 250_000 },
      operator: [
        {
          name: 'HASH_JOIN',
          type: 'HASH_JOIN',
          timing: 0.15,
          intermediate_rows: 4000,
          extra_info: { 'Join Type': 'INNER', Conditions: 'a.id = b.id' },
          children: [
            {
              name: 'SEQ_SCAN',
              type: 'TABLE_SCAN',
              timing: 0.05,
              rows_scanned: 1000,
              row_groups_scanned: 4,
              total_row_groups_to_scan: 4,
              intermediate_rows: 1000,
              extra_info: { Table: 'raw.orders' },
              children: [],
            },
          ],
        },
      ],
    })
    const summary = summarizeAnalyzedPlan(synthetic)
    expect(summary).not.toBeNull()
    expect(summary?.spilledToDisk).toBe(true)
    expect(summary?.zeroRowGroupPruning).toBe(true)
    expect(summary?.highRowAmplification).toBe(true)
    expect(summary?.bytesRead).toBe(500_000)
    expect(summary?.topOperators[0]?.name).toBe('HASH_JOIN')
    expect(summary?.topOperators[0]?.pctOfTotal).toBe(75)

    expect(summarizeAnalyzedPlan('not json')).toBeNull()
    expect(summarizeAnalyzedPlan('{}')).toBeNull()
  })
})

describe('redactQueryProfile', () => {
  test('masks workspace secrets and credential-like literals in operator detail and fails closed if mask throws', async () => {
    const db = await openClusteredWarehouse()
    const workspaceSecret = 'workspace_secret_value_777888'
    const mcpToken = 'etlo_mcp_secretTokenValue12345678'
    const dbPassword = 'super_secret_pg_password_987'
    const planJson = await db.explainAnalyzeJson(
      `select count(*) from raw.events where label like '%postgres://admin:${dbPassword}@db.internal/app%' or label like '%${mcpToken}%' or label like '%${workspaceSecret}%'`,
      5_000,
    )
    expect(planJson).not.toBeNull()
    const raw = summarizeAnalyzedPlan(planJson ?? '')
    expect(raw).not.toBeNull()
    if (!raw) return
    const rawDetails = raw.topOperators.map((op: QueryProfileOperator) => op.detail).join(' ')
    expect(rawDetails).toContain(workspaceSecret)
    expect(rawDetails).toContain(mcpToken)
    expect(rawDetails).toContain(dbPassword)

    const safe = await redactQueryProfile(raw, async (texts) =>
      texts.map((text) => text.replaceAll(workspaceSecret, '***')),
    )
    expect(safe).not.toBeNull()
    const safeDetails = safe?.topOperators.map((op) => op.detail).join(' ') ?? ''
    expect(safeDetails).not.toContain(workspaceSecret)
    expect(safeDetails).not.toContain(mcpToken)
    expect(safeDetails).not.toContain(dbPassword)

    const failedClosed = await redactQueryProfile(raw, async () => {
      throw new Error('keychain unavailable')
    })
    expect(failedClosed).toBeNull()
  })

  test('masks credentials and URI passwords straddling the 240-char detail cutoff before truncating', async () => {
    const workspaceSecret = 'etlo_straddle_secret_token_99887766'
    const uriPass = 'uri_secret_pass_554433'
    const padding = 'x'.repeat(220)
    const synthetic = JSON.stringify({
      query: { total_time: 0.01, cpu_time: 0.01 },
      operator: [
        {
          name: 'FILTER',
          type: 'FILTER',
          timing: 0.009,
          extra_info: {
            Filters: `${padding}${workspaceSecret}`,
            Projections: `${padding}postgresql://admin:${uriPass}@db.internal/app`,
          },
          children: [],
        },
      ],
    })
    const raw = summarizeAnalyzedPlan(synthetic)
    expect(raw).not.toBeNull()
    if (!raw) return
    const safe = await redactQueryProfile(raw, async (texts) =>
      texts.map((text) => text.replaceAll(workspaceSecret, '***')),
    )
    expect(safe).not.toBeNull()
    const detail = safe?.topOperators[0]?.detail ?? ''
    expect(detail.length).toBeLessThanOrEqual(240)
    expect(detail).not.toContain(workspaceSecret)
    expect(detail).not.toContain('etlo_straddle')
    expect(detail).not.toContain(uriPass)
    expect(detail).toContain('***')
  })
})

describe('explainAnalyzeSelectJson refusal', () => {
  test('refuses non-SELECT and multi-statement SQL and returns null on empty input', async () => {
    const db = await DuckDB.open(':memory:')
    openDbs.push(db)

    expect(await db.explainAnalyzeJson('   ;  ', 2_000)).toBeNull()
    await expect(db.explainAnalyzeJson('create table main.bad (id int)', 2_000)).rejects.toThrow(
      /Only SELECT queries are allowed/,
    )
    await expect(db.explainAnalyzeJson('select 1; select 2', 2_000)).rejects.toThrow(/Expected one statement/)
  })
})
