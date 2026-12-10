import { afterEach, describe, expect, test } from 'bun:test'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cleanup, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'

afterEach(cleanup)

describe('model sidecar metadata', () => {
  test('saves, reads, updates, and clears description, timeColumn, dimensions with physical column mapping, and notes alongside checks and partitionBy', async () => {
    const engine = await openTestEngine()
    const sql =
      "select 1 as id, date '2026-01-15' as closed_at, 'EMEA' as country_region, 'enterprise' as segment, 100 as amount"

    const saved = await engine.saveModel(owner, 'orders', sql, {
      description: 'Canonical closed orders',
      timeColumn: 'closed_at',
      dimensions: {
        region: { label: 'Region', description: 'Sales territory', column: 'country_region' },
        segment: { label: 'Segment' },
      },
      notes: 'Excludes internal test orders.',
      partitionBy: 'closed_at',
      checks: [{ id: 'unique_id', kind: 'unique', columns: ['id'] }],
    })

    expect(saved.result.table).toBe('models.orders')
    expect(saved.result.partitionBy).toBe('closed_at')
    expect(saved.result.description).toBe('Canonical closed orders')
    expect(saved.result.timeColumn).toBe('closed_at')
    expect(saved.result.dimensions).toEqual({
      region: { label: 'Region', description: 'Sales territory', column: 'country_region' },
      segment: { label: 'Segment' },
    })
    expect(saved.result.notes).toBe('Excludes internal test orders.')

    const detail = await engine.modelChecks(owner, 'orders')
    expect(detail.description).toBe('Canonical closed orders')
    expect(detail.timeColumn).toBe('closed_at')
    expect(detail.dimensions).toEqual({
      region: { label: 'Region', description: 'Sales territory', column: 'country_region' },
      segment: { label: 'Segment' },
    })
    expect(detail.notes).toBe('Excludes internal test orders.')
    expect(detail.partitionBy).toBe('closed_at')
    expect(detail.definitions).toHaveLength(1)

    const updated = await engine.saveModel(owner, 'orders', sql, {
      notes: null,
    })
    expect(updated.result.notes).toBeUndefined()
    expect(updated.result.description).toBe('Canonical closed orders')
    expect(updated.result.timeColumn).toBe('closed_at')
    expect(updated.result.partitionBy).toBe('closed_at')
    expect(updated.result.dimensions).toEqual({
      region: { label: 'Region', description: 'Sales territory', column: 'country_region' },
      segment: { label: 'Segment' },
    })

    const raw = JSON.parse(await readFile(join(workspaceOf(engine).root, 'models', 'orders.json'), 'utf8'))
    expect(raw.notes).toBeUndefined()
    expect(raw.checks).toHaveLength(1)
  })

  test('metadata-only edits do not trigger a DuckDB model rebuild', async () => {
    const engine = await openTestEngine()
    const sql = "select 1 as id, date '2026-01-15' as closed_at, 'EMEA' as country_region, 100 as amount"

    await engine.saveModel(owner, 'orders', sql)
    const before = (await engine.modelStatuses(owner)).find((s) => s.name === 'orders')!
    expect(before.builtAt).not.toBeNull()

    const edited = await engine.saveModel(owner, 'orders', sql, {
      description: 'Updated description only',
      timeColumn: 'closed_at',
      dimensions: { region: { column: 'country_region', label: 'Region' } },
      notes: 'Only metadata changed',
    })
    expect(edited.work.models).toEqual([])
    const after = (await engine.modelStatuses(owner)).find((s) => s.name === 'orders')!
    expect(after.builtAt).toBe(before.builtAt)
  })

  test('refuses invalid timeColumn and unknown dimension columns on saveModel', async () => {
    const engine = await openTestEngine()
    const sql = "select 1 as id, date '2026-01-15' as closed_at, 'EMEA' as country_region, 100 as amount"

    await expect(engine.saveModel(owner, 'orders', sql, { timeColumn: 'missing_col' })).rejects.toThrow(
      'missing_col',
    )
    await expect(engine.saveModel(owner, 'orders', sql, { timeColumn: 'amount' })).rejects.toThrow(
      'DATE or TIMESTAMP',
    )
    await expect(
      engine.saveModel(owner, 'orders', sql, { dimensions: { region: { column: 'nope' } } }),
    ).rejects.toThrow('nope')
    await expect(
      engine.saveModel(owner, 'orders', sql, { dimensions: { missing_dim: { label: 'Missing' } } }),
    ).rejects.toThrow('missing_dim')
  })

  test('supports metadata-only sidecar files written on disk without checks or partitionBy', async () => {
    const engine = await openTestEngine()
    const modelsDir = join(workspaceOf(engine).root, 'models')
    await writeFile(join(modelsDir, 'orders.sql'), "select date '2026-01-15' as day, 'US' as region\n")
    await writeFile(
      join(modelsDir, 'orders.json'),
      JSON.stringify({ description: 'Daily orders', timeColumn: 'day', dimensions: { region: {} } }, null, 2),
    )

    const detail = await engine.modelChecks(owner, 'orders')
    expect(detail.sidecarError).toBeNull()
    expect(detail.description).toBe('Daily orders')
    expect(detail.timeColumn).toBe('day')
    expect(detail.dimensions).toEqual({ region: {} })
  })
})
