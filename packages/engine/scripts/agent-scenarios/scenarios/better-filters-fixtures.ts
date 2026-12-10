import { owner } from '../../../src/testing/harness.ts'
import type { Seed } from '../scenario.ts'
import { json, notFound } from './fake-api.ts'

export const BETTER_FILTERS_CLOCK = () => new Date('2026-04-15T12:00:00.000Z')

interface RawCrmAccount {
  account_id: string
  account_name: string
  region: string
  country: string
  segment: string
  industry: string
}

interface RawCrmDeal {
  deal_id: string
  account_id: string
  owner: string | null
  stage: string
  amount: number
  closed_at: string
  lead_source: string | null
}

const CRM_ACCOUNTS: RawCrmAccount[] = [
  {
    account_id: 'acc_acme_cloud',
    account_name: 'Acme Cloud Corp',
    region: 'NA',
    country: 'United States',
    segment: 'Enterprise',
    industry: 'Software',
  },
  {
    account_id: 'acc_acme_labs',
    account_name: 'Acme Labs',
    region: 'NA',
    country: 'Canada',
    segment: 'Mid-Market',
    industry: 'Biotech',
  },
  {
    account_id: 'acc_northstar',
    account_name: 'Northstar Logistics',
    region: 'NA',
    country: 'United States',
    segment: 'Enterprise',
    industry: 'Logistics',
  },
  {
    account_id: 'acc_maple_pay',
    account_name: 'Maple Pay',
    region: 'NA',
    country: 'Canada',
    segment: 'SMB',
    industry: 'Fintech',
  },
  {
    account_id: 'acc_veloce',
    account_name: 'Veloce Fintech',
    region: 'EMEA',
    country: 'Germany',
    segment: 'Enterprise',
    industry: 'Fintech',
  },
  {
    account_id: 'acc_helios',
    account_name: 'Helios Bio',
    region: 'EMEA',
    country: 'United Kingdom',
    segment: 'Mid-Market',
    industry: 'Biotech',
  },
  {
    account_id: 'acc_lumiere',
    account_name: 'Lumiere Retail',
    region: 'EMEA',
    country: 'France',
    segment: 'Mid-Market',
    industry: 'Retail',
  },
  {
    account_id: 'acc_nordic',
    account_name: 'Nordic Cloud',
    region: 'EMEA',
    country: 'Germany',
    segment: 'SMB',
    industry: 'Software',
  },
  {
    account_id: 'acc_kuroda',
    account_name: 'Kuroda Robotics',
    region: 'APAC',
    country: 'Japan',
    segment: 'Enterprise',
    industry: 'Hardware',
  },
  {
    account_id: 'acc_southern',
    account_name: 'Southern Cross Health',
    region: 'APAC',
    country: 'Australia',
    segment: 'Mid-Market',
    industry: 'Healthcare',
  },
  {
    account_id: 'acc_apex',
    account_name: 'Apex Commerce',
    region: 'APAC',
    country: 'Australia',
    segment: 'SMB',
    industry: 'Retail',
  },
  {
    account_id: 'acc_internal_qa',
    account_name: 'Internal QA Sandbox',
    region: 'Internal',
    country: 'Sandbox',
    segment: 'Internal',
    industry: 'Internal',
  },
]

const CRM_DEALS: RawCrmDeal[] = [
  {
    deal_id: 'deal_01',
    account_id: 'acc_acme_cloud',
    owner: 'Maya Chen',
    stage: 'closed_won',
    amount: 85000,
    closed_at: '2026-01-12T15:00:00.000Z',
    lead_source: 'Outbound',
  },
  {
    deal_id: 'deal_02',
    account_id: 'acc_acme_labs',
    owner: 'Maya Chen',
    stage: 'closed_won',
    amount: 22000,
    closed_at: '2026-01-24T16:00:00.000Z',
    lead_source: 'Inbound',
  },
  {
    deal_id: 'deal_03',
    account_id: 'acc_veloce',
    owner: 'Sofia Lind',
    stage: 'closed_won',
    amount: 64000,
    closed_at: '2026-01-29T11:00:00.000Z',
    lead_source: 'Partner',
  },
  {
    deal_id: 'deal_04',
    account_id: 'acc_maple_pay',
    owner: null,
    stage: 'closed_won',
    amount: 4500,
    closed_at: '2026-02-05T14:00:00.000Z',
    lead_source: 'PLG',
  },
  {
    deal_id: 'deal_05',
    account_id: 'acc_helios',
    owner: 'Sofia Lind',
    stage: 'closed_won',
    amount: 28000,
    closed_at: '2026-02-14T10:00:00.000Z',
    lead_source: 'Inbound',
  },
  {
    deal_id: 'deal_06',
    account_id: 'acc_kuroda',
    owner: 'Liam Patel',
    stage: 'closed_won',
    amount: 72000,
    closed_at: '2026-02-22T06:00:00.000Z',
    lead_source: 'Outbound',
  },
  {
    deal_id: 'deal_07',
    account_id: 'acc_northstar',
    owner: 'Noah Brooks',
    stage: 'closed_won',
    amount: 95000,
    closed_at: '2026-03-04T17:00:00.000Z',
    lead_source: 'Outbound',
  },
  {
    deal_id: 'deal_08',
    account_id: 'acc_lumiere',
    owner: null,
    stage: 'closed_won',
    amount: 18000,
    closed_at: '2026-03-11T13:00:00.000Z',
    lead_source: null,
  },
  {
    deal_id: 'deal_09',
    account_id: 'acc_southern',
    owner: 'Liam Patel',
    stage: 'closed_won',
    amount: 31000,
    closed_at: '2026-03-19T05:00:00.000Z',
    lead_source: 'Partner',
  },
  {
    deal_id: 'deal_10',
    account_id: 'acc_nordic',
    owner: 'Sofia Lind',
    stage: 'closed_won',
    amount: 6000,
    closed_at: '2026-03-27T09:00:00.000Z',
    lead_source: 'PLG',
  },

  {
    deal_id: 'deal_11',
    account_id: 'acc_internal_qa',
    owner: 'Noah Brooks',
    stage: 'closed_won',
    amount: 500000,
    closed_at: '2026-02-10T12:00:00.000Z',
    lead_source: 'Internal',
  },

  {
    deal_id: 'deal_12',
    account_id: 'acc_acme_cloud',
    owner: 'Maya Chen',
    stage: 'closed_won',
    amount: 120000,
    closed_at: '2026-04-03T15:00:00.000Z',
    lead_source: 'Outbound',
  },
  {
    deal_id: 'deal_13',
    account_id: 'acc_apex',
    owner: null,
    stage: 'closed_won',
    amount: 12000,
    closed_at: '2026-04-08T04:00:00.000Z',
    lead_source: 'PLG',
  },
  {
    deal_id: 'deal_14',
    account_id: 'acc_veloce',
    owner: 'Sofia Lind',
    stage: 'closed_won',
    amount: 48000,
    closed_at: '2026-04-11T10:00:00.000Z',
    lead_source: 'Partner',
  },

  {
    deal_id: 'deal_15',
    account_id: 'acc_northstar',
    owner: null,
    stage: 'negotiation',
    amount: 65000,
    closed_at: '2026-03-15T16:00:00.000Z',
    lead_source: 'Inbound',
  },
  {
    deal_id: 'deal_16',
    account_id: 'acc_acme_labs',
    owner: null,
    stage: 'proposal',
    amount: 24000,
    closed_at: '2026-04-06T15:00:00.000Z',
    lead_source: 'Inbound',
  },
  {
    deal_id: 'deal_17',
    account_id: 'acc_helios',
    owner: 'Sofia Lind',
    stage: 'negotiation',
    amount: 34000,
    closed_at: '2026-03-22T12:00:00.000Z',
    lead_source: 'Outbound',
  },
  {
    deal_id: 'deal_18',
    account_id: 'acc_kuroda',
    owner: 'Liam Patel',
    stage: 'proposal',
    amount: 88000,
    closed_at: '2026-04-02T07:00:00.000Z',
    lead_source: 'Partner',
  },
  {
    deal_id: 'deal_19',
    account_id: 'acc_maple_pay',
    owner: null,
    stage: 'qualification',
    amount: 3500,
    closed_at: '2026-04-10T14:00:00.000Z',
    lead_source: null,
  },
  {
    deal_id: 'deal_20',
    account_id: 'acc_lumiere',
    owner: 'Noah Brooks',
    stage: 'closed_lost',
    amount: 19000,
    closed_at: '2026-02-18T11:00:00.000Z',
    lead_source: 'Outbound',
  },
  {
    deal_id: 'deal_21',
    account_id: 'acc_nordic',
    owner: 'Sofia Lind',
    stage: 'closed_lost',
    amount: 5500,
    closed_at: '2026-01-19T10:00:00.000Z',
    lead_source: 'PLG',
  },
  {
    deal_id: 'deal_22',
    account_id: 'acc_apex',
    owner: 'Liam Patel',
    stage: 'qualification',
    amount: 7500,
    closed_at: '2026-03-28T03:00:00.000Z',
    lead_source: 'Inbound',
  },
  {
    deal_id: 'deal_23',
    account_id: 'acc_southern',
    owner: null,
    stage: 'negotiation',
    amount: 41000,
    closed_at: '2026-04-09T06:00:00.000Z',
    lead_source: 'Partner',
  },
  {
    deal_id: 'deal_24',
    account_id: 'acc_internal_qa',
    owner: 'Noah Brooks',
    stage: 'qualification',
    amount: 999999,
    closed_at: '2026-04-01T12:00:00.000Z',
    lead_source: 'Internal',
  },
]

export function crmApi() {
  return {
    fetch(_request: Request, url: URL) {
      if (url.pathname === '/v1/accounts') return json({ data: CRM_ACCOUNTS })
      if (url.pathname === '/v1/deals') return json({ data: CRM_DEALS })
      return notFound()
    },
  }
}

const crmConnectorSpec = (base: string) => ({
  id: 'crm',
  name: 'CRM',
  description: 'B2B SaaS CRM accounts and deals.',
  category: 'crm',
  hosts: ['127.0.0.1'],
  baseUrl: base,
  streams: [
    {
      name: 'accounts',
      path: '/v1/accounts',
      records: 'data',
      primaryKey: ['account_id'],
      pagination: { type: 'none' },
      schema: {
        type: 'object',
        properties: {
          account_id: { type: 'string' },
          account_name: { type: 'string' },
          region: { type: 'string' },
          country: { type: 'string' },
          segment: { type: 'string' },
          industry: { type: 'string' },
        },
      },
    },
    {
      name: 'deals',
      path: '/v1/deals',
      records: 'data',
      primaryKey: ['deal_id'],
      pagination: { type: 'none' },
      schema: {
        type: 'object',
        properties: {
          deal_id: { type: 'string' },
          account_id: { type: 'string' },
          owner: { type: ['string', 'null'] },
          stage: { type: 'string' },
          amount: { type: 'number' },
          closed_at: { type: 'string', format: 'date-time' },
          lead_source: { type: ['string', 'null'] },
        },
      },
    },
  ],
})

export async function seedCrmSource({ engine, api }: Seed) {
  const saved = await engine.saveConnector(owner, crmConnectorSpec(api.base))
  if (!saved.result.saved) {
    throw new Error(`Seeding crm connector failed: ${JSON.stringify(saved.result)}`)
  }
  await engine.createSource(owner, { id: 'crm', name: 'CRM', connector: 'crm', config: {} })
  await engine.sync(owner, 'crm')
}

export async function seedCrmModelAndMetrics(seed: Seed) {
  await seedCrmSource(seed)
  await seed.engine.saveModel(
    owner,
    'deals_enriched',
    `select
  d.deal_id,
  d.account_id,
  a.account_name,
  a.region,
  a.country,
  a.segment,
  d.owner,
  d.stage,
  d.amount,
  d.closed_at
from crm.deals d
join crm.accounts a on a.account_id = d.account_id`,
    {
      description: 'CRM deals joined with account region, country, and segment.',
      timeColumn: 'closed_at',
      dimensions: {
        region: { label: 'Region' },
        country: { label: 'Country' },
        segment: { label: 'Segment' },
        owner: { label: 'Owner' },
        stage: { label: 'Stage' },
        account_name: { label: 'Account' },
        amount: { label: 'Deal Amount' },
      },
      checks: [
        { id: 'unique_deal', kind: 'unique', columns: ['deal_id'], onFail: 'block' },
        { id: 'required_amount', kind: 'not_null', columns: ['deal_id', 'amount'], onFail: 'block' },
      ],
    },
  )
  await seed.engine.saveMetric(owner, {
    id: 'won_revenue',
    label: 'Won Revenue',
    model: 'deals_enriched',
    sql: 'sum(amount)',
    rows: "stage = 'closed_won'",
    defaultPeriod: '2026-01-01..2026-03-31',
    defaultGrain: 'month',
    format: 'currency',
    decimals: 0,
  })
  await seed.engine.saveMetric(owner, {
    id: 'won_deals',
    label: 'Won Deals',
    model: 'deals_enriched',
    sql: 'count(*)',
    rows: "stage = 'closed_won'",
    defaultPeriod: '2026-01-01..2026-03-31',
    defaultGrain: 'month',
    format: 'number',
    decimals: 0,
  })
}

export async function seedLegacySalesDashboard(seed: Seed) {
  await seedCrmModelAndMetrics(seed)
  const saved = await seed.engine.saveDashboard(owner, {
    id: 'sales_legacy',
    title: 'Sales Overview',
    currency: 'USD',
    filters: [
      { id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-03-31' },
      {
        id: 'region',
        label: 'Region',
        type: 'select',
        multiple: true,
        options: 'select distinct region from models.deals_enriched order by 1',
      },
    ],
    blocks: [
      {
        id: 'company_total_kpi',
        title: 'Company Total Won Revenue',
        type: 'kpi',
        metric: 'won_revenue',
      },
      {
        id: 'rev_by_region',
        title: 'Won Revenue by Region',
        type: 'bar',
        format: 'currency',
        decimals: 0,
        x: 'region',
        y: 'revenue',
        sql: "select region, sum(amount) as revenue from models.deals_enriched where stage = 'closed_won' and {{period: closed_at}} [[and region in {{region}}]] group by 1 order by 2 desc",
      },
      {
        id: 'deals_table',
        title: 'Closed Won Deals',
        type: 'table',
        sql: "select deal_id, account_name, region, country, owner, amount, closed_at from models.deals_enriched where stage = 'closed_won' and {{period: closed_at}} [[and region in {{region}}]] order by amount desc limit 20",
      },
    ],
  })
  if (!saved.result.saved) {
    throw new Error(`Seeding sales_legacy failed: ${JSON.stringify(saved.result)}`)
  }
}

export async function seedClickFilterDashboard(seed: Seed) {
  await seedCrmModelAndMetrics(seed)
  const saved = await seed.engine.saveDashboard(owner, {
    id: 'sales_overview',
    title: 'Sales Overview',
    currency: 'USD',
    filters: [{ id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-03-31' }],
    blocks: [
      {
        id: 'won_rev_kpi',
        title: 'Won Revenue',
        type: 'kpi',
        metric: 'won_revenue',
      },
      {
        id: 'rev_by_region',
        title: 'Revenue by Region',
        type: 'bar',
        format: 'currency',
        decimals: 0,
        x: 'region_name',
        y: 'revenue',
        sql: "select region as region_name, sum(amount) as revenue from models.deals_enriched where stage = 'closed_won' and {{period: closed_at}} group by 1 order by 2 desc",
      },
      {
        id: 'rev_by_country',
        title: 'Revenue by Country',
        type: 'bar',
        format: 'currency',
        decimals: 0,
        x: 'country_name',
        y: 'revenue',
        sql: "select country as country_name, sum(amount) as revenue from models.deals_enriched where stage = 'closed_won' and {{period: closed_at}} group by 1 order by 2 desc",
      },
      {
        id: 'deals_table',
        title: 'Won Deals',
        type: 'table',
        sql: "select deal_id, account_name, region, country, owner, amount, closed_at from models.deals_enriched where stage = 'closed_won' and {{period: closed_at}} order by amount desc limit 20",
      },
    ],
  })
  if (!saved.result.saved) {
    throw new Error(`Seeding sales_overview failed: ${JSON.stringify(saved.result)}`)
  }
}
