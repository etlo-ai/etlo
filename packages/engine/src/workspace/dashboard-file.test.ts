import { describe, expect, test } from 'bun:test'
import { normalizeBlocks, readDashboardFile } from './dashboard-file.ts'

describe('scatter and cohort dashboard files', () => {
  test('reads a scatter widget with size and label and applies half/medium defaults', () => {
    const read = readDashboardFile(
      JSON.stringify({
        id: 'correlation',
        title: 'Correlation',
        blocks: [
          {
            id: 'deal_scatter',
            title: 'Deal size vs cycle time',
            type: 'scatter',
            sql: 'select cycle_days, amount, seats, company, segment from deals',
            x: 'cycle_days',
            y: 'amount',
            series: 'segment',
            size: 'seats',
            label: 'company',
          },
        ],
      }),
    )

    expect(read).toEqual({
      dashboard: {
        id: 'correlation',
        title: 'Correlation',
        blocks: [
          {
            id: 'deal_scatter',
            title: 'Deal size vs cycle time',
            type: 'scatter',
            sql: 'select cycle_days, amount, seats, company, segment from deals',
            x: 'cycle_days',
            y: 'amount',
            series: 'segment',
            size: 'seats',
            label: 'company',
            width: 'half',
            height: 'medium',
          },
        ],
      },
    })
  })

  test('reads a cohort widget with size, heat and totals and applies full/tall defaults', () => {
    const read = readDashboardFile(
      JSON.stringify({
        id: 'retention',
        title: 'Retention',
        blocks: [
          {
            id: 'monthly_retention',
            title: 'Monthly retention',
            type: 'cohort',
            sql: 'select cohort_month, period, cohort_size, retained_pct from retention',
            x: 'cohort_month',
            series: 'period',
            y: 'retained_pct',
            size: 'cohort_size',
            heat: true,
            totals: false,
          },
        ],
      }),
    )

    expect(read).toEqual({
      dashboard: {
        id: 'retention',
        title: 'Retention',
        blocks: [
          {
            id: 'monthly_retention',
            title: 'Monthly retention',
            type: 'cohort',
            sql: 'select cohort_month, period, cohort_size, retained_pct from retention',
            x: 'cohort_month',
            series: 'period',
            y: 'retained_pct',
            size: 'cohort_size',
            heat: true,
            totals: false,
            width: 'full',
            height: 'tall',
          },
        ],
      },
    })
  })

  test('normalizes scatter and cohort fallback sizes when width or height is invalid', () => {
    const { blocks } = normalizeBlocks({
      id: 'd',
      title: 'D',
      blocks: [
        {
          id: 's',
          title: 'S',
          type: 'scatter',
          sql: 'select 1 as x, 2 as y',
          width: 'invalid' as never,
          height: 'invalid' as never,
        },
        {
          id: 'c',
          title: 'C',
          type: 'cohort',
          sql: 'select 1 as x, 0 as p, 1 as y',
          width: 'invalid' as never,
          height: 'invalid' as never,
        },
      ],
    })

    expect(
      blocks.map((block) => [block.id, block.width, block.type !== 'text' ? block.height : null]),
    ).toEqual([
      ['s', 'half', 'medium'],
      ['c', 'full', 'tall'],
    ])
  })

  test('refuses non-string size or label fields when reading a dashboard file', () => {
    const badSize = readDashboardFile(
      JSON.stringify({
        id: 'd',
        title: 'D',
        blocks: [{ id: 's', title: 'S', type: 'scatter', sql: 'select 1', size: 10 }],
      }),
    )
    const badLabel = readDashboardFile(
      JSON.stringify({
        id: 'd',
        title: 'D',
        blocks: [{ id: 's', title: 'S', type: 'scatter', sql: 'select 1', label: true }],
      }),
    )

    expect('wrong' in badSize && badSize.wrong).toContain('blocks[0].size')
    expect('wrong' in badLabel && badLabel.wrong).toContain('blocks[0].label')
  })
})

describe('metric-backed and multi-metric dashboard files', () => {
  test('reads single-metric and multi-metric widgets with optional period, grain, breakdown, filterMap, ignoresFilters, and goal', () => {
    const read = readDashboardFile(
      JSON.stringify({
        id: 'exec',
        title: 'Executive',
        blocks: [
          {
            id: 'rev_kpi',
            type: 'kpi',
            metric: 'won_revenue',
            goal: 100000,
            ignoresFilters: true,
          },
          {
            id: 'rev_vs_spend',
            title: 'Revenue vs Spend',
            type: 'line',
            metrics: ['won_revenue', 'ad_spend'],
            period: 'last_90_days',
            grain: 'month',
            breakdown: 'region',
            filterMap: { country: 'region' },
          },
        ],
      }),
    )

    expect('dashboard' in read).toBe(true)
    if (!('dashboard' in read)) return
    expect(read.dashboard.blocks).toEqual([
      {
        id: 'rev_kpi',
        title: '',
        type: 'kpi',
        metric: 'won_revenue',
        goal: 100000,
        ignoresFilters: true,
        width: 'quarter',
        height: 'short',
      },
      {
        id: 'rev_vs_spend',
        title: 'Revenue vs Spend',
        type: 'line',
        metrics: ['won_revenue', 'ad_spend'],
        period: 'last_90_days',
        grain: 'month',
        breakdown: 'region',
        filterMap: { country: 'region' },
        width: 'half',
        height: 'medium',
      },
    ])
  })

  test('enforces mutual exclusivity between sql, metric, and metrics, metrics count 2..5, and supported widget types', () => {
    const parse = (block: Record<string, unknown>) =>
      readDashboardFile(JSON.stringify({ id: 'd', title: 'D', blocks: [block] }))

    const cases: [string, Record<string, unknown>, RegExp][] = [
      ['neither sql nor metric', { id: 'w', title: 'W', type: 'kpi' }, /sql|metric/i],
      [
        'sql and metric',
        { id: 'w', title: 'W', type: 'kpi', sql: 'select 1 as value', metric: 'won_revenue' },
        /mutually exclusive|choose one|only one/i,
      ],
      [
        'sql and metrics',
        { id: 'w', title: 'W', type: 'line', sql: 'select 1', metrics: ['a', 'b'] },
        /mutually exclusive|choose one|only one/i,
      ],
      [
        'metric and metrics',
        { id: 'w', title: 'W', type: 'line', metric: 'a', metrics: ['a', 'b'] },
        /mutually exclusive|choose one|only one/i,
      ],
      ['metrics with 1 item', { id: 'w', title: 'W', type: 'line', metrics: ['a'] }, /2|at least/i],
      [
        'metrics with 6 items',
        { id: 'w', title: 'W', type: 'line', metrics: ['a', 'b', 'c', 'd', 'e', 'f'] },
        /5|at most/i,
      ],
      ['duplicate metrics', { id: 'w', title: 'W', type: 'line', metrics: ['a', 'a'] }, /once|duplicate/i],
      ['metric on funnel', { id: 'w', title: 'W', type: 'funnel', metric: 'a' }, /funnel|metric/i],
      ['metric on cohort', { id: 'w', title: 'W', type: 'cohort', metric: 'a' }, /cohort|metric/i],
      ['metrics on kpi', { id: 'w', title: 'W', type: 'kpi', metrics: ['a', 'b'] }, /kpi|single metric/i],
      ['metrics on pie', { id: 'w', title: 'W', type: 'pie', metrics: ['a', 'b'] }, /pie|single metric/i],
      [
        'metric with rows',
        { id: 'w', title: 'W', type: 'kpi', metric: 'a', rows: 'select 1' },
        /rows|metric/i,
      ],
    ]

    for (const [label, block, pattern] of cases) {
      const read = parse(block)
      expect('wrong' in read, label).toBe(true)
      if ('wrong' in read) expect(read.wrong, label).toMatch(pattern)
    }
  })
})

describe('syncColors and seriesColors dashboard fields', () => {
  test('reads syncColors and seriesColors and rejects invalid shapes', () => {
    const valid = readDashboardFile(
      JSON.stringify({
        id: 'colored',
        title: 'Colored',
        syncColors: true,
        seriesColors: { Enterprise: 'chart-2', SMB: '#216ee1' },
        blocks: [{ id: 'k', title: 'K', type: 'kpi', sql: 'select 1 as value' }],
      }),
    )

    expect(valid).toEqual({
      dashboard: {
        id: 'colored',
        title: 'Colored',
        syncColors: true,
        seriesColors: { Enterprise: 'chart-2', SMB: '#216ee1' },
        blocks: [
          {
            id: 'k',
            title: 'K',
            type: 'kpi',
            sql: 'select 1 as value',
            width: 'quarter',
            height: 'short',
          },
        ],
      },
    })

    const badSync = readDashboardFile(JSON.stringify({ id: 'd', title: 'D', syncColors: 'yes', blocks: [] }))
    expect('wrong' in badSync).toBe(true)

    const badMap = readDashboardFile(
      JSON.stringify({ id: 'd', title: 'D', seriesColors: { Enterprise: 42 }, blocks: [] }),
    )
    expect('wrong' in badMap).toBe(true)
  })
})

describe('chart styling dashboard file fields', () => {
  test('reads legend, missing, donut, xAxis, yAxis labels, dashed columns, and reference bands/markers', () => {
    const read = readDashboardFile(
      JSON.stringify({
        id: 'styled',
        title: 'Styled',
        blocks: [
          {
            id: 'trend',
            title: 'Revenue trend',
            type: 'line',
            sql: 'select month, actual, plan from revenue',
            x: 'month',
            y: ['actual', 'plan'],
            legend: 'right',
            missing: 'connect',
            xAxis: { label: 'Month' },
            yAxis: { min: 0, max: 500, label: 'Revenue', rightLabel: 'Target' },
            referenceLines: [
              { value: 100, label: 'Floor' },
              { value: 200, to: 300, label: 'Goal band' },
              { x: '2026-03', label: 'Launch' },
            ],
            columns: {
              plan: { dashed: true, axis: 'right' },
            },
          },
          {
            id: 'share',
            title: 'Share',
            type: 'pie',
            sql: 'select plan, revenue from plans',
            x: 'plan',
            y: 'revenue',
            donut: false,
            legend: 'none',
          },
        ],
      }),
    )

    expect('dashboard' in read).toBe(true)
    if (!('dashboard' in read)) return
    expect(read.dashboard.blocks[0]).toMatchObject({
      legend: 'right',
      missing: 'connect',
      xAxis: { label: 'Month' },
      yAxis: { min: 0, max: 500, label: 'Revenue', rightLabel: 'Target' },
      referenceLines: [
        { value: 100, label: 'Floor' },
        { value: 200, to: 300, label: 'Goal band' },
        { x: '2026-03', label: 'Launch' },
      ],
      columns: { plan: { dashed: true, axis: 'right' } },
    })
    expect(read.dashboard.blocks[1]).toMatchObject({
      donut: false,
      legend: 'none',
    })
  })

  test('refuses invalid legend, missing, donut, or dashed shapes', () => {
    const parse = (block: Record<string, unknown>) =>
      readDashboardFile(JSON.stringify({ id: 'd', title: 'D', blocks: [block] }))

    const badLegend = parse({ id: 'w', title: 'W', type: 'line', sql: 'select 1', legend: 'left' })
    const badMissing = parse({ id: 'w', title: 'W', type: 'line', sql: 'select 1', missing: 'drop' })
    const badDonut = parse({ id: 'w', title: 'W', type: 'pie', sql: 'select 1', donut: 'yes' })
    const badDashed = parse({
      id: 'w',
      title: 'W',
      type: 'line',
      sql: 'select 1',
      columns: { y: { dashed: 'yes' } },
    })

    expect('wrong' in badLegend && badLegend.wrong).toContain('blocks[0].legend')
    expect('wrong' in badMissing && badMissing.wrong).toContain('blocks[0].missing')
    expect('wrong' in badDonut && badDonut.wrong).toContain('blocks[0].donut')
    expect('wrong' in badDashed && badDashed.wrong).toContain('blocks[0].columns.y.dashed')

    const mixedValueX = parse({
      id: 'w',
      title: 'W',
      type: 'line',
      sql: 'select 1',
      referenceLines: [{ value: 100, x: '2026-03' }],
    })
    const mixedXTo = parse({
      id: 'w',
      title: 'W',
      type: 'line',
      sql: 'select 1',
      referenceLines: [{ x: '2026-03', to: 120 }],
    })
    expect('wrong' in mixedValueX && mixedValueX.wrong).toContain('blocks[0].referenceLines[0]')
    expect('wrong' in mixedXTo && mixedXTo.wrong).toContain('blocks[0].referenceLines[0]')
  })
})

describe('table total aggregate and sparkline column options', () => {
  test('reads table columns with total aggregates and sparkline style', () => {
    const read = readDashboardFile(
      JSON.stringify({
        id: 'summary',
        title: 'Summary',
        blocks: [
          {
            id: 'accounts',
            title: 'Accounts',
            type: 'table',
            sql: 'select account, mrr, margin, trend from accounts',
            totals: true,
            columns: {
              mrr: { total: 'avg' },
              margin: { format: 'percent', total: 'none' },
              trend: { style: 'sparkline' },
            },
          },
        ],
      }),
    )

    expect('dashboard' in read).toBe(true)
    if (!('dashboard' in read)) return
    const block = read.dashboard.blocks[0]
    expect(block && block.type === 'table' ? block.columns : undefined).toEqual({
      mrr: { total: 'avg' },
      margin: { format: 'percent', total: 'none' },
      trend: { style: 'sparkline' },
    })
  })

  test('refuses unknown table column total or style values', () => {
    const badTotal = readDashboardFile(
      JSON.stringify({
        id: 'summary',
        title: 'Summary',
        blocks: [
          {
            id: 'accounts',
            title: 'Accounts',
            type: 'table',
            sql: 'select mrr from accounts',
            columns: { mrr: { total: 'median' } },
          },
        ],
      }),
    )
    const badStyle = readDashboardFile(
      JSON.stringify({
        id: 'summary',
        title: 'Summary',
        blocks: [
          {
            id: 'accounts',
            title: 'Accounts',
            type: 'table',
            sql: 'select trend from accounts',
            columns: { trend: { style: 'line' } },
          },
        ],
      }),
    )

    expect('wrong' in badTotal && badTotal.wrong).toContain('blocks[0].columns.mrr.total')
    expect('wrong' in badStyle && badStyle.wrong).toContain('blocks[0].columns.trend.style')
  })

  test('accepts ignoresFilters as boolean or non-empty string array and refuses empty arrays', () => {
    const valid = readDashboardFile(
      JSON.stringify({
        id: 'summary',
        title: 'Summary',
        blocks: [
          {
            id: 'customers',
            title: 'Customers',
            type: 'kpi',
            sql: 'select 1 as value',
            ignoresFilters: ['period', 'region'],
          },
        ],
      }),
    )
    expect('dashboard' in valid).toBe(true)
    if ('dashboard' in valid) {
      expect(valid.dashboard.blocks[0]).toMatchObject({ ignoresFilters: ['period', 'region'] })
    }

    const empty = readDashboardFile(
      JSON.stringify({
        id: 'summary',
        title: 'Summary',
        blocks: [
          {
            id: 'customers',
            title: 'Customers',
            type: 'kpi',
            sql: 'select 1 as value',
            ignoresFilters: [],
          },
        ],
      }),
    )
    const blankId = readDashboardFile(
      JSON.stringify({
        id: 'summary',
        title: 'Summary',
        blocks: [
          {
            id: 'customers',
            title: 'Customers',
            type: 'kpi',
            sql: 'select 1 as value',
            ignoresFilters: [''],
          },
        ],
      }),
    )
    expect('wrong' in empty && empty.wrong).toContain('blocks[0].ignoresFilters')
    expect('wrong' in blankId && blankId.wrong).toContain('blocks[0].ignoresFilters')
  })
})
