import { owner } from '../../../src/testing/harness.ts'
import type { Seed } from '../scenario.ts'
import { json, notFound } from './fake-api.ts'

export const METRIC_SCENARIO_CLOCK = () => new Date('2026-04-15T12:00:00.000Z')

const SHOP_ORDERS = [
  {
    id: 1,
    customer_id: 'c1',
    customer_email: 'alice@acme.com',
    status: 'paid',
    region: 'EMEA',
    amount: 1000,
    created_at: '2026-01-12T10:00:00.000Z',
  },
  {
    id: 2,
    customer_id: 'c2',
    customer_email: 'bob@beta.io',
    status: 'paid',
    region: 'US',
    amount: 1500,
    created_at: '2026-01-20T10:00:00.000Z',
  },
  {
    id: 3,
    customer_id: 'c3',
    customer_email: 'carol@gamma.co',
    status: 'paid',
    region: 'EMEA',
    amount: 2000,
    created_at: '2026-02-08T10:00:00.000Z',
  },
  {
    id: 4,
    customer_id: 'c4',
    customer_email: 'dan@delta.org',
    status: 'paid',
    region: 'US',
    amount: 2500,
    created_at: '2026-03-14T10:00:00.000Z',
  },
  {
    id: 5,
    customer_id: 'c5',
    customer_email: 'eve@epsilon.net',
    status: 'refunded',
    region: 'EMEA',
    amount: 500,
    created_at: '2026-02-18T10:00:00.000Z',
  },
  {
    id: 6,
    customer_id: 'c6',
    customer_email: 'frank@zeta.com',
    status: 'cancelled',
    region: 'US',
    amount: 400,
    created_at: '2026-03-02T10:00:00.000Z',
  },
  {
    id: 7,
    customer_id: 'qa1',
    customer_email: 'qa-bot@internal.example',
    status: 'paid',
    region: 'EMEA',
    amount: 300,
    created_at: '2026-01-25T10:00:00.000Z',
  },
  {
    id: 8,
    customer_id: 'qa2',
    customer_email: 'smoke@internal.example',
    status: 'paid',
    region: 'US',
    amount: 700,
    created_at: '2026-03-22T10:00:00.000Z',
  },
]

const AD_SPEND = [
  { id: 1, spend_date: '2026-01-10', mkt_region: 'EMEA', channel: 'google', spend: 600 },
  { id: 2, spend_date: '2026-01-15', mkt_region: 'US', channel: 'meta', spend: 1000 },
  { id: 3, spend_date: '2026-02-10', mkt_region: 'EMEA', channel: 'google', spend: 900 },
  { id: 4, spend_date: '2026-02-18', mkt_region: 'US', channel: 'meta', spend: 1200 },
  { id: 5, spend_date: '2026-03-10', mkt_region: 'EMEA', channel: 'meta', spend: 1200 },
  { id: 6, spend_date: '2026-03-20', mkt_region: 'US', channel: 'google', spend: 1500 },
]

const SIGNUPS = [
  { id: 1, signup_date: '2026-01-05', country_region: 'EMEA', plan: 'pro', customer_id: 'u1' },
  { id: 2, signup_date: '2026-01-12', country_region: 'EMEA', plan: 'starter', customer_id: 'u2' },
  { id: 3, signup_date: '2026-01-20', country_region: 'EMEA', plan: 'pro', customer_id: 'u3' },
  { id: 4, signup_date: '2026-01-08', country_region: 'US', plan: 'pro', customer_id: 'u4' },
  { id: 5, signup_date: '2026-01-22', country_region: 'US', plan: 'starter', customer_id: 'u5' },
  { id: 6, signup_date: '2026-02-04', country_region: 'EMEA', plan: 'pro', customer_id: 'u6' },
  { id: 7, signup_date: '2026-02-14', country_region: 'EMEA', plan: 'starter', customer_id: 'u7' },
  { id: 8, signup_date: '2026-02-21', country_region: 'EMEA', plan: 'pro', customer_id: 'u8' },
  { id: 9, signup_date: '2026-02-02', country_region: 'US', plan: 'pro', customer_id: 'u9' },
  { id: 10, signup_date: '2026-02-09', country_region: 'US', plan: 'starter', customer_id: 'u10' },
  { id: 11, signup_date: '2026-02-16', country_region: 'US', plan: 'pro', customer_id: 'u11' },
  { id: 12, signup_date: '2026-02-25', country_region: 'US', plan: 'starter', customer_id: 'u12' },
  { id: 13, signup_date: '2026-03-03', country_region: 'EMEA', plan: 'pro', customer_id: 'u13' },
  { id: 14, signup_date: '2026-03-11', country_region: 'EMEA', plan: 'starter', customer_id: 'u14' },
  { id: 15, signup_date: '2026-03-19', country_region: 'EMEA', plan: 'pro', customer_id: 'u15' },
  { id: 16, signup_date: '2026-03-26', country_region: 'EMEA', plan: 'pro', customer_id: 'u16' },
  { id: 17, signup_date: '2026-03-05', country_region: 'US', plan: 'pro', customer_id: 'u17' },
  { id: 18, signup_date: '2026-03-12', country_region: 'US', plan: 'starter', customer_id: 'u18' },
  { id: 19, signup_date: '2026-03-21', country_region: 'US', plan: 'pro', customer_id: 'u19' },
  { id: 20, signup_date: '2026-03-28', country_region: 'US', plan: 'pro', customer_id: 'u20' },
]

const MRR_SNAPSHOTS = [
  { id: 1, snapshot_date: '2026-01-15', customer_region: 'EMEA', active_subscribers: 50, ending_mrr: 10000 },
  { id: 2, snapshot_date: '2026-01-15', customer_region: 'US', active_subscribers: 90, ending_mrr: 18000 },
  { id: 3, snapshot_date: '2026-01-31', customer_region: 'EMEA', active_subscribers: 55, ending_mrr: 11000 },
  { id: 4, snapshot_date: '2026-01-31', customer_region: 'US', active_subscribers: 95, ending_mrr: 19000 },
  { id: 5, snapshot_date: '2026-02-15', customer_region: 'EMEA', active_subscribers: 60, ending_mrr: 12000 },
  { id: 6, snapshot_date: '2026-02-15', customer_region: 'US', active_subscribers: 100, ending_mrr: 20000 },
  { id: 7, snapshot_date: '2026-02-28', customer_region: 'EMEA', active_subscribers: 65, ending_mrr: 13000 },
  { id: 8, snapshot_date: '2026-02-28', customer_region: 'US', active_subscribers: 110, ending_mrr: 22000 },
  { id: 9, snapshot_date: '2026-03-15', customer_region: 'EMEA', active_subscribers: 70, ending_mrr: 14000 },
  { id: 10, snapshot_date: '2026-03-15', customer_region: 'US', active_subscribers: 115, ending_mrr: 23000 },
  { id: 11, snapshot_date: '2026-03-31', customer_region: 'EMEA', active_subscribers: 75, ending_mrr: 15000 },
  { id: 12, snapshot_date: '2026-03-31', customer_region: 'US', active_subscribers: 125, ending_mrr: 25000 },
]

const DEALS = [
  { id: 1, closed_at: '2026-01-14', geo_region: 'EMEA', owner: 'Alice', is_won: true, amount: 2400 },
  { id: 2, closed_at: '2026-01-22', geo_region: 'US', owner: 'Bob', is_won: true, amount: 3600 },
  { id: 3, closed_at: '2026-02-08', geo_region: 'EMEA', owner: 'Alice', is_won: false, amount: 1500 },
  { id: 4, closed_at: '2026-02-19', geo_region: 'EMEA', owner: 'Cara', is_won: true, amount: 4000 },
  { id: 5, closed_at: '2026-02-24', geo_region: 'US', owner: 'Bob', is_won: true, amount: 5000 },
  { id: 6, closed_at: '2026-03-11', geo_region: 'EMEA', owner: 'Alice', is_won: true, amount: 4200 },
  { id: 7, closed_at: '2026-03-27', geo_region: 'US', owner: 'Dan', is_won: true, amount: 6400 },
]

export function metricShopApi() {
  return {
    fetch(_request: Request, url: URL) {
      if (url.pathname === '/v1/orders') return json({ data: SHOP_ORDERS })
      return notFound()
    },
  }
}

export function growthMetricsApi() {
  return {
    fetch(_request: Request, url: URL) {
      if (url.pathname === '/v1/ad_spend') return json({ data: AD_SPEND })
      if (url.pathname === '/v1/signups') return json({ data: SIGNUPS })
      if (url.pathname === '/v1/mrr_snapshots') return json({ data: MRR_SNAPSHOTS })
      if (url.pathname === '/v1/deals') return json({ data: DEALS })
      return notFound()
    },
  }
}

const shopSpec = (base: string) => ({
  id: 'shop',
  name: 'Shop',
  description: 'Customer orders.',
  category: 'developer_tools',
  hosts: ['127.0.0.1'],
  baseUrl: base,
  streams: [
    {
      name: 'orders',
      path: '/v1/orders',
      records: 'data',
      primaryKey: ['id'],
      pagination: { type: 'none' },
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          customer_id: { type: 'string' },
          customer_email: { type: 'string' },
          status: { type: 'string' },
          region: { type: 'string' },
          amount: { type: 'number' },
          created_at: { type: 'string', format: 'date-time' },
        },
      },
    },
  ],
})

const growthSpec = (base: string) => ({
  id: 'growth',
  name: 'Growth',
  description: 'Ad spend, signups, MRR snapshots, and deals.',
  category: 'developer_tools',
  hosts: ['127.0.0.1'],
  baseUrl: base,
  streams: [
    {
      name: 'ad_spend',
      path: '/v1/ad_spend',
      records: 'data',
      primaryKey: ['id'],
      pagination: { type: 'none' },
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          spend_date: { type: 'string', format: 'date' },
          mkt_region: { type: 'string' },
          channel: { type: 'string' },
          spend: { type: 'number' },
        },
      },
    },
    {
      name: 'signups',
      path: '/v1/signups',
      records: 'data',
      primaryKey: ['id'],
      pagination: { type: 'none' },
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          signup_date: { type: 'string', format: 'date' },
          country_region: { type: 'string' },
          plan: { type: 'string' },
          customer_id: { type: 'string' },
        },
      },
    },
    {
      name: 'mrr_snapshots',
      path: '/v1/mrr_snapshots',
      records: 'data',
      primaryKey: ['id'],
      pagination: { type: 'none' },
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          snapshot_date: { type: 'string', format: 'date' },
          customer_region: { type: 'string' },
          active_subscribers: { type: 'integer' },
          ending_mrr: { type: 'number' },
        },
      },
    },
    {
      name: 'deals',
      path: '/v1/deals',
      records: 'data',
      primaryKey: ['id'],
      pagination: { type: 'none' },
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          closed_at: { type: 'string', format: 'date' },
          geo_region: { type: 'string' },
          owner: { type: 'string' },
          is_won: { type: 'boolean' },
          amount: { type: 'number' },
        },
      },
    },
  ],
})

async function seedMetricShopSource({ engine, api }: Seed) {
  const saved = await engine.saveConnector(owner, shopSpec(api.base))
  if (!saved.result.saved) {
    throw new Error(`Seeding shop connector failed: ${JSON.stringify(saved.result)}`)
  }
  await engine.createSource(owner, { id: 'shop', name: 'Shop', connector: 'shop', config: {} })
  await engine.sync(owner, 'shop')
}

async function seedGrowthMetricsSource({ engine, api }: Seed) {
  const saved = await engine.saveConnector(owner, growthSpec(api.base))
  if (!saved.result.saved) {
    throw new Error(`Seeding growth connector failed: ${JSON.stringify(saved.result)}`)
  }
  await engine.createSource(owner, { id: 'growth', name: 'Growth', connector: 'growth', config: {} })
  await engine.sync(owner, 'growth')
}

export async function seedOrdersModel(seed: Seed, withSemantics: boolean) {
  await seedMetricShopSource(seed)
  await seed.engine.saveModel(
    owner,
    'orders',
    'select id, customer_id, customer_email, status, region, amount, created_at from shop.orders',
    {
      ...(withSemantics
        ? {
            timeColumn: 'created_at',
            dimensions: { region: { label: 'Region' }, status: { label: 'Status' } },
          }
        : {}),
      checks: [
        { id: 'unique_id', kind: 'unique', columns: ['id'], onFail: 'block' },
        { id: 'required_amount', kind: 'not_null', columns: ['id', 'amount'], onFail: 'block' },
      ],
    },
  )
}

export async function seedGrowthModels(
  seed: Seed,
  options: { withSemantics: boolean; includeMrr?: boolean; includeDeals?: boolean },
) {
  await seedGrowthMetricsSource(seed)
  const check = [{ id: 'unique_id', kind: 'unique' as const, columns: ['id'], onFail: 'block' as const }]
  await seed.engine.saveModel(
    owner,
    'ad_spend_daily',
    'select id, spend_date, mkt_region, channel, spend from growth.ad_spend',
    {
      ...(options.withSemantics
        ? {
            timeColumn: 'spend_date',
            dimensions: { region: { label: 'Region', column: 'mkt_region' }, channel: { label: 'Channel' } },
          }
        : {}),
      checks: check,
    },
  )
  await seed.engine.saveModel(
    owner,
    'customer_signups',
    'select id, signup_date, country_region, plan, customer_id from growth.signups',
    {
      ...(options.withSemantics
        ? {
            timeColumn: 'signup_date',
            dimensions: { region: { label: 'Region', column: 'country_region' }, plan: { label: 'Plan' } },
          }
        : {}),
      checks: check,
    },
  )
  if (options.includeMrr) {
    await seed.engine.saveModel(
      owner,
      'mrr_snapshots',
      'select id, snapshot_date, customer_region, active_subscribers, ending_mrr from growth.mrr_snapshots',
      { checks: check },
    )
  }
  if (options.includeDeals) {
    await seed.engine.saveModel(
      owner,
      'deals',
      'select id, closed_at, geo_region, owner, is_won, amount from growth.deals',
      {
        ...(options.withSemantics
          ? {
              timeColumn: 'closed_at',
              dimensions: { region: { label: 'Region', column: 'geo_region' }, owner: { label: 'Owner' } },
            }
          : {}),
        checks: check,
      },
    )
  }
}

export async function seedCacMetrics(seed: Seed) {
  await seed.engine.saveMetric(owner, {
    id: 'ad_spend',
    label: 'Ad Spend',
    model: 'ad_spend_daily',
    sql: 'sum(spend)',
    defaultPeriod: '2026-01-01..2026-03-31',
    format: 'currency',
  })
  await seed.engine.saveMetric(owner, {
    id: 'new_customers',
    label: 'New Customers',
    model: 'customer_signups',
    sql: 'count(*)',
    defaultPeriod: '2026-01-01..2026-03-31',
    format: 'number',
  })
  await seed.engine.saveMetric(owner, {
    id: 'cac',
    label: 'CAC',
    metrics: { ad_spend: 'ad_spend', new_customers: 'new_customers' },
    sql: 'ad_spend / nullif(new_customers, 0)',
    defaultPeriod: '2026-01-01..2026-03-31',
    format: 'currency',
    lowerIsBetter: true,
  })
}

export async function seedRoasMetrics(seed: Seed) {
  await seed.engine.saveMetric(owner, {
    id: 'won_revenue',
    label: 'Won Revenue',
    model: 'deals',
    sql: 'sum(amount)',
    rows: 'is_won',
    defaultPeriod: '2026-01-01..2026-03-31',
    defaultGrain: 'month',
    target: 10000,
    format: 'currency',
    decimals: 0,
  })
  await seed.engine.saveMetric(owner, {
    id: 'ad_spend',
    label: 'Ad Spend',
    model: 'ad_spend_daily',
    sql: 'sum(spend)',
    defaultPeriod: '2026-01-01..2026-03-31',
    defaultGrain: 'month',
    format: 'currency',
    decimals: 0,
  })
  await seed.engine.saveMetric(owner, {
    id: 'roas',
    label: 'ROAS',
    metrics: { rev: 'won_revenue', spend: 'ad_spend' },
    sql: 'rev / nullif(spend, 0)',
    defaultPeriod: '2026-01-01..2026-03-31',
    defaultGrain: 'month',
    target: 3,
    format: 'number',
    decimals: 2,
    unit: 'x',
  })
}
