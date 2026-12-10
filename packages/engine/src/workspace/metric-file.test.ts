import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanup, onCleanup } from '../testing/harness.ts'
import { FS_IN_THIS_THREAD } from '../testing/fs-in-this-thread.ts'
import { History, SYSTEM_AUTHOR } from './history.ts'
import { Workspace } from './workspace.ts'

afterEach(cleanup)

async function tempRoot() {
  const root = await mkdtemp(join(tmpdir(), 'etlo-metric-file-'))
  onCleanup(() => rm(root, { recursive: true, force: true }))
  return root
}

async function emptyWorkspace() {
  const root = await tempRoot()
  await mkdir(join(root, 'metrics'), { recursive: true })
  return { root, workspace: new Workspace(root) }
}

describe('metric files and unreadable metric isolation', () => {
  test('saves, reads, lists, and deletes single-model metrics under metrics/', async () => {
    const { workspace } = await emptyWorkspace()

    await workspace.saveMetric({
      id: 'net_revenue',
      label: 'Net Revenue',
      model: 'deals',
      sql: 'sum(amount)',
      rows: 'is_won',
      description: 'Total closed-won deal revenue',
      synonyms: ['won revenue', 'bookings'],
      category: 'Revenue',
      timeColumn: 'closed_at',
      dimensions: ['region', 'owner'],
      timeMode: 'period',
      defaultGrain: 'month',
      defaultPeriod: 'last_90_days',
      target: 1_000_000,
      format: 'currency',
      decimals: 0,
      compact: true,
      unit: 'USD',
      lowerIsBetter: false,
    })

    const files = await workspace.metricFiles()
    expect(files.unreadable).toEqual([])
    expect(files.metrics).toHaveLength(1)
    expect(files.metrics[0]).toEqual({
      id: 'net_revenue',
      label: 'Net Revenue',
      model: 'deals',
      sql: 'sum(amount)',
      rows: 'is_won',
      description: 'Total closed-won deal revenue',
      synonyms: ['won revenue', 'bookings'],
      category: 'Revenue',
      timeColumn: 'closed_at',
      dimensions: ['region', 'owner'],
      timeMode: 'period',
      defaultGrain: 'month',
      defaultPeriod: 'last_90_days',
      target: 1_000_000,
      format: 'currency',
      decimals: 0,
      compact: true,
      unit: 'USD',
      lowerIsBetter: false,
    })
    expect(await workspace.metric('net_revenue')).toEqual(files.metrics[0])

    await workspace.deleteMetric('net_revenue')
    expect(await workspace.metric('net_revenue')).toBeUndefined()
    expect((await workspace.metricFiles()).metrics).toEqual([])
  })

  test('isolates unreadable metric files (bad JSON, bad schema, id mismatch, symlink) without breaking valid metrics', async () => {
    const { root, workspace } = await emptyWorkspace()

    await workspace.saveMetric({
      id: 'valid_metric',
      label: 'Valid Metric',
      model: 'deals',
      sql: 'count(*)',
    })

    const metricsDir = join(root, 'metrics')
    await mkdir(metricsDir, { recursive: true })
    await writeFile(join(metricsDir, 'bad_json.json'), '{not json')
    await writeFile(
      join(metricsDir, 'bad_shape.json'),
      JSON.stringify({
        id: 'bad_shape',
        label: 'Bad',
        model: 'deals',
        sql: 'count(*)',
        defaultPeriod: 'bogus',
      }),
    )
    await writeFile(
      join(metricsDir, 'wrong_name.json'),
      JSON.stringify({ id: 'other_id', label: 'Wrong', model: 'deals', sql: 'count(*)' }),
    )
    const outside = join(root, 'secret.txt')
    await writeFile(outside, JSON.stringify({ id: 'linked', label: 'Link', model: 'deals', sql: 'count(*)' }))
    await symlink(outside, join(metricsDir, 'linked.json'))

    const files = await workspace.metricFiles()
    expect(files.metrics.map((m) => m.id)).toEqual(['valid_metric'])
    expect(files.unreadable.map((u) => u.id)).toEqual(['bad_json', 'bad_shape', 'linked', 'wrong_name'])
    expect(files.unreadable[0]!.problem).toContain('not valid JSON')
    expect(files.unreadable[1]!.problem).toContain('defaultPeriod')
    expect(files.unreadable[2]!.problem).toContain('link')
    expect(files.unreadable[3]!.problem).toContain('other_id')
    await expect(workspace.metric('bad_json')).rejects.toThrow('not valid JSON')
  })

  test('tracks metrics/ in git history timeline, diff, and undo', async () => {
    const { root, workspace } = await emptyWorkspace()
    const history = new History(root, FS_IN_THIS_THREAD)
    await history.init()

    const { commit } = await history.commitChange(
      'Saved metric won_revenue',
      SYSTEM_AUTHOR,
      { paths: [workspace.projectFile('metrics', 'won_revenue')] },
      () =>
        workspace.saveMetric({
          id: 'won_revenue',
          label: 'Won Revenue',
          model: 'deals',
          sql: 'sum(amount)',
        }),
    )
    expect(commit).not.toBeNull()

    const timeline = await history.timeline(10)
    expect(timeline[0]!.files).toEqual([
      { path: 'metrics/won_revenue.json', kind: 'metric', name: 'won_revenue', change: 'added' },
    ])

    await history.undo(commit!, SYSTEM_AUTHOR)
    expect(await workspace.metric('won_revenue')).toBeUndefined()
  })

  test('saves, reads, and deletes derived metrics and rejects invalid or mixed shapes', async () => {
    const { root, workspace } = await emptyWorkspace()

    await workspace.saveMetric({
      id: 'cac',
      label: 'Customer Acquisition Cost',
      metrics: {
        ad_spend: 'ad_spend',
        new_customers: 'new_customers',
      },
      sql: 'ad_spend / nullif(new_customers, 0)',
      description: 'Total ad spend divided by newly acquired customers',
      synonyms: ['acquisition cost'],
      category: 'Growth',
      defaultGrain: 'month',
      defaultPeriod: 'last_90_days',
      target: 150,
      format: 'currency',
      decimals: 2,
      lowerIsBetter: true,
    })

    const files = await workspace.metricFiles()
    expect(files.unreadable).toEqual([])
    expect(files.metrics).toEqual([
      {
        id: 'cac',
        label: 'Customer Acquisition Cost',
        metrics: {
          ad_spend: 'ad_spend',
          new_customers: 'new_customers',
        },
        sql: 'ad_spend / nullif(new_customers, 0)',
        description: 'Total ad spend divided by newly acquired customers',
        synonyms: ['acquisition cost'],
        category: 'Growth',
        defaultGrain: 'month',
        defaultPeriod: 'last_90_days',
        target: 150,
        format: 'currency',
        decimals: 2,
        lowerIsBetter: true,
      },
    ])

    const metricsDir = join(root, 'metrics')
    await writeFile(
      join(metricsDir, 'both_kinds.json'),
      JSON.stringify({
        id: 'both_kinds',
        label: 'Both',
        model: 'deals',
        metrics: { a: 'm1', b: 'm2' },
        sql: 'a + b',
      }),
    )
    await writeFile(
      join(metricsDir, 'neither_kind.json'),
      JSON.stringify({
        id: 'neither_kind',
        label: 'Neither',
        sql: 'sum(amount)',
      }),
    )
    await writeFile(
      join(metricsDir, 'derived_with_rows.json'),
      JSON.stringify({
        id: 'derived_with_rows',
        label: 'Bad Derived',
        metrics: { a: 'm1', b: 'm2' },
        sql: 'a + b',
        rows: 'is_won',
      }),
    )
    await writeFile(
      join(metricsDir, 'single_leg.json'),
      JSON.stringify({
        id: 'single_leg',
        label: 'One Leg',
        metrics: { a: 'm1' },
        sql: 'a * 2',
      }),
    )

    const afterBad = await workspace.metricFiles()
    expect(afterBad.metrics.map((m) => m.id)).toEqual(['cac'])
    expect(afterBad.unreadable.map((u) => u.id)).toEqual([
      'both_kinds',
      'derived_with_rows',
      'neither_kind',
      'single_leg',
    ])
    expect(afterBad.unreadable[0]!.problem).toMatch(/both "model" and "metrics"/i)
    expect(afterBad.unreadable[1]!.problem).toMatch(/rows/i)
    expect(afterBad.unreadable[2]!.problem).toMatch(/either "model".*or "metrics"/i)
    expect(afterBad.unreadable[3]!.problem).toMatch(/at least 2/i)

    await workspace.deleteMetric('cac')
    expect(await workspace.metric('cac')).toBeUndefined()
  })
})
