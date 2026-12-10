import type { MetricDef } from '../../src/shared/metrics.ts'
import type { BlockDef, DashboardDef, DashboardFilter, WidgetDef } from '../../src/shared/types.ts'

const CATEGORIES = [
  'Revenue',
  'Growth',
  'Efficiency',
  'Retention',
  'Pipeline',
  'Marketing',
  'Product',
  'Finance',
  'Operations',
  'Support',
  'Enterprise',
  'Unit Economics',
] as const

export function buildMaxContextMarkdown(): string {
  const header = [
    '# Etlo 100x Stress Project Context',
    '',
    'Durable business rules for revenue, marketing efficiency, snapshots, and reporting governance.',
    '',
    '## Fiscal Calendar & Timezone',
    '- Fiscal year starts February 1 (FY2026 = 2025-02-01 through 2026-01-31).',
    '- All reporting uses the workspace project timezone; never compare raw UTC timestamps across day boundaries.',
    '- Partial periods must be flagged when comparing pace-to-date against completed historical windows.',
    '',
    '## Exclusions & Data Hygiene',
    '- Exclude internal QA accounts (`account_id` ending in `_qa` or `region = "INTERNAL"`).',
    '- Refunded orders (`refunded = true`) count in Gross Bookings but are excluded from Net Revenue.',
    '- Enterprise trials under 14 days are tracked in Pipeline, never in Recognized ARR.',
    '',
    '## Metric Definitions & Governance Rules',
    '| Term | Canonical Meaning | Caveat |',
    '| --- | --- | --- |',
    '| Net Revenue | Sum of `amount` where `refunded = false` | Uses `created_at` in project timezone |',
    '| ROAS | `won_revenue / nullif(ad_spend, 0)` | Cross-model derived metric over `events_clustered` & `ad_spend` |',
    '| Ending ARR | Point-in-time snapshot (`timeMode: "latest"`) | Never sum snapshots across days |',
    '| CAC Efficiency | 4-level derived chain combining revenue, margin, spend, and new accounts | Shared dimensions only |',
    '',
  ].join('\n')

  const sections: string[] = [header]
  let idx = 1
  while (Buffer.byteLength(sections.join('\n'), 'utf8') < 7850) {
    sections.push(
      `### Rule ${idx}: Regional Attribution & Reconciliation Policy\n` +
        `- Segment ${idx} orders reconcile against ledger settlements within 48 hours of booking.\n` +
        `- Paid acquisition channels (\`paid_search\`, \`paid_social\`, \`display\`) attribute spend on click date.\n` +
        `- Snapshot metrics (\`account_snapshots\`) reflect end-of-day balances at 23:59 local time.\n`,
    )
    idx += 1
  }
  const full = sections.join('\n')
  const trimmed = Buffer.from(full, 'utf8').subarray(0, 8100).toString('utf8')
  const lastNewline = trimmed.lastIndexOf('\n')
  return `${trimmed.slice(0, lastNewline > 0 ? lastNewline : trimmed.length)}\n`
}

function buildCoreMetrics(): MetricDef[] {
  return [
    {
      id: 'net_revenue',
      label: 'Net Revenue',
      model: 'events_clustered',
      sql: 'SUM(amount)',
      rows: "status = 'won' AND NOT refunded",
      description: 'Won non-refunded revenue over clustered 10M-row events',
      synonyms: ['revenue', 'bookings', 'net sales'],
      category: 'Revenue',
      defaultGrain: 'month',
      defaultPeriod: 'last_12_months',
      target: 50_000_000,
      format: 'currency',
      decimals: 0,
      compact: true,
    },
    {
      id: 'net_revenue_unclustered',
      label: 'Net Revenue (Unclustered)',
      model: 'events_unclustered',
      sql: 'SUM(amount)',
      rows: "status = 'won' AND NOT refunded",
      description: 'Same Net Revenue over unclustered 10M-row events',
      category: 'Revenue',
      defaultGrain: 'month',
      defaultPeriod: 'last_12_months',
      format: 'currency',
      compact: true,
    },
    {
      id: 'gross_margin_dollars',
      label: 'Gross Margin Dollars',
      model: 'events_clustered',
      sql: 'SUM(amount - cost)',
      rows: "status = 'won' AND NOT refunded",
      description: 'Net revenue minus direct cost on won orders',
      category: 'Finance',
      defaultGrain: 'month',
      defaultPeriod: 'last_12_months',
      format: 'currency',
      compact: true,
    },
    {
      id: 'won_orders',
      label: 'Won Orders',
      model: 'events_clustered',
      sql: 'COUNT(*)',
      rows: "status = 'won'",
      description: 'Count of won orders',
      category: 'Pipeline',
      defaultGrain: 'month',
      defaultPeriod: 'last_12_months',
      format: 'number',
    },
    {
      id: 'active_accounts',
      label: 'Active Accounts',
      model: 'events_clustered',
      sql: 'COUNT(DISTINCT account_id)',
      rows: "status = 'won'",
      description: 'Distinct accounts with won orders',
      category: 'Growth',
      defaultGrain: 'month',
      defaultPeriod: 'last_12_months',
      format: 'number',
    },
    {
      id: 'total_ad_spend',
      label: 'Total Ad Spend',
      model: 'ad_spend',
      sql: 'SUM(spend)',
      description: 'Total paid acquisition spend across channels',
      synonyms: ['marketing spend', 'cac spend'],
      category: 'Marketing',
      defaultGrain: 'month',
      defaultPeriod: 'last_12_months',
      format: 'currency',
      compact: true,
    },
    {
      id: 'ad_clicks',
      label: 'Ad Clicks',
      model: 'ad_spend',
      sql: 'SUM(clicks)',
      description: 'Total ad clicks',
      category: 'Marketing',
      defaultGrain: 'month',
      defaultPeriod: 'last_12_months',
      format: 'number',
    },
    {
      id: 'ending_arr',
      label: 'Ending ARR',
      model: 'account_snapshots',
      sql: 'SUM(arr)',
      timeMode: 'latest',
      description: 'Point-in-time ARR at the latest snapshot in each period',
      synonyms: ['arr', 'snapshot arr'],
      category: 'Retention',
      defaultGrain: 'month',
      defaultPeriod: 'last_12_months',
      target: 80_000_000,
      format: 'currency',
      compact: true,
    },
    {
      id: 'ending_seats',
      label: 'Ending Seats',
      model: 'account_snapshots',
      sql: 'SUM(seats)',
      timeMode: 'latest',
      description: 'Point-in-time seat count at the latest snapshot in each period',
      category: 'Product',
      defaultGrain: 'month',
      defaultPeriod: 'last_12_months',
      format: 'number',
    },
    {
      id: 'latest_event_revenue_10m',
      label: 'Latest Event Revenue (10M)',
      model: 'events_clustered',
      sql: 'SUM(amount)',
      timeMode: 'latest',
      description: 'Point-in-time timeMode latest query over wide 10M-row events table',
      category: 'Operations',
      defaultGrain: 'month',
      defaultPeriod: 'last_12_months',
      format: 'currency',
      compact: true,
    },
    {
      id: 'roas',
      label: 'ROAS',
      metrics: { rev: 'net_revenue', spend: 'total_ad_spend' },
      sql: 'rev / NULLIF(spend, 0)',
      description: 'Depth-1 cross-model return on ad spend (10M events + 2M spend)',
      synonyms: ['return on ad spend'],
      category: 'Efficiency',
      defaultGrain: 'month',
      defaultPeriod: 'last_12_months',
      target: 4,
      format: 'number',
      decimals: 2,
    },
    {
      id: 'gross_margin_pct',
      label: 'Gross Margin %',
      metrics: { margin: 'gross_margin_dollars', rev: 'net_revenue' },
      sql: 'margin / NULLIF(rev, 0)',
      description: 'Depth-1 gross margin ratio',
      category: 'Finance',
      defaultGrain: 'month',
      defaultPeriod: 'last_12_months',
      format: 'percent',
      decimals: 1,
    },
    {
      id: 'arr_per_seat',
      label: 'ARR per Seat',
      metrics: { arr: 'ending_arr', seats: 'ending_seats' },
      sql: 'arr / NULLIF(seats, 0)',
      description: 'Depth-1 derived ratio over two timeMode latest snapshot legs',
      category: 'Unit Economics',
      defaultGrain: 'month',
      defaultPeriod: 'last_12_months',
      format: 'currency',
      decimals: 2,
    },
    {
      id: 'd2_contribution_roas',
      label: 'Contribution ROAS (D2)',
      metrics: { roas: 'roas', gm: 'gross_margin_pct' },
      sql: 'roas * gm',
      description: 'Depth-2 derived metric combining ROAS and Gross Margin %',
      category: 'Efficiency',
      defaultGrain: 'month',
      defaultPeriod: 'last_12_months',
      format: 'number',
      decimals: 2,
    },
    {
      id: 'd3_capital_efficiency',
      label: 'Capital Efficiency (D3)',
      metrics: { croas: 'd2_contribution_roas', arpu: 'arr_per_seat' },
      sql: 'croas * LN(GREATEST(arpu, 1.0))',
      description: 'Depth-3 derived metric blending period and latest-snapshot DAGs',
      category: 'Efficiency',
      defaultGrain: 'month',
      defaultPeriod: 'last_12_months',
      format: 'number',
      decimals: 2,
    },
    {
      id: 'd4_north_star_index',
      label: 'North Star Efficiency Index (D4)',
      metrics: { cap: 'd3_capital_efficiency', orders: 'won_orders', clicks: 'ad_clicks' },
      sql: 'cap * (orders / NULLIF(clicks, 0))',
      description: 'Depth-4 derived metric chain joining 6 leaf legs across 3 large models',
      synonyms: ['north star', 'efficiency index', 'd4'],
      category: 'Efficiency',
      defaultGrain: 'month',
      defaultPeriod: 'last_12_months',
      target: 1.5,
      format: 'number',
      decimals: 3,
    },
  ]
}

function generatedSingleMetric(seq: number, extraModelCount: number): MetricDef {
  const modelIdx = String(((seq - 1) % extraModelCount) + 1).padStart(2, '0')
  const category = CATEGORIES[seq % CATEGORIES.length] ?? 'Revenue'
  const expr =
    seq % 3 === 0
      ? 'SUM(total_amount)'
      : seq % 3 === 1
        ? 'SUM(total_amount - total_cost)'
        : 'SUM(event_count)'
  return {
    id: `m_single_${String(seq).padStart(3, '0')}`,
    label: `${category} Metric ${seq}`,
    model: `domain_rollup_${modelIdx}`,
    sql: expr,
    ...(seq % 4 === 0 ? { rows: 'total_amount > 0' } : {}),
    description: `Governed ${category.toLowerCase()} KPI #${seq} over domain_rollup_${modelIdx}`,
    synonyms: [`kpi_${seq}`, `${category.toLowerCase()}_metric_${seq}`],
    category,
    defaultGrain: 'month',
    defaultPeriod: 'last_12_months',
    target: 1000 * seq,
    format: seq % 3 === 2 ? 'number' : 'currency',
    compact: true,
  }
}

function generatedDerivedMetric(dSeq: number, singleIds: readonly string[]): MetricDef {
  const a = singleIds[(dSeq * 2) % singleIds.length] ?? 'net_revenue'
  const b = singleIds[(dSeq * 2 + 1) % singleIds.length] ?? 'total_ad_spend'
  const category = CATEGORIES[(dSeq + 3) % CATEGORIES.length] ?? 'Efficiency'
  return {
    id: `m_derived_${String(dSeq).padStart(3, '0')}`,
    label: `Derived ${category} Ratio ${dSeq}`,
    metrics: { num: a, den: b },
    sql: 'num / NULLIF(den, 0)',
    description: `Cross-model derived ratio #${dSeq} combining ${a} and ${b}`,
    synonyms: [`ratio_${dSeq}`, `derived_${dSeq}`],
    category,
    defaultGrain: 'month',
    defaultPeriod: 'last_12_months',
    format: 'percent',
    decimals: 1,
  }
}

export function buildGeneratedMetrics(extraModelCount: number, targetValidCount: number): MetricDef[] {
  const metrics = buildCoreMetrics()
  const singleIds: string[] = []
  let seq = 1
  while (metrics.length < targetValidCount - 44) {
    const next = generatedSingleMetric(seq, extraModelCount)
    metrics.push(next)
    singleIds.push(next.id)
    seq += 1
  }
  let dSeq = 1
  while (metrics.length < targetValidCount) {
    metrics.push(generatedDerivedMetric(dSeq, singleIds))
    dSeq += 1
  }
  return metrics
}

export function buildDenseDashboard(widgetCount: number, metrics: readonly MetricDef[]): DashboardDef {
  const filters: DashboardFilter[] = [
    { id: 'period', label: 'Period', type: 'date_range', default: 'last_12_months' },
    { id: 'grain', label: 'Grain', type: 'grain', default: 'month', follows: 'period' },
    {
      id: 'region',
      label: 'Region',
      type: 'select',
      multiple: true,
      options: ['NA', 'EMEA', 'APAC', 'LATAM', 'ANZ'],
    },
    {
      id: 'channel',
      label: 'Channel',
      type: 'select',
      multiple: true,
      options: Array.from({ length: 12 }, (_, i) => `ch_${i}`),
    },
  ]

  const blocks: BlockDef[] = [
    {
      id: 'w_summary_text',
      type: 'text',
      markdown:
        '## Executive 100x Stress Overview\nNet Revenue is {{w_01.value}} with ROAS at {{w_03.value}} and North Star Index {{w_04.value}}.',
    },
    { id: 'w_01', type: 'kpi', title: 'Net Revenue', metric: 'net_revenue' },
    { id: 'w_02', type: 'kpi', title: 'Ending ARR (Latest)', metric: 'ending_arr' },
    { id: 'w_03', type: 'kpi', title: 'ROAS (Derived)', metric: 'roas' },
    { id: 'w_04', type: 'kpi', title: 'North Star Index (D4)', metric: 'd4_north_star_index' },
    { id: 'w_05', type: 'line', title: 'Net Revenue Trend', metric: 'net_revenue', breakdown: 'region' },
    {
      id: 'w_06',
      type: 'line',
      title: 'Ending ARR Monthly (Latest)',
      metric: 'ending_arr',
      breakdown: 'region',
    },
    {
      id: 'w_07',
      type: 'line',
      title: 'North Star D4 Trend',
      metric: 'd4_north_star_index',
      breakdown: 'region',
    },
    {
      id: 'w_08',
      type: 'line',
      title: '5-Leg Multi-Metric Executive Pulse',
      metrics: ['net_revenue', 'gross_margin_dollars', 'total_ad_spend', 'ending_arr', 'roas'],
    },
    { id: 'w_09', type: 'bar', title: 'ROAS by Channel', metric: 'roas', breakdown: 'channel' },
    {
      id: 'w_10',
      type: 'line',
      title: 'Revenue vs Spend vs Margin',
      metrics: ['net_revenue', 'total_ad_spend', 'gross_margin_dollars'],
    },
  ]

  const extraPool = metrics.filter((m) => m.id.startsWith('m_single_') || m.id.startsWith('m_derived_'))
  for (let i = 11; i <= widgetCount; i++) {
    blocks.push(extraWidgetForIndex(i, extraPool))
  }

  return {
    id: 'exec_dense',
    title: 'Executive Metric Stress Board',
    description: '28 metric-backed and multi-metric widgets for 100x stress auditing',
    filters,
    blocks,
  }
}

function extraWidgetForIndex(index: number, pool: readonly MetricDef[]): WidgetDef {
  const id = `w_${String(index).padStart(2, '0')}`
  const metricId = pool[(index - 1) % pool.length]?.id ?? 'net_revenue'
  if (index % 5 === 0) {
    const m2 = pool[index % pool.length]?.id ?? 'total_ad_spend'
    const m3 = pool[(index + 1) % pool.length]?.id ?? 'gross_margin_dollars'
    return { id, type: 'line', title: `Multi-Metric Compare #${index}`, metrics: [metricId, m2, m3] }
  }
  if (index % 3 === 0) return { id, type: 'kpi', title: `KPI #${index}`, metric: metricId }
  return { id, type: 'line', title: `Trend #${index}`, metric: metricId, breakdown: 'region' }
}

export function buildExtraDashboards(count: number, metrics: readonly MetricDef[]): DashboardDef[] {
  const dashboards: DashboardDef[] = []
  const filters: DashboardFilter[] = [
    { id: 'period', label: 'Period', type: 'date_range', default: 'last_12_months' },
    { id: 'grain', label: 'Grain', type: 'grain', default: 'month', follows: 'period' },
  ]
  for (let d = 1; d <= count; d++) {
    const blocks: BlockDef[] = []
    for (let w = 1; w <= 10; w++) {
      const target =
        w === 1 ? 'net_revenue' : w === 2 ? 'roas' : (metrics[(d * 11 + w) % metrics.length]?.id ?? 'roas')
      blocks.push({
        id: `d${d}_w${w}`,
        type: w % 2 === 0 ? 'line' : 'kpi',
        title: `Board ${d} Widget ${w}`,
        metric: target,
      })
    }
    dashboards.push({ id: `dept_board_${d}`, title: `Department Metrics ${d}`, filters, blocks })
  }
  return dashboards
}
