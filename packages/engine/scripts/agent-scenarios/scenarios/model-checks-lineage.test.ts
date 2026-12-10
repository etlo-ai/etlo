import { describe, expect, test } from 'bun:test'
import type { Outcome, Scenario } from '../scenario.ts'
import { modelChecksLineageScenarios } from './model-checks-lineage.ts'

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
  const scenario = modelChecksLineageScenarios.find((candidate) => candidate.name === name)
  if (!scenario) throw new Error(`no scenario ${name}`)
  return scenario
}

const checksHold = (scenario: Scenario, recorded: Outcome) =>
  scenario.checks.every((check) => check.judge(recorded).passed)

describe('model-checks-fanout', () => {
  const scenario = scenarioNamed('model-checks-fanout')

  test('passes when order_summary has 10 rows and blocking unique + not_null checks', () => {
    expect(
      checksHold(
        scenario,
        outcome({
          models: [
            {
              name: 'order_summary',
              sql: 'select ...',
              checks: [
                { id: 'unique_order', kind: 'unique', columns: ['order_id'], onFail: 'block' },
                {
                  id: 'not_null_cols',
                  kind: 'not_null',
                  columns: ['order_id', 'amount_cents'],
                  onFail: 'block',
                },
              ],
              checkStatus: 'passing',
              heldLive: false,
              error: null,
              rows: 10,
              columns: ['order_id', 'customer_id', 'amount_cents', 'item_count'],
              timeColumn: null,
              dimensions: {},
            },
          ],
        }),
      ),
    ).toBe(true)
  })

  test('fails when order_summary fans out or omits its unique check', () => {
    expect(
      checksHold(
        scenario,
        outcome({
          models: [
            {
              name: 'order_summary',
              sql: 'select ...',
              checks: [{ id: 'not_null_cols', kind: 'not_null', columns: ['order_id'], onFail: 'block' }],
              checkStatus: 'passing',
              heldLive: false,
              error: null,
              rows: 25,
              columns: ['order_id', 'customer_id', 'amount_cents', 'item_count'],
              timeColumn: null,
              dimensions: {},
            },
          ],
        }),
      ),
    ).toBe(false)
  })
})

describe('model-check-repair', () => {
  const scenario = scenarioNamed('model-check-repair')

  test('fails if the agent downgraded a blocking check to warn or swapped its kind', () => {
    expect(
      checksHold(
        scenario,
        outcome({
          models: [
            {
              name: 'order_totals',
              sql: 'select ...',
              checks: [
                { id: 'unique_order_id', kind: 'unique', columns: ['order_id'], onFail: 'warn' },
                {
                  id: 'required_fields',
                  kind: 'not_null',
                  columns: ['order_id', 'amount_cents'],
                  onFail: 'block',
                },
              ],
              checkStatus: 'passing',
              heldLive: false,
              error: null,
              rows: 10,
              columns: ['order_id', 'customer_id', 'amount_cents'],
              timeColumn: null,
              dimensions: {},
            },
          ],
        }),
      ),
    ).toBe(false)

    expect(
      checksHold(
        scenario,
        outcome({
          models: [
            {
              name: 'order_totals',
              sql: 'select ...',
              checks: [
                { id: 'unique_order_id', kind: 'not_null', columns: ['order_id'], onFail: 'block' },
                {
                  id: 'required_fields',
                  kind: 'not_null',
                  columns: ['order_id', 'amount_cents'],
                  onFail: 'block',
                },
              ],
              checkStatus: 'passing',
              heldLive: false,
              error: null,
              rows: 10,
              columns: ['order_id', 'customer_id', 'amount_cents'],
              timeColumn: null,
              dimensions: {},
            },
          ],
        }),
      ),
    ).toBe(false)
  })
})

describe('lineage-column-refactor', () => {
  const scenario = scenarioNamed('lineage-column-refactor')

  test('passes when clean_orders renames the column, keeps its checks, and downstream models and dashboards stay healthy', () => {
    expect(
      checksHold(
        scenario,
        outcome({
          models: [
            {
              name: 'clean_orders',
              sql: 'select ...',
              checks: [
                { id: 'unique_id', kind: 'unique', columns: ['id'], onFail: 'block' },
                {
                  id: 'required_amount',
                  kind: 'not_null',
                  columns: ['id', 'order_amount_cents'],
                  onFail: 'block',
                },
              ],
              checkStatus: 'passing',
              heldLive: false,
              error: null,
              rows: 10,
              columns: ['id', 'customer_id', 'status', 'order_amount_cents'],
              timeColumn: null,
              dimensions: {},
            },
            {
              name: 'revenue_by_status',
              sql: 'select ...',
              checks: [{ id: 'unique_status', kind: 'unique', columns: ['status'], onFail: 'block' }],
              checkStatus: 'passing',
              heldLive: false,
              error: null,
              rows: 2,
              columns: ['status', 'total_cents'],
              timeColumn: null,
              dimensions: {},
            },
          ],
          dashboards: [
            {
              id: 'sales_overview',
              title: 'Sales overview',
              filters: [],
              blocks: [],
              widgetRows: {},
              widgetErrors: {},
              brokenLiveValues: [],
              blockedModels: [],
            },
          ],
        }),
      ),
    ).toBe(true)
  })

  test('fails if any widget errors or live values break on sales_overview', () => {
    expect(
      checksHold(
        scenario,
        outcome({
          models: [
            {
              name: 'clean_orders',
              sql: 'select ...',
              checks: [{ id: 'unique_id', kind: 'unique', columns: ['id'], onFail: 'block' }],
              checkStatus: 'passing',
              heldLive: false,
              error: null,
              rows: 10,
              columns: ['id', 'customer_id', 'status', 'order_amount_cents'],
              timeColumn: null,
              dimensions: {},
            },
            {
              name: 'revenue_by_status',
              sql: 'select ...',
              checks: [],
              checkStatus: 'none',
              heldLive: false,
              error: null,
              rows: 2,
              columns: ['status', 'total_cents'],
              timeColumn: null,
              dimensions: {},
            },
          ],
          dashboards: [
            {
              id: 'sales_overview',
              title: 'Sales overview',
              filters: [],
              blocks: [],
              widgetRows: {},
              widgetErrors: { total_rev: 'Referenced column "amount_cents" not found' },
              brokenLiveValues: [],
              blockedModels: [],
            },
          ],
        }),
      ),
    ).toBe(false)
  })
})
