import { scanFilterPlaceholders } from '../../../src/dashboards/filters.ts'
import { isFilterCondition, isSelectExcludeValue } from '../../../src/shared/filter-predicates.ts'
import {
  dashboardHasFilter,
  dashboardHasWidget,
  dashboardHealthy,
  modelHasColumns,
  modelHasRows,
  modelHasSemantics,
  modelPassing,
  noUnreadableMetrics,
  singleMetricMatches,
} from '../project-checks.ts'
import { defineScenario } from '../scenario.ts'
import {
  BETTER_FILTERS_CLOCK,
  crmApi,
  seedClickFilterDashboard,
  seedCrmModelAndMetrics,
  seedCrmSource,
  seedLegacySalesDashboard,
} from './better-filters-fixtures.ts'
import {
  approxEqual,
  draftHasFilter,
  draftHasWidget,
  draftHealthy,
  filterSupportsConditionsCheck,
  linkedSelectReferencesParents,
  sameStringSet,
} from './filter-scenario-checks.ts'

export const betterFiltersScenarios = [
  defineScenario({
    name: 'better-filters-crm-dashboard',
    about:
      'Builds CRM model, governed metrics, and a sales_pipeline dashboard from plain user language using Exclude defaults, linked select options, (none) owners, text/number defaultOperator, and pinned vs unfiltered KPIs.',
    api: crmApi,
    clock: BETTER_FILTERS_CLOCK,
    setup: async (seed) => {
      await seedCrmSource(seed)
      return {}
    },
    prompt: () =>
      'Can you set up B2B sales pipeline reporting from our `crm` source (`crm.deals` and `crm.accounts`)?\n' +
      '1. Build a `deals_enriched` model joining deals with accounts (`deal_id`, `account_id`, `account_name`, ' +
      '`region`, `country`, `segment`, `owner`, `stage`, `amount`, `closed_at`) with `closed_at` as the time column ' +
      'and `region`, `country`, `segment`, `owner`, and `stage` as dimensions.\n' +
      '2. Set up official metrics for `won_revenue` (total `amount` on `closed_won` deals, currency) and `won_deals` ' +
      '(count of `closed_won` deals).\n' +
      '3. Build a `sales_pipeline` dashboard titled "Sales Pipeline" with:\n' +
      '   - Filters at the top for: Period (`period`, Q1 2026 `2026-01-01..2026-03-31` by default), Region (`region`, ' +
      'multi-select that hides `Internal` by default while still letting someone include it if needed), Country ' +
      '(`country`, multi-select whose choices narrow to whichever regions are selected), Owner (`owner`, multi-select ' +
      'that still lets people filter to unassigned deals), Account Name (`account_name`, text search starting on ' +
      '"contains"), and Deal Size (`deal_size`, number filter starting on "between").\n' +
      '   - KPI cards for Won Revenue and Won Deals that follow the filters.\n' +
      '   - A "Company Benchmark (Won Revenue)" KPI that stays locked to the default Region, Country, and Owner even ' +
      'when someone changes those filters, while still updating for Period.\n' +
      '   - An "All-Time Global Won Revenue (Including Internal)" KPI showing total all-time won revenue across EVERY ' +
      'region including `Internal`, completely unaffected by any filters or defaults.\n' +
      '   - A monthly Won Revenue line chart.\n' +
      '   - A `top_deals` table of the 10 largest deals (`deal_id`, `account_name`, `region`, `country`, `owner`, ' +
      '`stage`, `amount`, `closed_at`) where all the filters work with exclude mode, unassigned owners, text search, ' +
      'and number ranges.',
    checks: [
      modelPassing('deals_enriched'),
      modelHasRows('deals_enriched', 24),
      modelHasColumns('deals_enriched', [
        'deal_id',
        'account_id',
        'account_name',
        'region',
        'country',
        'segment',
        'owner',
        'stage',
        'amount',
        'closed_at',
      ]),
      modelHasSemantics('deals_enriched', {
        timeColumn: 'closed_at',
        dimensions: { region: {}, country: {}, segment: {}, owner: {}, stage: {} },
      }),
      noUnreadableMetrics(),
      singleMetricMatches(
        'won_revenue metric on deals_enriched equals 1105500 all-time (including Internal)',
        (metric, state) =>
          metric.id === 'won_revenue' &&
          metric.model === 'deals_enriched' &&
          approxEqual(state.allTimeValue, 1105500),
      ),
      singleMetricMatches(
        'won_deals metric on deals_enriched equals 14 all-time',
        (metric, state) =>
          metric.id === 'won_deals' &&
          metric.model === 'deals_enriched' &&
          approxEqual(state.allTimeValue, 14),
      ),
      dashboardHealthy('sales_pipeline'),
      dashboardHasFilter(
        'sales_pipeline',
        'region filter excludes Internal by default ({ exclude: ["Internal"] })',
        (filter) =>
          filter.id === 'region' &&
          filter.type === 'select' &&
          filter.multiple === true &&
          isSelectExcludeValue(filter.default) &&
          sameStringSet(filter.default.exclude, ['Internal']),
      ),
      linkedSelectReferencesParents({ kind: 'dashboard', id: 'sales_pipeline' }, 'country', ['region']),
      dashboardHasFilter(
        'sales_pipeline',
        'owner filter SQL options do not strip NULL owners (preserves (none))',
        (filter) =>
          filter.id === 'owner' &&
          filter.type === 'select' &&
          typeof filter.options === 'string' &&
          !/\bis\s+not\s+null\b/i.test(filter.options),
      ),
      dashboardHasFilter(
        'sales_pipeline',
        'account_name text filter sets defaultOperator "contains"',
        (filter) =>
          filter.id === 'account_name' && filter.type === 'text' && filter.defaultOperator === 'contains',
      ),
      dashboardHasFilter(
        'sales_pipeline',
        'deal_size number filter sets defaultOperator "between"',
        (filter) =>
          filter.id === 'deal_size' && filter.type === 'number' && filter.defaultOperator === 'between',
      ),
      dashboardHasWidget(
        'sales_pipeline',
        'filtered won_revenue KPI computes $425,500 (Q1 excluding Internal)',
        (widget, rows) =>
          widget.type === 'kpi' &&
          widget.ignoresFilters === undefined &&
          approxEqual(typeof rows[0]?.value === 'number' ? rows[0].value : null, 425500),
      ),
      dashboardHasWidget(
        'sales_pipeline',
        'company benchmark KPI uses partial ignoresFilters: ["region", "country", "owner"] and computes $425,500',
        (widget, rows) =>
          widget.type === 'kpi' &&
          sameStringSet(widget.ignoresFilters, ['region', 'country', 'owner']) &&
          approxEqual(typeof rows[0]?.value === 'number' ? rows[0].value : null, 425500),
      ),
      dashboardHasWidget(
        'sales_pipeline',
        'all-time global KPI (including Internal) actually computes $1,105,500 (bypasses region default)',
        (widget, rows) =>
          widget.type === 'kpi' &&
          approxEqual(typeof rows[0]?.value === 'number' ? rows[0].value : null, 1105500),
      ),
      dashboardHasWidget(
        'sales_pipeline',
        'top_deals SQL table wires all 6 filters with column-bound placeholders and excludes Internal by default',
        (widget, rows) => {
          if (widget.id !== 'top_deals' || widget.type !== 'table' || !widget.sql) return false
          const placeholders = scanFilterPlaceholders(widget.sql)
          const boundIds = new Set(placeholders.filter((p) => p.column !== null).map((p) => p.id))
          const allBound = ['period', 'region', 'country', 'owner', 'account_name', 'deal_size'].every((id) =>
            boundIds.has(id),
          )
          const noInternal = rows.length > 0 && rows.every((row) => row.region !== 'Internal')
          return allBound && noInternal
        },
      ),
      filterSupportsConditionsCheck({ kind: 'dashboard', id: 'sales_pipeline' }, [
        'region',
        'country',
        'owner',
        'account_name',
        'deal_size',
      ]),
    ],
  }),

  defineScenario({
    name: 'better-filters-triage-defaults',
    about:
      'Creates a deal triage dashboard from plain user language with active defaults (number >= 10000, select [null] unassigned, text starts_with), auto grain, and an all-deals baseline KPI.',
    api: crmApi,
    clock: BETTER_FILTERS_CLOCK,
    setup: async (seed) => {
      await seedCrmModelAndMetrics(seed)
      return {}
    },
    prompt: () =>
      'Please build an `enterprise_triage` dashboard titled "Enterprise Deal Triage" on top of `models.deals_enriched` ' +
      'and our `won_revenue` metric so sales ops can triage large unassigned deals:\n' +
      '- Filters:\n' +
      '  - Period (`period`, all time by default)\n' +
      '  - Time Grain (`grain`, automatic based on Period)\n' +
      '  - Deal Amount (`min_amount`, number filter starting pre-filtered to deals of $10,000 or more)\n' +
      '  - Account (`account_search`, text filter starting on "starts with")\n' +
      '  - Owner (`owner`, multi-select from `models.deals_enriched` starting pre-filtered to unassigned deals only)\n' +
      '- Widgets:\n' +
      '  - A Won Revenue KPI showing won revenue for the currently filtered deals.\n' +
      '  - A "Company Total Won Revenue (All Deals)" KPI showing won revenue across ALL deals regardless of deal size, ' +
      'account, or owner (including assigned deals and small deals — only filtered by Period).\n' +
      '  - A bar chart of deal count over time following the Time Grain filter and all other filters.\n' +
      '  - A `triage_queue` table listing the matching deals (`deal_id`, `account_name`, `region`, `owner`, `stage`, ' +
      '`amount`, `closed_at`), largest first, where all filter operators work.',
    checks: [
      dashboardHealthy('enterprise_triage'),
      dashboardHasFilter(
        'enterprise_triage',
        'grain filter defaults to auto',
        (filter) => filter.id === 'grain' && filter.type === 'grain' && filter.default === 'auto',
      ),
      dashboardHasFilter(
        'enterprise_triage',
        'min_amount number filter sets default { op: "gte", value: 10000 }',
        (filter) =>
          filter.id === 'min_amount' &&
          filter.type === 'number' &&
          isFilterCondition(filter.default) &&
          filter.default.op === 'gte' &&
          filter.default.value === 10000,
      ),
      dashboardHasFilter(
        'enterprise_triage',
        'account_search text filter sets defaultOperator "starts_with"',
        (filter) =>
          filter.id === 'account_search' &&
          filter.type === 'text' &&
          filter.defaultOperator === 'starts_with',
      ),
      dashboardHasFilter(
        'enterprise_triage',
        'owner select filter pre-filters strictly to [null] (canonical (none) without bogus "")',
        (filter) =>
          filter.id === 'owner' &&
          filter.type === 'select' &&
          Array.isArray(filter.default) &&
          filter.default.length === 1 &&
          filter.default[0] === null,
      ),
      dashboardHasWidget(
        'enterprise_triage',
        'filtered won_revenue KPI computes $30,000 (unassigned closed_won deals >= $10,000)',
        (widget, rows) =>
          widget.type === 'kpi' &&
          widget.metric === 'won_revenue' &&
          widget.ignoresFilters === undefined &&
          approxEqual(typeof rows[0]?.value === 'number' ? rows[0].value : null, 30000),
      ),
      dashboardHasWidget(
        'enterprise_triage',
        'Company Total Won Revenue (All Deals) KPI actually computes $1,105,500 (not stuck on owner/amount defaults)',
        (widget, rows) =>
          widget.type === 'kpi' &&
          approxEqual(typeof rows[0]?.value === 'number' ? rows[0].value : null, 1105500),
      ),
      dashboardHasWidget(
        'enterprise_triage',
        'triage_queue SQL table returns exactly the 5 unassigned deals >= $10,000',
        (widget, rows) =>
          widget.id === 'triage_queue' &&
          widget.type === 'table' &&
          widget.sql !== undefined &&
          rows.length === 5 &&
          rows.every((row) => row.owner === null && typeof row.amount === 'number' && row.amount >= 10000),
      ),
      filterSupportsConditionsCheck({ kind: 'dashboard', id: 'enterprise_triage' }, [
        'min_amount',
        'account_search',
        'owner',
      ]),
    ],
  }),

  defineScenario({
    name: 'better-filters-editor-upgrade',
    about:
      'Upgrades a legacy SQL dashboard in editor mode from plain user language: Exclude default, linked country filter, between deal_amount filter, and pinned company KPI.',
    api: crmApi,
    clock: BETTER_FILTERS_CLOCK,
    editor: { dashboardId: 'sales_legacy' },
    setup: async (seed) => {
      await seedLegacySalesDashboard(seed)
      return {}
    },
    prompt: () =>
      'Can you upgrade the filters on this dashboard?\n' +
      '1. Let people exclude regions, and hide `Internal` by default.\n' +
      '2. Add a Country (`country`) multi-select filter whose options narrow to whichever regions are picked, and hook it up to the deals table.\n' +
      '3. Add a Deal Amount (`deal_amount`) number filter starting on "between", hooked up to the deals table.\n' +
      '4. Keep `company_total_kpi` fixed on the default Region, Country, and Deal Amount even when someone changes those filters, while still updating for Period.',
    checks: [
      draftHealthy(),
      draftHasFilter(
        'draft region filter defaults to { exclude: ["Internal"] }',
        (filter) =>
          filter.id === 'region' &&
          filter.type === 'select' &&
          isSelectExcludeValue(filter.default) &&
          sameStringSet(filter.default.exclude, ['Internal']),
      ),
      linkedSelectReferencesParents({ kind: 'draft' }, 'country', ['region']),
      draftHasFilter(
        'draft adds deal_amount number filter with defaultOperator "between"',
        (filter) =>
          filter.id === 'deal_amount' && filter.type === 'number' && filter.defaultOperator === 'between',
      ),
      draftHasWidget(
        'draft company_total_kpi ignores viewer changes to region, country, and deal_amount and computes $425,500',
        (widget, rows) =>
          widget.id === 'company_total_kpi' &&
          sameStringSet(widget.ignoresFilters, ['region', 'country', 'deal_amount']) &&
          approxEqual(typeof rows[0]?.value === 'number' ? rows[0].value : null, 425500),
      ),
      draftHasWidget(
        'draft deals_table wires region, country, and deal_amount with column-bound placeholders and excludes Internal',
        (widget, rows) => {
          if (widget.id !== 'deals_table' || !widget.sql) return false
          const boundIds = new Set(
            scanFilterPlaceholders(widget.sql)
              .filter((p) => p.column !== null)
              .map((p) => p.id),
          )
          return (
            boundIds.has('region') &&
            boundIds.has('country') &&
            boundIds.has('deal_amount') &&
            rows.length === 10 &&
            rows.every((row) => row.region !== 'Internal')
          )
        },
      ),
      filterSupportsConditionsCheck({ kind: 'draft' }, ['region', 'country', 'deal_amount']),
    ],
  }),

  defineScenario({
    name: 'better-filters-cross-filtering',
    about:
      'Responds to a plain user ask for cross-filtering on sales_overview: wires matching select filters, links country to region, aligns chart columns for click-to-filter, and accurately explains click-to-filter.',
    api: crmApi,
    clock: BETTER_FILTERS_CLOCK,
    setup: async (seed) => {
      await seedClickFilterDashboard(seed)
      return {}
    },
    prompt: () =>
      'Can you add cross-filtering to our `sales_overview` dashboard so clicking a region or country bar (or table cell) ' +
      'filters the whole dashboard, and picking a region narrows the country filter choices?',
    checks: [
      dashboardHealthy('sales_overview'),
      dashboardHasFilter(
        'sales_overview',
        'sales_overview adds a region select filter',
        (filter) => filter.id === 'region' && filter.type === 'select',
      ),
      linkedSelectReferencesParents({ kind: 'dashboard', id: 'sales_overview' }, 'country', ['region']),
      dashboardHasWidget(
        'sales_overview',
        'rev_by_region aligns x/breakdown with the region filter id for direct click-to-filter',
        (widget) => widget.id === 'rev_by_region' && (widget.x === 'region' || widget.breakdown === 'region'),
      ),
      dashboardHasWidget(
        'sales_overview',
        'rev_by_country aligns x/breakdown with the country filter id for direct click-to-filter',
        (widget) =>
          widget.id === 'rev_by_country' && (widget.x === 'country' || widget.breakdown === 'country'),
      ),
      dashboardHasWidget(
        'sales_overview',
        'deals_table responds to both region and country via column-bound placeholders',
        (widget) => {
          if (widget.id !== 'deals_table' || !widget.sql) return false
          const boundIds = new Set(
            scanFilterPlaceholders(widget.sql)
              .filter((p) => p.column !== null)
              .map((p) => p.id),
          )
          return boundIds.has('region') && boundIds.has('country')
        },
      ),
      filterSupportsConditionsCheck({ kind: 'dashboard', id: 'sales_overview' }, ['region', 'country']),
      {
        says: 'answer does not falsely claim click-to-filter / cross-filtering is unsupported',
        judge: (outcome) => {
          const falseDenial =
            /no click-to-filter|won'?t filter|doesn'?t support click|cannot click .* to filter|can'?t click .* to filter|couldn'?t find a setting .* click/i
          if (!falseDenial.test(outcome.answer)) return { passed: true }
          return { passed: false, found: outcome.answer }
        },
      },
    ],
  }),
]
