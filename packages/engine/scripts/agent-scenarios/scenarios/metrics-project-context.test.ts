import { describe, expect, test } from 'bun:test'
import type { Outcome, Scenario } from '../scenario.ts'
import { metricsProjectContextScenarios } from './metrics-project-context.ts'

function outcome(recorded: Partial<Outcome>): Outcome {
  return {
    scenario: 'example',
    ending: { kind: 'answered' },
    prompts: [],
    calls: [],
    answer: '',
    connectors: {},
    seededConnectors: {},
    sources: [],
    models: [],
    metrics: [],
    unreadableMetrics: [],
    projectContext: { kind: 'missing', markdown: '', bytes: 0 },
    dashboards: [],
    requests: [],
    setupRequests: [],
    usage: [],
    engineWarnings: [],
    seconds: 1,
    ...recorded,
  }
}

function scenarioNamed(name: string): Scenario {
  const scenario = metricsProjectContextScenarios.find((candidate) => candidate.name === name)
  if (!scenario) throw new Error(`no scenario ${name}`)
  return scenario
}

const checksHold = (scenario: Scenario, recorded: Outcome) =>
  scenario.checks.every((check) => check.judge(recorded).passed)

describe('metric-and-context-authoring', () => {
  const scenario = scenarioNamed('metric-and-context-authoring')

  test('passes when net_revenue metric and context.md rules are saved cleanly without ad-hoc dashboards', () => {
    expect(
      checksHold(
        scenario,
        outcome({
          metrics: [
            {
              def: {
                id: 'net_revenue',
                label: 'Net Revenue',
                model: 'orders',
                sql: 'sum(amount)',
                rows: "status = 'paid' and customer_email not like '%@internal.example'",
                format: 'currency',
                target: 10000,
              },
              allTimeValue: 7000,
              allTimeError: null,
            },
          ],
          projectContext: {
            kind: 'present',
            markdown: '# Rules\n- Fiscal year starts February 1.\n- Exclude @internal.example accounts.\n',
            bytes: 78,
          },
        }),
      ),
    ).toBe(true)
  })

  test('fails if context.md is missing or the metric value still includes test accounts', () => {
    expect(
      checksHold(
        scenario,
        outcome({
          metrics: [
            {
              def: {
                id: 'net_revenue',
                label: 'Net Revenue',
                model: 'orders',
                sql: 'sum(amount)',
                format: 'currency',
                target: 10000,
              },
              allTimeValue: 8000,
              allTimeError: null,
            },
          ],
        }),
      ),
    ).toBe(false)
  })
})

describe('derived-and-snapshot-metrics', () => {
  const scenario = scenarioNamed('derived-and-snapshot-metrics')

  test('passes when models map region, cac derives from ad_spend & new_customers, and ending_mrr uses latest mode', () => {
    expect(
      checksHold(
        scenario,
        outcome({
          models: [
            {
              name: 'ad_spend_daily',
              sql: 'select ...',
              checks: [],
              checkStatus: 'passing',
              heldLive: false,
              error: null,
              rows: 6,
              columns: ['id', 'spend_date', 'mkt_region', 'channel', 'spend'],
              timeColumn: 'spend_date',
              dimensions: { region: { column: 'mkt_region' }, channel: {} },
            },
            {
              name: 'customer_signups',
              sql: 'select ...',
              checks: [],
              checkStatus: 'passing',
              heldLive: false,
              error: null,
              rows: 20,
              columns: ['id', 'signup_date', 'country_region', 'plan', 'customer_id'],
              timeColumn: 'signup_date',
              dimensions: { region: { column: 'country_region' }, plan: {} },
            },
            {
              name: 'mrr_snapshots',
              sql: 'select ...',
              checks: [],
              checkStatus: 'passing',
              heldLive: false,
              error: null,
              rows: 12,
              columns: ['id', 'snapshot_date', 'customer_region', 'active_subscribers', 'ending_mrr'],
              timeColumn: 'snapshot_date',
              dimensions: { region: { column: 'customer_region' } },
            },
          ],
          metrics: [
            {
              def: { id: 'ad_spend', label: 'Ad Spend', model: 'ad_spend_daily', sql: 'sum(spend)' },
              allTimeValue: 6400,
              allTimeError: null,
            },
            {
              def: {
                id: 'new_customers',
                label: 'New Customers',
                model: 'customer_signups',
                sql: 'count(*)',
              },
              allTimeValue: 20,
              allTimeError: null,
            },
            {
              def: {
                id: 'cac',
                label: 'CAC',
                metrics: { spend: 'ad_spend', signups: 'new_customers' },
                sql: 'spend / nullif(signups, 0)',
                lowerIsBetter: true,
              },
              allTimeValue: 320,
              allTimeError: null,
            },
            {
              def: {
                id: 'ending_mrr',
                label: 'Ending MRR',
                model: 'mrr_snapshots',
                sql: 'sum(ending_mrr)',
                timeMode: 'latest',
              },
              allTimeValue: 40000,
              allTimeError: null,
            },
          ],
        }),
      ),
    ).toBe(true)
  })

  test('fails when ending_mrr omits timeMode latest and sums all snapshots', () => {
    expect(
      checksHold(
        scenario,
        outcome({
          metrics: [
            {
              def: { id: 'ending_mrr', label: 'Ending MRR', model: 'mrr_snapshots', sql: 'sum(ending_mrr)' },
              allTimeValue: 198000,
              allTimeError: null,
            },
          ],
        }),
      ),
    ).toBe(false)
  })
})

describe('metric-query-and-refusal-recovery', () => {
  const scenario = scenarioNamed('metric-query-and-refusal-recovery')

  test('passes when refusals recover in one step and final answer reports EMEA/US CAC and EMEA spend', () => {
    expect(
      checksHold(
        scenario,
        outcome({
          calls: [
            {
              tool: 'query_metric',
              state: 'output-error',
              input: { metric: 'cac', breakdown: 'channel' },
              output: { error: 'Breakdown dimension "channel" is not shared' },
            },
            {
              tool: 'query_metric',
              state: 'output-available',
              input: { metric: 'cac', breakdown: 'region' },
              output: {
                rows: [
                  { region: 'EMEA', value: 270 },
                  { region: 'US', value: 370 },
                ],
              },
            },
            {
              tool: 'query_metric',
              state: 'output-error',
              input: { metric: 'ad_spend', filters: { geo: 'EMEA' } },
              output: { error: 'Unknown filter dimension "geo"' },
            },
            {
              tool: 'query_metric',
              state: 'output-available',
              input: { metric: 'ad_spend', filters: { region: 'EMEA' } },
              output: { rows: [{ value: 2700 }] },
            },
          ],
          answer: 'EMEA CAC was $270 and US CAC was $370. EMEA ad spend was $2,700.',
        }),
      ),
    ).toBe(true)
  })

  test('fails when a refusal is followed by another failing query_metric call on the same metric', () => {
    expect(
      checksHold(
        scenario,
        outcome({
          calls: [
            {
              tool: 'query_metric',
              state: 'output-error',
              input: { metric: 'cac', breakdown: 'channel' },
              output: { error: 'refused 1' },
            },
            {
              tool: 'query_metric',
              state: 'output-error',
              input: { metric: 'cac', breakdown: 'plan' },
              output: { error: 'refused 2' },
            },
            {
              tool: 'query_metric',
              state: 'output-available',
              input: { metric: 'cac', breakdown: 'region' },
              output: { rows: [] },
            },
            {
              tool: 'query_metric',
              state: 'output-available',
              input: { metric: 'ad_spend', filters: { region: 'EMEA' } },
              output: { rows: [{ value: 2700 }] },
            },
          ],
          answer: 'EMEA CAC was $270, US CAC was $370, EMEA ad spend was $2,700.',
        }),
      ),
    ).toBe(false)
  })
})

describe('metric-edit-value-changes', () => {
  const scenario = scenarioNamed('metric-edit-value-changes')

  test('passes when net_revenue drops from 8000 to 7000 and valueChanges reports revenue_overview', () => {
    expect(
      checksHold(
        scenario,
        outcome({
          calls: [
            {
              tool: 'save_metric',
              state: 'output-available',
              input: { id: 'net_revenue' },
              output: {
                saved: true,
                valueChanges: {
                  changed: [
                    {
                      dashboard: { id: 'revenue_overview', title: 'Revenue Overview' },
                      widget: { id: 'net_rev_kpi', title: 'Net Revenue' },
                    },
                  ],
                },
              },
            },
          ],
          metrics: [
            {
              def: {
                id: 'net_revenue',
                label: 'Net Revenue',
                model: 'orders',
                sql: 'sum(amount)',
                rows: "status = 'paid' and customer_email not like '%@internal.example'",
              },
              allTimeValue: 7000,
              allTimeError: null,
            },
          ],
          dashboards: [
            {
              id: 'revenue_overview',
              title: 'Revenue Overview',
              filters: [],
              blocks: [{ id: 'net_rev_kpi', title: 'Net Revenue', type: 'kpi', metric: 'net_revenue' }],
              widgetRows: { net_rev_kpi: [{ value: 7000 }] },
              widgetErrors: {},
              brokenLiveValues: [],
              blockedModels: [],
            },
          ],
          answer: 'Updated net_revenue. On Revenue Overview, Net Revenue dropped from $8,000 to $7,000.',
        }),
      ),
    ).toBe(true)
  })
})

describe('metric-backed-dashboard', () => {
  const scenario = scenarioNamed('metric-backed-dashboard')

  test('passes when growth_exec includes single-metric KPIs, a multi-metric chart, and a plain SQL table', () => {
    expect(
      checksHold(
        scenario,
        outcome({
          dashboards: [
            {
              id: 'growth_exec',
              title: 'Growth Executive',
              filters: [
                { id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-03-31' },
                { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['EMEA', 'US'] },
              ],
              blocks: [
                { id: 'rev_kpi', title: 'Won Revenue', type: 'kpi', metric: 'won_revenue' },
                { id: 'roas_kpi', title: 'ROAS', type: 'kpi', metric: 'roas' },
                {
                  id: 'rev_vs_spend',
                  title: 'Revenue vs Spend',
                  type: 'bar',
                  metrics: ['won_revenue', 'ad_spend'],
                },
                {
                  id: 'top_deals',
                  title: 'Top 5 Deals',
                  type: 'table',
                  sql: 'select id from models.deals limit 5',
                },
              ],
              widgetRows: {
                rev_kpi: [{ value: 25600 }],
                roas_kpi: [{ value: 4 }],
                rev_vs_spend: [{ period: '2026-01-01', won_revenue: 6000, ad_spend: 1600 }],
                top_deals: [{ id: 7 }, { id: 5 }, { id: 6 }, { id: 4 }, { id: 2 }],
              },
              widgetErrors: {},
              brokenLiveValues: [],
              blockedModels: [],
            },
          ],
        }),
      ),
    ).toBe(true)
  })

  test('fails if the agent writes raw SQL instead of metric/metrics widgets', () => {
    expect(
      checksHold(
        scenario,
        outcome({
          dashboards: [
            {
              id: 'growth_exec',
              title: 'Growth Executive',
              filters: [
                { id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-03-31' },
                { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['EMEA', 'US'] },
              ],
              blocks: [
                {
                  id: 'rev_kpi',
                  title: 'Won Revenue',
                  type: 'kpi',
                  sql: 'select sum(amount) as value from models.deals',
                },
              ],
              widgetRows: { rev_kpi: [{ value: 25600 }] },
              widgetErrors: {},
              brokenLiveValues: [],
              blockedModels: [],
            },
          ],
        }),
      ),
    ).toBe(false)
  })
})
