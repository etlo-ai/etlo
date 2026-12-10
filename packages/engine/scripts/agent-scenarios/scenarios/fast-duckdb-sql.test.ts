import { describe, expect, test } from 'bun:test'
import type { Outcome } from '../scenario.ts'
import { fastDuckdbSqlScenarios } from './fast-duckdb-sql.ts'

function kpiOutcome(blocks: unknown[]): Outcome {
  return {
    scenario: 'fast-sql-kpi-pruning',
    ending: { kind: 'answered' },
    prompts: [],
    calls: [
      {
        tool: 'save_dashboard',
        state: 'output-available',
        input: { id: 'revenue', blocks },
        output: { saved: true },
      },
    ],
    answer: '',
    connectors: {},
    seededConnectors: {},
    sources: [],
    models: [],
    metrics: [],
    unreadableMetrics: [],
    projectContext: { kind: 'missing', markdown: '', bytes: 0 },
    dashboards: [
      {
        id: 'revenue',
        title: 'Revenue',
        filters: [],
        blocks: [],
        widgetRows: {},
        widgetErrors: {},
        brokenLiveValues: [],
        blockedModels: [],
      },
    ],
    requests: [],
    setupRequests: [],
    usage: [],
    engineWarnings: [],
    seconds: 1,
  }
}

describe('fast-sql-kpi-pruning check', () => {
  const pruningCheck = fastDuckdbSqlScenarios.find((scenario) => scenario.name === 'fast-sql-kpi-pruning')!
    .checks[1]!

  test('rejects an unbounded FILTER (WHERE ...) comparison KPI with no outer WHERE', () => {
    const outcome = kpiOutcome([
      {
        type: 'kpi',
        sql: 'select sum(amount) filter (where {{period: created_at}}) as value, sum(amount) filter (where {{period.previous: created_at}}) as previous from models.orders',
      },
    ])
    expect(pruningCheck.judge(outcome).passed).toBe(false)
  })

  test('accepts a comparison KPI with outer WHERE or rows/previous_rows', () => {
    const withOuterWhere = kpiOutcome([
      {
        type: 'kpi',
        sql: 'select sum(amount) filter (where {{period: created_at}}) as value, sum(amount) filter (where {{period.previous: created_at}}) as previous from models.orders where {{period: created_at}} or {{period.previous: created_at}}',
      },
    ])
    expect(pruningCheck.judge(withOuterWhere)).toEqual({ passed: true })

    const withRows = kpiOutcome([
      {
        type: 'kpi',
        rows: 'select id, created_at, amount from models.orders where {{period: created_at}}',
        sql: 'select (select sum(amount) from rows) as value, (select sum(amount) from previous_rows) as previous',
      },
    ])
    expect(pruningCheck.judge(withRows)).toEqual({ passed: true })
  })
})
