import { owner } from '../../../src/testing/harness.ts'
import type { Seed } from '../scenario.ts'
import { json, notFound } from './fake-api.ts'

export const RELIABILITY_SCENARIO_CLOCK = () => new Date('2026-04-15T12:00:00.000Z')

interface RawStoreOrder {
  id: number
  customer_id: string
  status: string
  region: string
  country: string
  currency: string
  amount: number
  tax_amount: number
  discount_amount: number
  shipping_amount: number
  created_at: string
  updated_at: string
  channel: string
  payment_method: string
  coupon_code: string
  warehouse_code: string
  device_type: string
  utm_source: string
  utm_campaign: string
  notes: string
}

function storeOrder(
  base: Pick<RawStoreOrder, 'id' | 'customer_id' | 'status' | 'region' | 'country' | 'amount' | 'created_at'>,
): RawStoreOrder {
  return {
    ...base,
    currency: 'USD',
    tax_amount: Math.round(base.amount * 0.08),
    discount_amount: 0,
    shipping_amount: 15,
    updated_at: base.created_at,
    channel: base.id % 2 === 0 ? 'organic' : 'paid',
    payment_method: 'card',
    coupon_code: '',
    warehouse_code: `wh_${base.country.toLowerCase()}`,
    device_type: base.id % 2 === 0 ? 'mobile' : 'desktop',
    utm_source: 'direct',
    utm_campaign: 'q1_launch',
    notes: '',
  }
}

const STORE_LIVE_ORDERS: RawStoreOrder[] = [
  storeOrder({
    id: 1,
    customer_id: 'cust_001',
    status: 'paid',
    region: 'NA',
    country: 'US',
    amount: 1200,
    created_at: '2026-01-12T15:00:00.000Z',
  }),
  storeOrder({
    id: 2,
    customer_id: 'cust_002',
    status: 'paid',
    region: 'EMEA',
    country: 'DE',
    amount: 800,
    created_at: '2026-02-01T02:30:00.000Z',
  }),
  storeOrder({
    id: 3,
    customer_id: 'cust_003',
    status: 'paid',
    region: 'NA',
    country: 'US',
    amount: 1500,
    created_at: '2026-02-14T16:00:00.000Z',
  }),
  storeOrder({
    id: 4,
    customer_id: 'cust_004',
    status: 'paid',
    region: 'EMEA',
    country: 'UK',
    amount: 900,
    created_at: '2026-02-20T14:00:00.000Z',
  }),
  storeOrder({
    id: 5,
    customer_id: 'cust_005',
    status: 'refunded',
    region: 'APAC',
    country: 'JP',
    amount: 600,
    created_at: '2026-02-22T12:00:00.000Z',
  }),
  storeOrder({
    id: 6,
    customer_id: 'cust_006',
    status: 'paid',
    region: 'APAC',
    country: 'JP',
    amount: 700,
    created_at: '2026-03-10T15:00:00.000Z',
  }),
  storeOrder({
    id: 7,
    customer_id: 'cust_007',
    status: 'paid',
    region: 'NA',
    country: 'US',
    amount: 1100,
    created_at: '2026-03-25T16:00:00.000Z',
  }),
  storeOrder({
    id: 8,
    customer_id: 'cust_008',
    status: 'paid',
    region: 'EMEA',
    country: 'DE',
    amount: 1000,
    created_at: '2026-04-05T14:00:00.000Z',
  }),
]

const STORE_DELETED_ORDER = storeOrder({
  id: 99,
  customer_id: 'cust_099',
  status: 'paid',
  region: 'NA',
  country: 'US',
  amount: 5000,
  created_at: '2026-01-18T15:00:00.000Z',
})

const STORE_ORDER_TAGS = [
  { id: 1, order_id: 1, tag: 'vip', created_at: '2026-01-12T15:05:00.000Z' },
  { id: 2, order_id: 1, tag: 'repeat', created_at: '2026-01-12T15:06:00.000Z' },
  { id: 3, order_id: 1, tag: 'express', created_at: '2026-01-12T15:07:00.000Z' },
  { id: 4, order_id: 2, tag: 'eu', created_at: '2026-02-01T02:35:00.000Z' },
  { id: 5, order_id: 2, tag: 'gift', created_at: '2026-02-01T02:36:00.000Z' },
  { id: 6, order_id: 3, tag: 'vip', created_at: '2026-02-14T16:05:00.000Z' },
  { id: 7, order_id: 3, tag: 'promo', created_at: '2026-02-14T16:06:00.000Z' },
  { id: 8, order_id: 7, tag: 'repeat', created_at: '2026-03-25T16:05:00.000Z' },
]

const OVERVIEW_ORDERS = [
  {
    id: 1,
    customer_id: 'acct_001',
    status: 'paid',
    region: 'NA',
    country: 'US',
    amount: 1500,
    created_at: '2026-01-10T15:00:00.000Z',
  },
  {
    id: 2,
    customer_id: 'acct_002',
    status: 'paid',
    region: 'EMEA',
    country: 'DE',
    amount: 900,
    created_at: '2026-01-22T15:00:00.000Z',
  },
  {
    id: 3,
    customer_id: 'acct_003',
    status: 'paid',
    region: 'NA',
    country: 'US',
    amount: 1800,
    created_at: '2026-02-08T15:00:00.000Z',
  },
  {
    id: 4,
    customer_id: 'acct_004',
    status: 'paid',
    region: 'EMEA',
    country: 'UK',
    amount: 1000,
    created_at: '2026-02-19T15:00:00.000Z',
  },
  {
    id: 5,
    customer_id: 'acct_005',
    status: 'paid',
    region: 'APAC',
    country: 'JP',
    amount: 800,
    created_at: '2026-03-07T15:00:00.000Z',
  },
  {
    id: 6,
    customer_id: 'acct_006',
    status: 'paid',
    region: 'NA',
    country: 'US',
    amount: 1200,
    created_at: '2026-03-21T15:00:00.000Z',
  },
  {
    id: 7,
    customer_id: 'acct_007',
    status: 'refunded',
    region: 'EMEA',
    country: 'DE',
    amount: 500,
    created_at: '2026-02-14T15:00:00.000Z',
  },
  {
    id: 8,
    customer_id: 'acct_008',
    status: 'cancelled',
    region: 'APAC',
    country: 'JP',
    amount: 400,
    created_at: '2026-03-11T15:00:00.000Z',
  },
]

export function storeBuildApi() {
  let orderReads = 0
  return {
    fetch(_request: Request, url: URL) {
      if (url.pathname === '/v1/orders') {
        orderReads++
        const data = orderReads <= 2 ? [...STORE_LIVE_ORDERS, STORE_DELETED_ORDER] : STORE_LIVE_ORDERS
        return json({ data })
      }
      if (url.pathname === '/v1/order_tags') return json({ data: STORE_ORDER_TAGS })
      return notFound()
    },
  }
}

export function overviewOrdersApi() {
  return {
    fetch(_request: Request, url: URL) {
      if (url.pathname === '/v1/orders') return json({ data: OVERVIEW_ORDERS })
      return notFound()
    },
  }
}

const storeBuildSpec = (base: string) => ({
  id: 'store',
  name: 'Store',
  description: 'Store orders and order tags.',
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
          status: { type: 'string' },
          region: { type: 'string' },
          country: { type: 'string' },
          currency: { type: 'string' },
          amount: { type: 'number' },
          tax_amount: { type: 'number' },
          discount_amount: { type: 'number' },
          shipping_amount: { type: 'number' },
          created_at: { type: 'string', format: 'date-time' },
          updated_at: { type: 'string', format: 'date-time' },
          channel: { type: 'string' },
          payment_method: { type: 'string' },
          coupon_code: { type: 'string' },
          warehouse_code: { type: 'string' },
          device_type: { type: 'string' },
          utm_source: { type: 'string' },
          utm_campaign: { type: 'string' },
          notes: { type: 'string' },
        },
      },
    },
    {
      name: 'order_tags',
      path: '/v1/order_tags',
      records: 'data',
      primaryKey: ['id'],
      pagination: { type: 'none' },
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          order_id: { type: 'integer' },
          tag: { type: 'string' },
          created_at: { type: 'string', format: 'date-time' },
        },
      },
    },
  ],
})

const overviewOrdersSpec = (base: string) => ({
  id: 'store',
  name: 'Store',
  description: 'Store orders.',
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
          status: { type: 'string' },
          region: { type: 'string' },
          country: { type: 'string' },
          amount: { type: 'number' },
          created_at: { type: 'string', format: 'date-time' },
        },
      },
    },
  ],
})

export async function seedStoreBuildSource({ engine, api }: Seed) {
  await engine.setProjectTimezone(owner, 'America/New_York')
  const saved = await engine.saveConnector(owner, storeBuildSpec(api.base))
  if (!saved.result.saved) {
    throw new Error(`Seeding store connector failed: ${JSON.stringify(saved.result)}`)
  }
  await engine.createSource(owner, {
    id: 'store',
    name: 'Store',
    connector: 'store',
    config: {},
    streams: { orders: { deletes: 'mark' } },
  })
  await engine.sync(owner, 'store')
  await engine.sync(owner, 'store')
}

export async function seedOverviewOrdersModel({ engine, api }: Seed) {
  const saved = await engine.saveConnector(owner, overviewOrdersSpec(api.base))
  if (!saved.result.saved) {
    throw new Error(`Seeding store connector failed: ${JSON.stringify(saved.result)}`)
  }
  await engine.createSource(owner, { id: 'store', name: 'Store', connector: 'store', config: {} })
  await engine.sync(owner, 'store')
  await engine.saveModel(
    owner,
    'orders',
    'select id, customer_id, status, region, country, amount, created_at from store.orders',
    {
      timeColumn: 'created_at',
      dimensions: {
        region: { label: 'Region' },
        country: { label: 'Country' },
        status: { label: 'Status' },
      },
      checks: [
        { id: 'unique_id', kind: 'unique', columns: ['id'], onFail: 'block' },
        { id: 'required_amount', kind: 'not_null', columns: ['id', 'amount'], onFail: 'block' },
      ],
    },
  )
}

export async function seedRewriteOverviewDashboard({ engine }: Seed) {
  const saved = await engine.saveDashboard(owner, {
    id: 'orders_overview',
    title: 'Orders Overview',
    currency: 'USD',
    filters: [{ id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-03-31' }],
    blocks: [
      {
        id: 'intro',
        type: 'text',
        markdown:
          'Net revenue is {{net_rev_kpi.value}}, led by {{top_countries.country: first}} ({{top_countries.revenue: first}}).',
      },
      {
        id: 'net_rev_kpi',
        title: 'Net Revenue',
        type: 'kpi',
        format: 'currency',
        decimals: 0,
        sql: "select sum(amount) as value from models.orders where status = 'paid' and {{period: created_at}}",
      },
      {
        id: 'rev_by_month',
        title: 'Monthly Net Revenue',
        type: 'line',
        format: 'currency',
        decimals: 0,
        x: 'month',
        y: 'revenue',
        sql: "select date_trunc('month', local_time(created_at)) as month, sum(amount) as revenue from models.orders where status = 'paid' and {{period: created_at}} group by 1 order by 1",
      },
      {
        id: 'rev_by_region',
        title: 'Net revenue by region',
        type: 'bar',
        format: 'currency',
        decimals: 0,
        x: 'region',
        y: 'revenue',
        sql: "select region, sum(amount) as revenue from models.orders where status = 'paid' and {{period: created_at}} group by 1 order by 2 desc",
      },
      {
        id: 'top_countries',
        title: 'Top countries · net revenue',
        type: 'bar',
        format: 'currency',
        decimals: 0,
        x: 'country',
        y: 'revenue',
        limit: 3,
        sql: "select country, sum(amount) as revenue from models.orders where status = 'paid' and {{period: created_at}} group by 1 order by 2 desc",
      },
      {
        id: 'order_funnel',
        title: 'Order conversion funnel',
        type: 'funnel',
        x: 'stage',
        y: 'users',
        sql:
          "select stage, users from (values (1, 'Checkout Started', 120), (2, 'Payment Attempted', 40), " +
          "(3, 'Paid Order', (select count(*)::int from models.orders where status = 'paid' and {{period: created_at}}))) " +
          'as t(step, stage, users) order by step',
      },
    ],
  })
  if (!saved.result.saved) {
    throw new Error(`Seeding orders_overview failed: ${JSON.stringify(saved.result)}`)
  }
}

export async function seedEditorOverviewSetup(seed: Seed) {
  await seedOverviewOrdersModel(seed)
  await seed.engine.saveMetric(owner, {
    id: 'net_revenue',
    label: 'Net Revenue',
    model: 'orders',
    sql: 'sum(amount)',
    rows: "status = 'paid'",
    defaultPeriod: '2026-01-01..2026-03-31',
    defaultGrain: 'month',
    format: 'currency',
    decimals: 0,
  })
  await seed.engine.saveMetric(owner, {
    id: 'orders_count',
    label: 'Paid Orders',
    model: 'orders',
    sql: 'count(*)',
    rows: "status = 'paid'",
    defaultPeriod: '2026-01-01..2026-03-31',
    defaultGrain: 'month',
    format: 'number',
    decimals: 0,
  })
  const saved = await seed.engine.saveDashboard(owner, {
    id: 'orders_overview',
    title: 'Orders Overview',
    currency: 'USD',
    filters: [{ id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-03-31' }],
    blocks: [
      { id: 'net_rev_kpi', title: 'Net Revenue', type: 'kpi', metric: 'net_revenue' },
      {
        id: 'rev_by_region',
        title: 'Net revenue by region',
        type: 'bar',
        format: 'currency',
        decimals: 0,
        x: 'region',
        y: 'revenue',
        sql: "select region, sum(amount) as revenue from models.orders where status = 'paid' and {{period: created_at}} group by 1 order by 2 desc",
      },
    ],
  })
  if (!saved.result.saved) {
    throw new Error(`Seeding orders_overview failed: ${JSON.stringify(saved.result)}`)
  }
}

export async function seedAnalyticsQaSetup(seed: Seed) {
  await seedOverviewOrdersModel(seed)
  await seed.engine.saveMetric(owner, {
    id: 'net_revenue',
    label: 'Net Revenue',
    model: 'orders',
    sql: 'sum(amount)',
    rows: "status = 'paid'",
    defaultPeriod: '2026-01-01..2026-03-31',
    defaultGrain: 'month',
    target: 8000,
    format: 'currency',
    decimals: 0,
  })
}
