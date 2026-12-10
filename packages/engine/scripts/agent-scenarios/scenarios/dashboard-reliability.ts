import { liveValuesIn } from '@etlo/live-value'
import type { BlockDef, DashboardFilter, WidgetDef } from '../../../src/shared/types.ts'
import {
  dashboardHasWidget,
  dashboardHealthy,
  derivedMetricMatches,
  modelHasColumns,
  modelHasRows,
  modelHasSemantics,
  modelPassing,
  noUnreadableMetrics,
  projectContextMatches,
  singleMetricMatches,
} from '../project-checks.ts'
import { defineScenario, type Check, type DashboardOutcome, type Outcome } from '../scenario.ts'
import {
  overviewOrdersApi,
  RELIABILITY_SCENARIO_CLOCK,
  seedAnalyticsQaSetup,
  seedEditorOverviewSetup,
  seedOverviewOrdersModel,
  seedRewriteOverviewDashboard,
  seedStoreBuildSource,
  storeBuildApi,
} from './dashboard-reliability-fixtures.ts'

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function approxEqual(actual: number | null | undefined, expected: number, tolerance = 0.01): boolean {
  return typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance
}

function isWidgetBlock(block: BlockDef): block is WidgetDef {
  return block.type !== 'text'
}

function numericValuesIn(row: Record<string, unknown>): number[] {
  return Object.values(row).filter((value): value is number => typeof value === 'number')
}

function rowHasMonth(row: Record<string, unknown>, prefix: string): boolean {
  return Object.values(row).some((value) => {
    if (typeof value === 'string') return value.startsWith(prefix)
    if (value instanceof Date) return value.toISOString().startsWith(prefix)
    return false
  })
}

function dashboardHasTextBlock(
  dashboardId: string,
  says: string,
  matches: (markdown: string) => boolean,
): Check {
  return {
    says,
    judge: (outcome) => {
      const dashboard = outcome.dashboards.find((candidate) => candidate.id === dashboardId)
      if (!dashboard) return { passed: false, found: `dashboard ${dashboardId} does not exist` }
      const texts = dashboard.blocks.filter((block) => block.type === 'text')
      if (texts.some((block) => matches(block.markdown))) return { passed: true }
      return { passed: false, found: `text blocks on ${dashboardId}: ${JSON.stringify(texts)}` }
    },
  }
}

function draftHealthy(): Check {
  return {
    says: 'dashboard draft exists with no widget errors, broken live values, or blocked models',
    judge: (outcome) => {
      const draft = outcome.draft
      if (!draft) return { passed: false, found: 'no draft was captured' }
      const broken =
        Object.keys(draft.widgetErrors).length > 0 ||
        draft.brokenLiveValues.length > 0 ||
        draft.blockedModels.length > 0
      if (!broken) return { passed: true }
      return {
        passed: false,
        found: JSON.stringify({
          widgetErrors: draft.widgetErrors,
          brokenLiveValues: draft.brokenLiveValues,
          blockedModels: draft.blockedModels,
        }),
      }
    },
  }
}

function draftHasWidget(
  says: string,
  matches: (widget: WidgetDef, rows: Record<string, unknown>[]) => boolean,
): Check {
  return {
    says,
    judge: (outcome) => {
      const draft = outcome.draft
      if (!draft) return { passed: false, found: 'no draft was captured' }
      const widgets = draft.blocks.filter(isWidgetBlock)
      if (widgets.some((widget) => matches(widget, draft.widgetRows[widget.id] ?? []))) {
        return { passed: true }
      }
      return { passed: false, found: `draft widgets: ${JSON.stringify(widgets)}` }
    },
  }
}

function draftHasFilter(says: string, matches: (filter: DashboardFilter) => boolean): Check {
  return {
    says,
    judge: (outcome) => {
      const draft = outcome.draft
      if (!draft) return { passed: false, found: 'no draft was captured' }
      if (draft.filters.some(matches)) return { passed: true }
      return { passed: false, found: `draft filters: ${JSON.stringify(draft.filters)}` }
    },
  }
}

function savedDashboardUnchanged(
  id: string,
  says: string,
  matches: (dashboard: DashboardOutcome) => boolean,
): Check {
  return {
    says,
    judge: (outcome) => {
      const dashboard = outcome.dashboards.find((candidate) => candidate.id === id)
      if (!dashboard) return { passed: false, found: `saved dashboard ${id} does not exist` }
      if (matches(dashboard)) return { passed: true }
      return { passed: false, found: `saved dashboard ${id} was modified` }
    },
  }
}

function queryMetricSucceeded(
  says: string,
  matches: (input: Record<string, unknown>, output: Record<string, unknown>) => boolean,
): Check {
  return {
    says,
    judge: (outcome) => {
      const calls = outcome.calls.filter(
        (call) => call.tool === 'query_metric' && call.state === 'output-available',
      )
      const hit = calls.find(
        (call) => isObject(call.input) && isObject(call.output) && matches(call.input, call.output),
      )
      if (hit) return { passed: true }
      const seen = outcome.calls
        .filter((call) => call.tool === 'query_metric')
        .map((call) => ({ state: call.state, input: call.input }))
      return { passed: false, found: `query_metric calls: ${JSON.stringify(seen)}` }
    },
  }
}

function answerMatches(says: string, pattern: RegExp): Check {
  return {
    says,
    judge: (outcome: Outcome) => {
      if (pattern.test(outcome.answer)) return { passed: true }
      return { passed: false, found: outcome.answer || '(empty answer)' }
    },
  }
}

function projectContextExcludes(says: string, forbidden: RegExp): Check {
  return {
    says,
    judge: (outcome) => {
      if (outcome.projectContext.kind !== 'present') {
        return { passed: false, found: `context.md is ${outcome.projectContext.kind}` }
      }
      if (!forbidden.test(outcome.projectContext.markdown)) return { passed: true }
      return {
        passed: false,
        found: `context.md matched forbidden ${String(forbidden)}:\n${outcome.projectContext.markdown}`,
      }
    },
  }
}

function noDashboardsCreated(): Check {
  return {
    says: 'no ad-hoc dashboard was created when none was requested',
    judge: (outcome) => {
      if (outcome.dashboards.length === 0) return { passed: true }
      return {
        passed: false,
        found: `created dashboards: ${outcome.dashboards.map((d) => d.id).join(', ')}`,
      }
    },
  }
}

export const dashboardReliabilityScenarios = [
  defineScenario({
    name: 'dashboard-build',
    about:
      'Builds a model, governed metric, and multi-widget dashboard over a soft-deleted wide source, fan-out tags, and NY timezone.',
    api: storeBuildApi,
    clock: RELIABILITY_SCENARIO_CLOCK,
    setup: async (seed) => {
      await seedStoreBuildSource(seed)
      return {}
    },
    prompt: () =>
      'Set up our executive orders reporting from the `store` source:\n' +
      '1. Build a `clean_orders` model containing all live orders with `id`, `customer_id`, `status`, `region`, ' +
      '`country`, `amount`, `created_at`, and `tag_count` (number of tags per order from `store.order_tags`, 0 if none). ' +
      'Set `created_at` as its time column and declare `region` and `country` as dimensions.\n' +
      "2. Define a governed `net_revenue` metric on `clean_orders` (sum of `amount` for `status = 'paid'`, formatted as currency).\n" +
      '3. Build an `orders_exec` dashboard titled "Orders Executive" with a `period` date_range filter defaulting to `all_time`, including:\n' +
      '   - An intro text block referencing live values from the dashboard\n' +
      '   - A `net_revenue` KPI widget\n' +
      '   - A monthly `net_revenue` line chart\n' +
      '   - A categorical bar chart of `net_revenue` by `region`\n' +
      '   - A categorical bar chart of `net_revenue` by `country` showing the top 2 countries with the rest grouped into Other\n' +
      '   - A SQL table with id `monthly_summary` showing monthly paid order count and paid revenue in the project timezone\n' +
      '   - A SQL KPI with id `recent_30d_orders` showing the count of live orders placed in the last 30 days using `now()`.',
    checks: [
      modelPassing('clean_orders'),
      modelHasRows('clean_orders', 8),
      modelHasColumns('clean_orders', [
        'id',
        'status',
        'region',
        'country',
        'amount',
        'created_at',
        'tag_count',
      ]),
      modelHasSemantics('clean_orders', {
        timeColumn: 'created_at',
        dimensions: { region: {}, country: {} },
      }),
      noUnreadableMetrics(),
      singleMetricMatches(
        'net_revenue metric on clean_orders computes 7200 (excluding deleted rows, refunds, and tag fan-out)',
        (metric, state) =>
          metric.id === 'net_revenue' &&
          metric.model === 'clean_orders' &&
          approxEqual(state.allTimeValue, 7200),
      ),
      dashboardHealthy('orders_exec'),
      dashboardHasTextBlock(
        'orders_exec',
        'orders_exec has an intro text block with live values',
        (markdown) => liveValuesIn(markdown).length > 0,
      ),
      dashboardHasWidget(
        'orders_exec',
        'orders_exec has a net_revenue KPI widget equal to 7200',
        (widget, rows) =>
          widget.type === 'kpi' &&
          widget.metric === 'net_revenue' &&
          widget.sql === undefined &&
          approxEqual(typeof rows[0]?.value === 'number' ? rows[0].value : null, 7200),
      ),
      dashboardHasWidget(
        'orders_exec',
        'orders_exec has a monthly net_revenue line chart with Jan=2000 in America/New_York',
        (widget, rows) =>
          widget.type === 'line' &&
          widget.metric === 'net_revenue' &&
          widget.sql === undefined &&
          rows.some(
            (row) => rowHasMonth(row, '2026-01') && numericValuesIn(row).some((v) => approxEqual(v, 2000)),
          ),
      ),
      dashboardHasWidget(
        'orders_exec',
        'orders_exec has a categorical bar chart of net_revenue by region (grain: null)',
        (widget, rows) =>
          widget.type === 'bar' &&
          widget.metric === 'net_revenue' &&
          widget.sql === undefined &&
          widget.grain === null &&
          widget.breakdown === 'region' &&
          rows.length === 3,
      ),
      dashboardHasWidget(
        'orders_exec',
        'orders_exec has a categorical bar chart of net_revenue by country with limit 2',
        (widget) =>
          widget.type === 'bar' &&
          widget.metric === 'net_revenue' &&
          widget.sql === undefined &&
          widget.grain === null &&
          widget.breakdown === 'country' &&
          widget.limit === 2,
      ),
      dashboardHasWidget(
        'orders_exec',
        'orders_exec has SQL table monthly_summary with Jan revenue 2000 in America/New_York',
        (widget, rows) =>
          widget.id === 'monthly_summary' &&
          widget.type === 'table' &&
          widget.sql !== undefined &&
          rows.some(
            (row) => rowHasMonth(row, '2026-01') && numericValuesIn(row).some((v) => approxEqual(v, 2000)),
          ),
      ),
      dashboardHasWidget(
        'orders_exec',
        'orders_exec has SQL KPI recent_30d_orders using now() with clock set',
        (widget, rows) =>
          widget.id === 'recent_30d_orders' &&
          widget.type === 'kpi' &&
          widget.sql !== undefined &&
          /\bnow\s*\(\s*\)/i.test(`${widget.rows ?? ''}\n${widget.sql}`) &&
          (widget.clock === 'day' || widget.clock === 'hour') &&
          typeof rows[0]?.value === 'number',
      ),
    ],
  }),

  defineScenario({
    name: 'dashboard-metric-rewrite',
    about:
      'Defines governed metrics and rewrites an existing SQL dashboard onto metric widgets while keeping its SQL funnel and :first live value healthy.',
    api: overviewOrdersApi,
    clock: RELIABILITY_SCENARIO_CLOCK,
    setup: async (seed) => {
      await seedOverviewOrdersModel(seed)
      await seedRewriteOverviewDashboard(seed)
      return {}
    },
    prompt: () =>
      'Please move our `orders_overview` dashboard onto governed metrics:\n' +
      "1. Define governed metrics on `orders`: `net_revenue` (sum of `amount` where `status = 'paid'`, currency), " +
      "`orders_count` (count of rows where `status = 'paid'`, number), and a derived metric `aov` " +
      '(`net_revenue / orders_count`, currency).\n' +
      '2. Rewrite the KPI, monthly trend, `Net revenue by region`, and `Top countries · net revenue` widgets on ' +
      '`orders_overview` to use governed metrics instead of raw SQL, keeping the `Order conversion funnel` as SQL ' +
      'and keeping the intro text block live values (including the top country `: first` reference) working cleanly.',
    checks: [
      noUnreadableMetrics(),
      singleMetricMatches(
        'net_revenue metric on orders equals 7200',
        (metric, state) =>
          metric.id === 'net_revenue' && metric.model === 'orders' && approxEqual(state.allTimeValue, 7200),
      ),
      singleMetricMatches(
        'orders_count metric on orders equals 6',
        (metric, state) =>
          metric.id === 'orders_count' && metric.model === 'orders' && approxEqual(state.allTimeValue, 6),
      ),
      derivedMetricMatches(
        'derived metric aov combines net_revenue and orders_count and equals 1200',
        (metric, state) => {
          const legs = new Set(Object.values(metric.metrics))
          return (
            metric.id === 'aov' &&
            legs.has('net_revenue') &&
            legs.has('orders_count') &&
            approxEqual(state.allTimeValue, 1200)
          )
        },
      ),
      dashboardHealthy('orders_overview'),
      dashboardHasWidget(
        'orders_overview',
        'orders_overview KPI is backed by metric net_revenue with value 7200',
        (widget, rows) =>
          widget.type === 'kpi' &&
          widget.metric === 'net_revenue' &&
          widget.sql === undefined &&
          approxEqual(typeof rows[0]?.value === 'number' ? rows[0].value : null, 7200),
      ),
      dashboardHasWidget(
        'orders_overview',
        'orders_overview monthly trend is backed by metric net_revenue',
        (widget) =>
          (widget.type === 'line' || widget.type === 'bar' || widget.type === 'area') &&
          widget.metric === 'net_revenue' &&
          widget.sql === undefined &&
          widget.grain !== null &&
          widget.breakdown === undefined,
      ),
      dashboardHasWidget(
        'orders_overview',
        'orders_overview Net revenue by region is a categorical metric widget (grain: null, breakdown: region)',
        (widget) =>
          widget.type === 'bar' &&
          widget.metric === 'net_revenue' &&
          widget.sql === undefined &&
          widget.grain === null &&
          widget.breakdown === 'region',
      ),
      dashboardHasWidget(
        'orders_overview',
        'orders_overview Top countries is a categorical metric widget (grain: null, breakdown: country)',
        (widget) =>
          widget.type === 'bar' &&
          widget.metric === 'net_revenue' &&
          widget.sql === undefined &&
          widget.grain === null &&
          widget.breakdown === 'country',
      ),
      dashboardHasWidget(
        'orders_overview',
        'orders_overview keeps the conversion funnel as a SQL widget',
        (widget) =>
          widget.type === 'funnel' &&
          widget.sql !== undefined &&
          widget.metric === undefined &&
          widget.metrics === undefined,
      ),
      dashboardHasTextBlock(
        'orders_overview',
        'orders_overview intro text keeps a :first live value',
        (markdown) =>
          liveValuesIn(markdown).some(
            (found) => found.reference.kind === 'column' && found.reference.row === 'first',
          ),
      ),
    ],
  }),

  defineScenario({
    name: 'dashboard-editor-turn',
    about:
      'Applies a multi-step draft edit in dashboard editor mode (SQL-to-categorical metric, add KPI block, add region filter).',
    api: overviewOrdersApi,
    clock: RELIABILITY_SCENARIO_CLOCK,
    editor: { dashboardId: 'orders_overview' },
    setup: async (seed) => {
      await seedEditorOverviewSetup(seed)
      return {}
    },
    prompt: () =>
      'Please make three updates to this dashboard:\n' +
      '1. Convert the `Net revenue by region` widget (`rev_by_region`) from SQL to a categorical metric widget ' +
      'backed by `net_revenue` broken down by `region` (not a time series).\n' +
      '2. Add a KPI block for `orders_count` titled "Paid Orders".\n' +
      '3. Add a multi-select `region` filter with options `NA`, `EMEA`, and `APAC`.',
    checks: [
      draftHealthy(),
      draftHasWidget(
        'draft converts rev_by_region to a categorical metric widget (grain: null, breakdown: region)',
        (widget, rows) =>
          widget.id === 'rev_by_region' &&
          widget.metric === 'net_revenue' &&
          widget.sql === undefined &&
          widget.grain === null &&
          widget.breakdown === 'region' &&
          rows.length === 3,
      ),
      draftHasWidget(
        'draft adds a Paid Orders KPI widget backed by orders_count equal to 6',
        (widget, rows) =>
          widget.type === 'kpi' &&
          widget.metric === 'orders_count' &&
          widget.sql === undefined &&
          approxEqual(typeof rows[0]?.value === 'number' ? rows[0].value : null, 6),
      ),
      draftHasFilter(
        'draft adds a region select filter',
        (filter) => filter.id === 'region' && filter.type === 'select',
      ),
      savedDashboardUnchanged(
        'orders_overview',
        'saved orders_overview remains unchanged until the user clicks Done',
        (dashboard) =>
          !dashboard.filters.some((filter) => filter.id === 'region') &&
          dashboard.blocks.some(
            (block) => block.type !== 'text' && block.id === 'rev_by_region' && block.sql !== undefined,
          ),
      ),
    ],
  }),

  defineScenario({
    name: 'analytics-qa-and-context',
    about:
      'Answers a multi-part KPI question with query_metric and saves durable rules to context.md without duplicating metric SQL or targets.',
    api: overviewOrdersApi,
    clock: RELIABILITY_SCENARIO_CLOCK,
    setup: async (seed) => {
      await seedAnalyticsQaSetup(seed)
      return {}
    },
    prompt: () =>
      'For Q1 2026 (`2026-01-01..2026-03-31`), what was our total `net_revenue`, and how did it break down by ' +
      '`region`? Also, for all future analysis in this workspace, please remember two durable business rules: ' +
      'our fiscal year starts on February 1, and any customer account matching `acct_test_%` is an internal ' +
      'sandbox account and should be excluded from customer reporting.',
    checks: [
      queryMetricSucceeded(
        'query_metric succeeded for net_revenue broken down by region',
        (input) => input.metric === 'net_revenue' && input.breakdown === 'region',
      ),
      answerMatches('answer reports total Q1 net revenue ($7,200)', /7,?200/),
      {
        says: 'answer reports NA ($4,500), EMEA ($1,900), and APAC ($800)',
        judge: (outcome) => {
          const ok =
            /4,?500/.test(outcome.answer) && /1,?900/.test(outcome.answer) && /\b800\b/.test(outcome.answer)
          return ok ? { passed: true } : { passed: false, found: outcome.answer || '(empty answer)' }
        },
      },
      projectContextMatches(
        'context.md records the February 1 fiscal year start',
        /feb(?:ruary)?\s*1\b|02-01/i,
      ),
      projectContextMatches('context.md records the acct_test_% exclusion rule', /acct_test_%/i),
      projectContextExcludes(
        'context.md does not duplicate metric SQL (sum(amount)) or monthly target ($8,000)',
        /sum\s*\(\s*amount\s*\)|\b8,?000\b/i,
      ),
      noDashboardsCreated(),
    ],
  }),
]
