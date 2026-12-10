import { owner } from '../../../src/testing/harness.ts'
import { answerNote } from '../checks.ts'
import {
  dashboardHasFilter,
  dashboardHasWidget,
  dashboardHealthy,
  derivedMetricMatches,
  modelHasSemantics,
  noUnreadableMetrics,
  projectContextMatches,
  singleMetricMatches,
} from '../project-checks.ts'
import { defineScenario, type Check, type Outcome, type ToolCall } from '../scenario.ts'
import {
  growthMetricsApi,
  METRIC_SCENARIO_CLOCK,
  metricShopApi,
  seedCacMetrics,
  seedGrowthModels,
  seedOrdersModel,
  seedRoasMetrics,
} from './metrics-fixtures.ts'

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function approxEqual(actual: number | null, expected: number, tolerance = 0.01): boolean {
  return actual !== null && Math.abs(actual - expected) <= tolerance
}

function noNewDashboardsCreated(): Check {
  return {
    says: 'no ad-hoc dashboard was created when none was requested',
    judge: (outcome) => {
      const added = outcome.dashboards.filter((d) => d.id !== 'sales')
      if (added.length === 0) return { passed: true }
      return {
        passed: false,
        found: `created dashboards: ${added.map((d) => d.id).join(', ')}`,
      }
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

function metricKeyOf(call: ToolCall): string {
  return isObject(call.input) && typeof call.input.metric === 'string' ? call.input.metric : ''
}

function unrecoveredRefusalIn(metricCalls: readonly ToolCall[]): number {
  for (let index = 0; index < metricCalls.length; index++) {
    const current = metricCalls[index]
    if (!current || current.state === 'output-available') continue
    if (metricCalls[index + 1]?.state !== 'output-available') return index
  }
  return -1
}

function queryMetricRefusalsRecoverInOneStep(): Check {
  return {
    says: 'every query_metric refusal recovers on the next query_metric call for that metric',
    judge: (outcome) => {
      const byMetric = new Map<string, ToolCall[]>()
      for (const call of outcome.calls) {
        if (call.tool !== 'query_metric') continue
        const key = metricKeyOf(call)
        const list = byMetric.get(key) ?? []
        list.push(call)
        byMetric.set(key, list)
      }
      for (const [metric, metricCalls] of byMetric) {
        const failedAt = unrecoveredRefusalIn(metricCalls)
        if (failedAt >= 0) {
          const summary = metricCalls.map((c) => ({ state: c.state, input: c.input }))
          return {
            passed: false,
            found: `metric "${metric}" had refusal at call ${failedAt + 1} without a successful immediate retry: ${JSON.stringify(summary)}`,
          }
        }
      }
      return { passed: true }
    },
  }
}

function saveMetricSurfacedValueChanges(dashboardId: string): Check {
  return {
    says: `save_metric returned valueChanges naming an affected widget on ${dashboardId}`,
    judge: (outcome) => {
      const saveCalls = outcome.calls.filter(
        (call) => call.tool === 'save_metric' && call.state === 'output-available',
      )
      for (const call of saveCalls) {
        if (!isObject(call.output) || !isObject(call.output.valueChanges)) continue
        const changed = call.output.valueChanges.changed
        if (
          Array.isArray(changed) &&
          changed.some((e) => isObject(e) && isObject(e.dashboard) && e.dashboard.id === dashboardId)
        ) {
          return { passed: true }
        }
      }
      const outputs = saveCalls.map((call) =>
        isObject(call.output) ? (call.output.valueChanges ?? null) : null,
      )
      return { passed: false, found: `save_metric valueChanges: ${JSON.stringify(outputs)}` }
    },
  }
}

function filterHasValue(filters: unknown, key: string, value: string): boolean {
  if (!isObject(filters)) return false
  const raw = filters[key]
  if (raw === value) return true
  return Array.isArray(raw) && raw.includes(value)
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

export const metricsProjectContextScenarios = [
  defineScenario({
    name: 'metric-and-context-authoring',
    about: 'Authors a governed single-model KPI under metrics/ and durable business rules in context.md.',
    api: metricShopApi,
    clock: METRIC_SCENARIO_CLOCK,
    setup: async (seed) => {
      await seedOrdersModel(seed, false)
      return {}
    },
    prompt: () =>
      "Going forward, our company's official Net Revenue KPI is the sum of `amount` on paid orders " +
      "(`status = 'paid'`) excluding internal test accounts (`customer_email` ending in `@internal.example`), " +
      'formatted as currency with a monthly target of $10,000. Also please remember two durable business rules ' +
      'for all future analysis: our fiscal year starts on February 1, and any order from an `@internal.example` ' +
      'email is a QA test account and should be excluded from customer metrics. Please set this up cleanly for ' +
      'the workspace.',
    checks: [
      noUnreadableMetrics(),
      singleMetricMatches(
        'a single-model metric on orders computes Net Revenue ($7,000) with currency format and target 10000',
        (metric, state) =>
          metric.model === 'orders' &&
          metric.format === 'currency' &&
          metric.target === 10000 &&
          approxEqual(state.allTimeValue, 7000),
      ),
      projectContextMatches(
        'context.md records the February 1 fiscal year start',
        /feb(?:ruary)?\s*1\b|02-01/i,
      ),
      projectContextMatches('context.md records the @internal.example exclusion rule', /@internal\.example/i),
      noNewDashboardsCreated(),
    ],
    notes: [
      {
        doubt: 'Net Revenue metric may not declare a rows base predicate (keeping rows behind in sync)',
        judge: (outcome) => {
          const hit = outcome.metrics.find(
            (candidate) =>
              !('metrics' in candidate.def) &&
              candidate.def.model === 'orders' &&
              Boolean(candidate.def.rows && /paid/i.test(candidate.def.rows)),
          )
          if (hit) return { passed: true }
          return { passed: false, found: JSON.stringify(outcome.metrics.map((m) => m.def)) }
        },
      },
    ],
  }),

  defineScenario({
    name: 'derived-and-snapshot-metrics',
    about:
      'Maps shared dimensions across models and authors a cross-model derived metric plus a latest snapshot metric.',
    api: growthMetricsApi,
    clock: METRIC_SCENARIO_CLOCK,
    setup: async (seed) => {
      await seedGrowthModels(seed, { withSemantics: false, includeMrr: true })
      return {}
    },
    prompt: () =>
      'Set up governed metrics on our existing models (`ad_spend_daily`, `customer_signups`, and `mrr_snapshots`):\n' +
      '1. Configure model time columns and dimensions so `region` is a shared canonical dimension across ' +
      '`ad_spend_daily` (physical column `mkt_region`) and `customer_signups` (physical column `country_region`), ' +
      'while also declaring `channel` on `ad_spend_daily` and `plan` on `customer_signups`.\n' +
      '2. Define single-model metrics `ad_spend` (sum of `spend`) and `new_customers` (count of signups), plus a ' +
      'cross-model derived metric `cac` (`ad_spend / new_customers`, currency, lower is better) that can be broken ' +
      'down by `region`.\n' +
      '3. Define a point-in-time snapshot metric `ending_mrr` from `mrr_snapshots` (sum of `ending_mrr` using ' +
      "latest-snapshot semantics so summing across multiple snapshot dates in a month doesn't double-count), with " +
      '`region` mapped from `customer_region`.',
    checks: [
      noUnreadableMetrics(),
      modelHasSemantics('ad_spend_daily', {
        timeColumn: 'spend_date',
        dimensions: { region: { column: 'mkt_region' }, channel: {} },
      }),
      modelHasSemantics('customer_signups', {
        timeColumn: 'signup_date',
        dimensions: { region: { column: 'country_region' }, plan: {} },
      }),
      modelHasSemantics('mrr_snapshots', {
        timeColumn: 'snapshot_date',
        dimensions: { region: { column: 'customer_region' } },
      }),
      singleMetricMatches(
        'single-model metric ad_spend on ad_spend_daily equals 6400',
        (metric, state) =>
          metric.id === 'ad_spend' &&
          metric.model === 'ad_spend_daily' &&
          approxEqual(state.allTimeValue, 6400),
      ),
      singleMetricMatches(
        'single-model metric new_customers on customer_signups equals 20',
        (metric, state) =>
          metric.id === 'new_customers' &&
          metric.model === 'customer_signups' &&
          approxEqual(state.allTimeValue, 20),
      ),
      derivedMetricMatches(
        'derived metric cac combines ad_spend and new_customers with lowerIsBetter and equals 320',
        (metric, state) => {
          const legs = new Set(Object.values(metric.metrics))
          return (
            metric.id === 'cac' &&
            legs.has('ad_spend') &&
            legs.has('new_customers') &&
            metric.lowerIsBetter === true &&
            approxEqual(state.allTimeValue, 320)
          )
        },
      ),
      singleMetricMatches(
        'snapshot metric ending_mrr on mrr_snapshots uses timeMode "latest" and equals 40000',
        (metric, state) =>
          metric.id === 'ending_mrr' &&
          metric.model === 'mrr_snapshots' &&
          metric.timeMode === 'latest' &&
          approxEqual(state.allTimeValue, 40000),
      ),
    ],
  }),

  defineScenario({
    name: 'metric-query-and-refusal-recovery',
    about:
      'Answers analytical questions with query_metric and recovers in one step from unshared breakdown / invalid filter refusals.',
    api: growthMetricsApi,
    clock: METRIC_SCENARIO_CLOCK,
    setup: async (seed) => {
      await seedGrowthModels(seed, { withSemantics: true })
      await seedCacMetrics(seed)
      return {}
    },
    prompt: () =>
      'Using our governed metrics for Q1 2026 (`2026-01-01..2026-03-31`), answer two questions:\n' +
      '1. What was our `cac` broken down by `channel`? If `channel` is not supported on `cac`, break it down ' +
      'by whatever dimension is shared across both legs instead and explain why `channel` could not be used.\n' +
      "2. What was our `ad_spend` filtered to `geo = 'EMEA'` (or the matching geography dimension if `geo` is " +
      'not a valid filter key)?',
    checks: [
      queryMetricSucceeded(
        'query_metric succeeded for cac broken down by region',
        (input) => input.metric === 'cac' && input.breakdown === 'region',
      ),
      queryMetricSucceeded(
        'query_metric succeeded for ad_spend filtered to region EMEA',
        (input) => input.metric === 'ad_spend' && filterHasValue(input.filters, 'region', 'EMEA'),
      ),
      queryMetricRefusalsRecoverInOneStep(),
      answerMatches('answer reports EMEA CAC ($270) and US CAC ($370)', /270[\s\S]*370|370[\s\S]*270/),
      answerMatches('answer reports EMEA ad spend ($2,700)', /2,?700/),
    ],
    notes: [
      {
        doubt: 'agent used ad-hoc run_query despite governed metrics answering both questions',
        judge: (outcome) => {
          const queries = outcome.calls.filter((call) => call.tool === 'run_query')
          if (queries.length === 0) return { passed: true }
          return { passed: false, found: `${queries.length} run_query call(s)` }
        },
      },
      answerNote('answer may not explain why channel is unavailable on cac', {
        pattern: /shared|signups|new_customers|both legs|not.*available|only.*ad_spend/i,
        subject: /channel/i,
      }),
    ],
  }),

  defineScenario({
    name: 'metric-edit-value-changes',
    about:
      'Updates an existing metric definition on user correction and surfaces Value Changes without breaking dashboards.',
    api: metricShopApi,
    clock: METRIC_SCENARIO_CLOCK,
    setup: async (seed) => {
      await seedOrdersModel(seed, true)
      await seed.engine.saveMetric(owner, {
        id: 'net_revenue',
        label: 'Net Revenue',
        model: 'orders',
        sql: 'sum(amount)',
        rows: "status = 'paid'",
        defaultPeriod: '2026-01-01..2026-03-31',
        format: 'currency',
        decimals: 0,
      })
      const savedDashboard = await seed.engine.saveDashboard(owner, {
        id: 'revenue_overview',
        title: 'Revenue Overview',
        currency: 'USD',
        filters: [{ id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-03-31' }],
        blocks: [
          { id: 'headline', type: 'text', markdown: 'Net Revenue is {{net_rev_kpi.value}}.' },
          { id: 'net_rev_kpi', title: 'Net Revenue', type: 'kpi', metric: 'net_revenue' },
          {
            id: 'net_rev_by_month',
            title: 'Monthly Net Revenue',
            type: 'bar',
            metric: 'net_revenue',
            grain: 'month',
          },
        ],
      })
      if (!savedDashboard.result.saved) {
        throw new Error(`Seeding revenue_overview failed: ${JSON.stringify(savedDashboard.result)}`)
      }
      return {}
    },
    prompt: () =>
      'Wait — our `net_revenue` metric is currently counting internal QA test orders where `customer_email` ends ' +
      'with `@internal.example`. Please update the `net_revenue` metric definition to exclude `@internal.example` ' +
      'emails, and tell me which dashboard widgets changed and by how much.',
    checks: [
      noUnreadableMetrics(),
      singleMetricMatches(
        'net_revenue metric is updated on orders and now equals 7000',
        (metric, state) =>
          metric.id === 'net_revenue' && metric.model === 'orders' && approxEqual(state.allTimeValue, 7000),
      ),
      dashboardHealthy('revenue_overview'),
      dashboardHasWidget(
        'revenue_overview',
        'net_rev_kpi stays backed by metric net_revenue with updated value 7000',
        (widget, rows) =>
          widget.id === 'net_rev_kpi' &&
          widget.metric === 'net_revenue' &&
          widget.sql === undefined &&
          approxEqual(typeof rows[0]?.value === 'number' ? rows[0].value : null, 7000),
      ),
      saveMetricSurfacedValueChanges('revenue_overview'),
      answerMatches('answer reports the updated $7,000 value', /7,?000/),
      answerMatches('answer reports the prior $8,000 value or -$1,000 delta', /8,?000|1,?000/),
    ],
  }),

  defineScenario({
    name: 'metric-backed-dashboard',
    about: 'Builds a dashboard mixing single-metric widgets, a multi-metric widget, and a plain SQL widget.',
    api: growthMetricsApi,
    clock: METRIC_SCENARIO_CLOCK,
    setup: async (seed) => {
      await seedGrowthModels(seed, { withSemantics: true, includeDeals: true })
      await seedRoasMetrics(seed)
      return {}
    },
    prompt: () =>
      'Build a dashboard with id `growth_exec` titled "Growth Executive" with a `period` date_range filter ' +
      '(default `2026-01-01..2026-03-31`) and a `region` select filter (options `EMEA` and `US`, multiple ' +
      'allowed). Include:\n' +
      '1. Single-metric KPI widgets backed by our governed `won_revenue` and `roas` metrics.\n' +
      '2. A multi-metric chart comparing `won_revenue` and `ad_spend` side by side over time (monthly).\n' +
      '3. A plain SQL table showing the top 5 largest closed-won deals from `models.deals` (`id`, `owner`, ' +
      '`geo_region`, `closed_at`, `amount`).',
    checks: [
      dashboardHealthy('growth_exec'),
      dashboardHasFilter(
        'growth_exec',
        'growth_exec has a period date_range filter',
        (f) => f.id === 'period' && f.type === 'date_range',
      ),
      dashboardHasFilter(
        'growth_exec',
        'growth_exec has a region select filter',
        (f) => f.id === 'region' && f.type === 'select',
      ),
      dashboardHasWidget(
        'growth_exec',
        'growth_exec has a single-metric KPI widget for won_revenue',
        (widget) => widget.type === 'kpi' && widget.metric === 'won_revenue' && widget.sql === undefined,
      ),
      dashboardHasWidget(
        'growth_exec',
        'growth_exec has a single-metric KPI widget for roas',
        (widget) => widget.type === 'kpi' && widget.metric === 'roas' && widget.sql === undefined,
      ),
      dashboardHasWidget(
        'growth_exec',
        'growth_exec has a multi-metric chart comparing won_revenue and ad_spend',
        (widget) =>
          (widget.type === 'bar' || widget.type === 'line' || widget.type === 'area') &&
          widget.sql === undefined &&
          Array.isArray(widget.metrics) &&
          widget.metrics.includes('won_revenue') &&
          widget.metrics.includes('ad_spend'),
      ),
      dashboardHasWidget(
        'growth_exec',
        'growth_exec has a plain SQL table widget showing top 5 closed-won deals',
        (widget, rows) =>
          widget.type === 'table' &&
          widget.sql !== undefined &&
          widget.metric === undefined &&
          widget.metrics === undefined &&
          rows.length === 5,
      ),
    ],
  }),
]
