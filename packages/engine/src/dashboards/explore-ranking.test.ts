import { afterEach, describe, expect, test } from 'bun:test'
import type { DashboardDef, DashboardFilter } from '../shared/types.ts'
import { cleanup, openTestEngine, owner, viewer } from '../testing/harness.ts'
import { w } from './dashboards-fixtures.ts'

afterEach(cleanup)

const FILTERS: DashboardFilter[] = [
  { id: 'period', label: 'Period', type: 'date_range', default: 'all_time' },
  { id: 'grain', label: 'Grain', type: 'grain', default: 'month' },
]

describe('SQL-side Top-5 breakdown ranking (#41)', () => {
  test('ranks Top-5 breakdown across >10,000 distinct keys without alphabetical truncation', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(
      owner,
      'many_accounts',
      `select
        timestamp '2026-01-15 00:00:00' as created_at,
        'acct_' || lpad(cast(i as varchar), 5, '0') as account_id,
        1.0 as amount
      from range(1, 10050) t(i)
      union all
      select timestamp '2026-01-15 00:00:00', 'zzz_top_1', 50000.0
      union all
      select timestamp '2026-02-15 00:00:00', 'zzz_top_1', 50000.0
      union all
      select timestamp '2026-01-15 00:00:00', 'zzz_top_2', 40000.0`,
    )
    const dashboard: DashboardDef = {
      id: 'high_card_bd',
      title: 'High Cardinality Breakdown',
      filters: FILTERS,
      blocks: [
        w('rev', 'bar', {
          rows: 'select created_at, account_id, amount from models.many_accounts where {{period: created_at}}',
          sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as acct, sum(amount) as rev from rows group by all order by 1, 2',
          x: 'bucket',
          y: 'rev',
          series: 'acct',
          breakdowns: [{ column: 'account_id' }],
        }),
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

    const explored = await engine.explore(viewer, 'high_card_bd', {
      widgetId: 'rev',
      breakdown: 'account_id',
    })
    expect(explored.widget.error).toBeNull()
    expect(explored.otherGrouped).toBe(true)
    const seriesNames = new Set(explored.widget.result!.rows.map((r) => r.acct))
    expect(seriesNames.has('zzz_top_1')).toBe(true)
    expect(seriesNames.has('zzz_top_2')).toBe(true)
    expect(seriesNames.has('Other')).toBe(true)
    expect(seriesNames.size).toBe(6)
    const zzz1Total = explored.widget
      .result!.rows.filter((r) => r.acct === 'zzz_top_1')
      .reduce((acc, r) => acc + Number(r.rev), 0)
    expect(zzz1Total).toBe(100_000)

    const otherRows = await engine.exploreRows(viewer, 'high_card_bd', {
      widgetId: 'rev',
      breakdown: 'account_id',
      point: { x: '2026-01-01T00:00:00.000Z', series: 'Other' },
    })
    expect(otherRows.rows.some((r) => r.account_id === 'zzz_top_1')).toBe(false)
    expect(otherRows.rows.some((r) => r.account_id === 'zzz_top_2')).toBe(false)
  })
})
