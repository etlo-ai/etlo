import { describe, expect, test } from 'bun:test'
import { dashboardCardView, type SaveDashboardPart } from './dashboard-card-view'

function partOf(override: Record<string, unknown>): SaveDashboardPart {
  return {
    type: 'tool-save_dashboard',
    toolCallId: 'call-1',
    state: 'input-streaming',
    input: undefined,
    ...override,
  } as SaveDashboardPart
}

describe('dashboardCardView', () => {
  test('shows a building card with fallback title before partial input arrives', () => {
    const view = dashboardCardView(partOf({ state: 'input-streaming', input: undefined }), true)
    expect(view).toMatchObject({
      tone: 'building',
      label: 'Building',
      title: 'New dashboard',
      summary: null,
      widgets: [],
      activeWidget: null,
    })
  })

  test('streams partial dashboard title, counts, and highlights the latest widget while building', () => {
    const view = dashboardCardView(
      partOf({
        state: 'input-streaming',
        input: {
          id: 'sales',
          title: 'Sales overview',
          filters: [{ id: 'period', label: 'Period', type: 'date_range' }],
          blocks: [
            { id: 'intro', type: 'text', markdown: '## Overview' },
            { id: 'rev', type: 'kpi', title: 'Revenue' },
            { id: 'deals', type: 'bar', title: 'Deals by owner' },
          ],
        } as SaveDashboardPart['input'],
      }),
      true,
    )
    expect(view).toMatchObject({
      tone: 'building',
      label: 'Building',
      title: 'Sales overview',
      summary: '2 widgets · 1 filter',
      widgets: ['Revenue', 'Deals by owner'],
      moreWidgets: 0,
      activeWidget: 'Deals by owner',
    })
  })

  test('does not flash +1 more while an untitled widget within the 6-chip cap is still streaming', () => {
    const view = dashboardCardView(
      partOf({
        state: 'input-streaming',
        input: {
          id: 'sales',
          title: 'Sales overview',
          blocks: [
            { id: 'intro' },
            { id: 'rev', type: 'kpi', title: 'Revenue' },
            { id: 'deals', type: 'bar' },
          ],
        } as SaveDashboardPart['input'],
      }),
      true,
    )
    expect(view).toMatchObject({
      tone: 'building',
      summary: '2 widgets',
      widgets: ['Revenue'],
      moreWidgets: 0,
    })

    const overflow = dashboardCardView(
      partOf({
        state: 'input-streaming',
        input: {
          id: 'sales',
          title: 'Sales overview',
          blocks: [
            ...Array.from({ length: 6 }, (_, i) => ({ id: `w${i}`, type: 'kpi', title: `Metric ${i + 1}` })),
            { id: 'w6', type: 'bar' },
          ],
        } as SaveDashboardPart['input'],
      }),
      true,
    )
    expect(overflow).toMatchObject({
      tone: 'building',
      summary: '7 widgets',
      widgets: ['Metric 1', 'Metric 2', 'Metric 3', 'Metric 4', 'Metric 5', 'Metric 6'],
      moreWidgets: 1,
    })
  })

  test('shows Checking queries while executing save_dashboard', () => {
    const view = dashboardCardView(
      partOf({
        state: 'input-available',
        input: {
          id: 'sales',
          title: 'Sales overview',
          blocks: [{ id: 'rev', type: 'kpi', title: 'Revenue', sql: 'select 1 as value' }],
        } as SaveDashboardPart['input'],
      }),
      true,
    )
    expect(view).toMatchObject({
      tone: 'checking',
      label: 'Checking queries',
      title: 'Sales overview',
      summary: '1 widget',
    })
  })

  test('shows Saved with dashboardId and caps widget chips at 6 with overflow count', () => {
    const blocks = Array.from({ length: 8 }, (_, index) => ({
      id: `w${index}`,
      type: 'kpi',
      title: `Metric ${index + 1}`,
      sql: 'select 1 as value',
    }))
    const view = dashboardCardView(
      partOf({
        state: 'output-available',
        input: { id: 'exec', title: 'Executive', blocks } as SaveDashboardPart['input'],
        output: { saved: true, dashboard: 'exec' } as SaveDashboardPart['output'],
      }),
      false,
    )
    expect(view).toMatchObject({
      tone: 'saved',
      label: 'Saved',
      title: 'Executive',
      summary: '8 widgets',
      widgets: ['Metric 1', 'Metric 2', 'Metric 3', 'Metric 4', 'Metric 5', 'Metric 6'],
      moreWidgets: 2,
      dashboardId: 'exec',
    })
  })

  test('cleans DuckDB traces, resolves unambiguous widget titles, and preserves quoted periods', () => {
    const rawBinder =
      'Binder Error: column "status" must appear in the GROUP BY clause or must be part of an aggregate function. GROUP BY ALL will only group entries in the SELECT list. LINE 5: select channel, "status" as split from rows group by... ^^^^^^^^'
    const rawGrouping =
      'Grouping column "step" (x) is not in rows (rows selects: order_id, status, net_revenue); select "step" in rows'
    const rawQuotedPeriod = 'Column "Avg. revenue" is not in the result. Check the query.'
    const view = dashboardCardView(
      partOf({
        state: 'output-available',
        input: {
          id: 'sales',
          title: 'Sales',
          filters: [{ id: 'region', label: 'Region', type: 'select' }],
          blocks: [
            { id: 'status_by_channel', type: 'bar', title: 'Order status by channel' },
            { id: 'dup', type: 'kpi', title: 'Revenue' },
            { id: 'dup', type: 'kpi', title: 'Forecast' },
          ],
        } as SaveDashboardPart['input'],
        output: {
          saved: false,
          errors: [
            { widget: 'status_by_channel', error: rawBinder },
            { widget: 'repeat_funnel', error: rawGrouping },
            { widget: 'dup', error: rawQuotedPeriod },
            {
              filter: 'region',
              error: 'Options query: Catalog Error: Table missing! Candidate bindings: a, b',
            },
            {
              error: "a value can't be above 100 and below 50; put the lower bound in above",
            },
          ],
        } as SaveDashboardPart['output'],
      }),
      true,
    )
    expect(view).toMatchObject({
      tone: 'refused',
      label: 'Needs fixes',
      errors: [
        {
          target: { kind: 'label', text: 'Order status by channel' },
          summary:
            'Column "status" must appear in the GROUP BY clause or must be part of an aggregate function',
          detail: rawBinder,
        },
        {
          target: { kind: 'code', text: 'repeat_funnel' },
          summary: 'Grouping column "step" (x) is not in rows',
          detail: rawGrouping,
        },
        {
          target: { kind: 'code', text: 'dup' },
          summary: 'Column "Avg. revenue" is not in the result',
          detail: rawQuotedPeriod,
        },
        {
          target: { kind: 'label', text: 'Region' },
          summary: 'Options query: Table missing',
        },
        {
          target: null,
          summary: "A value can't be above 100 and below 50",
        },
      ],
    })
  })

  test('shows Stopped when interrupted before completion and keeps full Failed warnings verbatim', () => {
    expect(dashboardCardView(partOf({ state: 'input-streaming' }), false)).toMatchObject({
      tone: 'stopped',
      label: 'Stopped',
    })
    const warning =
      'The user pressed stop before this tool call returned, so there is no result. It may still have taken effect; check before relying on it.'
    expect(dashboardCardView(partOf({ state: 'output-error', errorText: warning }), false)).toMatchObject({
      tone: 'failed',
      label: 'Failed',
      errorText: warning,
    })
  })

  test('handles malformed blocks (null entries or non-array) without throwing', () => {
    expect(
      dashboardCardView(
        partOf({
          state: 'output-error',
          input: { title: 'Broken', blocks: [null, { type: 'kpi', title: 'Rev' }] },
          errorText: 'Invalid input',
        }),
        false,
      ),
    ).toMatchObject({
      tone: 'failed',
      title: 'Broken',
      widgets: ['Rev'],
      errorText: 'Invalid input',
    })
    expect(
      dashboardCardView(
        partOf({
          state: 'output-error',
          input: { title: 'Broken', blocks: { notAnArray: true } },
          errorText: 'Invalid input',
        }),
        false,
      ),
    ).toMatchObject({
      tone: 'failed',
      title: 'Broken',
      widgets: [],
      summary: null,
      errorText: 'Invalid input',
    })
  })

  test('appends slowest widget timing delta and surfaces lint suggestions on saved dashboards', () => {
    const view = dashboardCardView(
      partOf({
        state: 'output-available',
        input: {
          id: 'orders_overview',
          title: 'Orders Overview',
          filters: [{ id: 'period', label: 'Ordered', type: 'date_range' }],
          blocks: [{ id: 'country_scorecard', type: 'table', title: 'Country scorecard' }],
        } as SaveDashboardPart['input'],
        output: {
          saved: true,
          dashboard: 'orders_overview',
          blocks: 1,
          liveValues: [],
          unresolved: [],
          valueChanges: {
            changed: [],
            failingModels: [],
            notListed: 0,
            unchanged: 1,
            stillFailing: 0,
            added: 0,
            removed: 0,
            othersMoved: { widgets: 0, causes: [] },
          },
          cost: {
            models: [],
            widgets: {
              slowest: [
                {
                  dashboard: { id: 'orders_overview', title: 'Orders Overview' },
                  widget: { id: 'country_scorecard', title: 'Country scorecard' },
                  queryMs: 29,
                  earlierQueryMs: 57,
                },
              ],
              others: { count: 0, totalQueryMs: 0 },
            },
          },
          lintWarnings: [
            {
              code: 'unbounded-table',
              where: 'widget:country_scorecard',
              message: 'Table widget has no LIMIT.',
              fix: 'Add LIMIT 100.',
            },
          ],
        } as SaveDashboardPart['output'],
      }),
      false,
    )
    expect(view).toMatchObject({
      tone: 'saved',
      summary: '1 widget · 1 filter',
      timing: 'Slowest query · 57 ms → 29 ms',
      suggestions: [{ code: 'unbounded-table', where: 'widget:country_scorecard' }],
    })
  })
})
