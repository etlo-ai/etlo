// oxlint-disable-next-line typescript/triple-slash-reference -- pulls in *.sql and *.md module types for projects (the desktop app) that compile engine sources without its tsconfig
/// <reference path="../text-modules.d.ts" />
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import demoContext from '../../templates/demo/context.md' with { type: 'text' }
import salesDashboard from '../../templates/demo/dashboards/sales.json'
import closedDealsMetric from '../../templates/demo/metrics/closed_deals.json'
import newDealsMetric from '../../templates/demo/metrics/new_deals.json'
import openPipelineMetric from '../../templates/demo/metrics/open_pipeline.json'
import revenuePerClosedDealMetric from '../../templates/demo/metrics/revenue_per_closed_deal.json'
import winRateMetric from '../../templates/demo/metrics/win_rate.json'
import wonRevenueMetric from '../../templates/demo/metrics/won_revenue.json'
import dealsModelMeta from '../../templates/demo/models/deals.json'
import dealsModel from '../../templates/demo/models/deals.sql' with { type: 'text' }
import monthlyRevenueModelMeta from '../../templates/demo/models/monthly_revenue.json'
import monthlyRevenueModel from '../../templates/demo/models/monthly_revenue.sql' with { type: 'text' }
import demoSource from '../../templates/demo/sources/demo.json'

const DEMO_METRICS = [
  wonRevenueMetric,
  openPipelineMetric,
  newDealsMetric,
  winRateMetric,
  closedDealsMetric,
  revenuePerClosedDealMetric,
] as const

export const DEMO_METRIC_IDS = [...DEMO_METRICS].reverse().map((metric) => metric.id)

function jsonText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

export async function seedDemoWorkspace(root: string): Promise<void> {
  await Promise.all([
    writeFile(join(root, 'context.md'), demoContext),
    writeFile(join(root, 'sources', 'demo.json'), jsonText(demoSource)),
    writeFile(join(root, 'dashboards', 'sales.json'), jsonText(salesDashboard)),
    writeFile(join(root, 'models', 'deals.sql'), dealsModel),
    writeFile(join(root, 'models', 'deals.json'), jsonText(dealsModelMeta)),
    writeFile(join(root, 'models', 'monthly_revenue.sql'), monthlyRevenueModel),
    writeFile(join(root, 'models', 'monthly_revenue.json'), jsonText(monthlyRevenueModelMeta)),
    ...DEMO_METRICS.map((metric) => writeFile(join(root, 'metrics', `${metric.id}.json`), jsonText(metric))),
  ])
}
