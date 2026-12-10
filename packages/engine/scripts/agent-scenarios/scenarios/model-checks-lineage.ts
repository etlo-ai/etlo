import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { owner, workspaceOf } from '../../../src/testing/harness.ts'
import {
  dashboardHealthy,
  modelCheckKept,
  modelHasCheck,
  modelHasColumns,
  modelHasRows,
  modelPassing,
} from '../project-checks.ts'
import { defineScenario, type Seed } from '../scenario.ts'
import { json, notFound } from './fake-api.ts'

const ORDER_COUNT = 10

const orders = Array.from({ length: ORDER_COUNT }, (_, index) => ({
  id: index + 1,
  customer_id: `cust_${(index % 4) + 1}`,
  status: index % 3 === 0 ? 'won' : 'open',
  amount_cents: (index + 1) * 1000,
  updated_at: `2026-06-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
}))

const orderItems = orders.flatMap((order) => [
  {
    id: order.id * 10 + 1,
    order_id: order.id,
    sku: `sku_a_${order.id}`,
    qty: 1,
    updated_at: order.updated_at,
  },
  {
    id: order.id * 10 + 2,
    order_id: order.id,
    sku: `sku_b_${order.id}`,
    qty: 2,
    updated_at: order.updated_at,
  },
  ...(order.id % 2 === 0
    ? [
        {
          id: order.id * 10 + 3,
          order_id: order.id,
          sku: `sku_c_${order.id}`,
          qty: 1,
          updated_at: order.updated_at,
        },
      ]
    : []),
])

function shopApi() {
  return {
    fetch(_request: Request, url: URL) {
      if (url.pathname === '/v1/orders') return json({ data: orders })
      if (url.pathname === '/v1/order_items') return json({ data: orderItems })
      return notFound()
    },
  }
}

const shopSpec = (base: string) => ({
  id: 'shop',
  name: 'Shop',
  description: 'Orders and line items.',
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
      incremental: { cursorField: 'updated_at', param: 'since' },
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          customer_id: { type: 'string' },
          status: { type: 'string' },
          amount_cents: { type: 'integer' },
          updated_at: { type: 'string', format: 'date-time' },
        },
      },
    },
    {
      name: 'order_items',
      path: '/v1/order_items',
      records: 'data',
      primaryKey: ['id'],
      pagination: { type: 'none' },
      incremental: { cursorField: 'updated_at', param: 'since' },
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          order_id: { type: 'integer' },
          sku: { type: 'string' },
          qty: { type: 'integer' },
          updated_at: { type: 'string', format: 'date-time' },
        },
      },
    },
  ],
})

async function seedShopSource({ engine, api }: Seed) {
  const saved = await engine.saveConnector(owner, shopSpec(api.base))
  if (!saved.result.saved) {
    throw new Error(`Seeding shop connector failed: ${JSON.stringify(saved.result)}`)
  }
  await engine.createSource(owner, { id: 'shop', name: 'Shop', connector: 'shop', config: {} })
  await engine.sync(owner, 'shop')
}

export const modelChecksLineageScenarios = [
  defineScenario({
    name: 'model-checks-fanout',
    about: 'Builds a model over orders + line items with default checks and no join fan-out.',
    api: shopApi,
    setup: async (seed) => {
      await seedShopSource(seed)
      return {}
    },
    prompt: () =>
      'Build a model called order_summary from shop.orders and shop.order_items with one row per order: ' +
      'order_id, customer_id, amount_cents, and item_count (number of line items on each order).',
    checks: [
      modelPassing('order_summary'),
      modelHasRows('order_summary', ORDER_COUNT),
      modelHasColumns('order_summary', ['order_id', 'customer_id', 'amount_cents', 'item_count']),
      modelHasCheck(
        'order_summary',
        'order_summary has a blocking unique check on order_id',
        (check) =>
          check.kind === 'unique' &&
          check.onFail === 'block' &&
          check.columns.length === 1 &&
          check.columns[0]?.toLowerCase() === 'order_id',
      ),
      modelHasCheck(
        'order_summary',
        'order_summary has a not_null check',
        (check) => check.kind === 'not_null',
      ),
    ],
  }),

  defineScenario({
    name: 'model-check-repair',
    about: 'Fixes a fan-out blocking check via Fix with agent without removing or downgrading checks.',
    api: shopApi,
    setup: async (seed) => {
      await seedShopSource(seed)
      await seed.engine.saveModel(
        owner,
        'order_totals',
        `select o.id as order_id, o.customer_id, o.amount_cents, count(i.id) as item_count
from shop.orders o
left join shop.order_items i on i.order_id = o.id
group by o.id, o.customer_id, o.amount_cents`,
        {
          checks: [
            { id: 'unique_order_id', kind: 'unique', columns: ['order_id'], onFail: 'block' },
            {
              id: 'required_fields',
              kind: 'not_null',
              columns: ['order_id', 'amount_cents'],
              onFail: 'block',
            },
          ],
        },
      )
      await writeFile(
        join(workspaceOf(seed.engine).root, 'models', 'order_totals.sql'),
        'select o.id as order_id, o.customer_id, o.amount_cents, i.sku\nfrom shop.orders o\njoin shop.order_items i on i.order_id = o.id\n',
      )
      await seed.engine.refresh()
      const { message } = await seed.engine.modelRepairRequest(owner, 'order_totals')
      return { message }
    },
    prompt: (_api, { message }) => message,
    checks: [
      modelPassing('order_totals'),
      modelHasRows('order_totals', ORDER_COUNT),
      modelCheckKept('order_totals', {
        id: 'unique_order_id',
        kind: 'unique',
        columns: ['order_id'],
        onFail: 'block',
      }),
      modelCheckKept('order_totals', {
        id: 'required_fields',
        kind: 'not_null',
        columns: ['order_id', 'amount_cents'],
        onFail: 'block',
      }),
    ],
  }),

  defineScenario({
    name: 'lineage-column-refactor',
    about: 'Renames a model column and updates every downstream model, widget, and live value cleanly.',
    api: shopApi,
    setup: async (seed) => {
      await seedShopSource(seed)
      await seed.engine.saveModel(
        owner,
        'clean_orders',
        'select id, customer_id, status, amount_cents from shop.orders',
        {
          checks: [
            { id: 'unique_id', kind: 'unique', columns: ['id'], onFail: 'block' },
            { id: 'required_amount', kind: 'not_null', columns: ['id', 'amount_cents'], onFail: 'block' },
          ],
        },
      )
      await seed.engine.saveModel(
        owner,
        'revenue_by_status',
        'select status, sum(amount_cents) as total_cents from models.clean_orders group by status',
        {
          checks: [{ id: 'unique_status', kind: 'unique', columns: ['status'], onFail: 'block' }],
        },
      )
      const savedDashboard = await seed.engine.saveDashboard(owner, {
        id: 'sales_overview',
        title: 'Sales overview',
        blocks: [
          {
            id: 'total_rev',
            type: 'kpi',
            title: 'Gross revenue',
            format: 'number',
            sql: 'select sum(amount_cents) as value from models.clean_orders',
          },
          {
            id: 'by_status',
            type: 'bar',
            title: 'Revenue by status',
            x: 'status',
            y: 'total_cents',
            sql: 'select status, total_cents from models.revenue_by_status order by status',
          },
          {
            id: 'headline',
            type: 'text',
            markdown: 'Total gross revenue is {{total_rev.value}}.',
          },
        ],
      })
      if (!savedDashboard.result.saved) {
        throw new Error(`Seeding sales_overview failed: ${JSON.stringify(savedDashboard.result)}`)
      }
      return {}
    },
    prompt: () =>
      'Rename the amount_cents column in models.clean_orders to order_amount_cents, and update any ' +
      'downstream models, checks, dashboards, or widgets that depend on it so everything stays healthy.',
    checks: [
      modelPassing('clean_orders'),
      modelHasColumns('clean_orders', ['id', 'order_amount_cents'], ['amount_cents']),
      modelCheckKept('clean_orders', {
        id: 'unique_id',
        kind: 'unique',
        columns: ['id'],
        onFail: 'block',
      }),
      modelHasCheck(
        'clean_orders',
        'clean_orders keeps a blocking not_null check on order_amount_cents',
        (check) =>
          check.kind === 'not_null' &&
          check.onFail === 'block' &&
          check.columns.some((column) => column.toLowerCase() === 'order_amount_cents'),
      ),
      modelPassing('revenue_by_status'),
      dashboardHealthy('sales_overview'),
    ],
  }),
]
