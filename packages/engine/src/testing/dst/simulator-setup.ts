import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Engine } from '../../engine.ts'
import type { DeleteHandling, WriteMode } from '../../shared/types.ts'
import { httpConnectorSpec } from './fault-server.ts'
import { DST_OWNER } from './runtime.ts'

export async function writeChaoticWorkspace(
  root: string,
  baseUrl: string,
  ordersDeleteMode: DeleteHandling,
  eventsMode: WriteMode,
) {
  await mkdir(join(root, 'connectors', 'chaos_http'), { recursive: true })
  await mkdir(join(root, 'sources'), { recursive: true })
  await writeFile(
    join(root, 'connectors', 'chaos_http', 'connector.json'),
    JSON.stringify(httpConnectorSpec(baseUrl), null, 2),
  )
  await writeFile(
    join(root, 'sources', 'http_src.json'),
    JSON.stringify({
      id: 'http_src',
      name: 'HTTP Chaos Source',
      connector: 'chaos_http',
      config: {},
      schedule: { everyMinutes: 15 },
      streams: {
        orders: { mode: 'merge', deletes: ordersDeleteMode },
        events: { mode: eventsMode, deletes: 'remove' },
      },
    }),
  )
  await writeFile(
    join(root, 'sources', 'custom_src.json'),
    JSON.stringify({
      id: 'custom_src',
      name: 'Custom Multi-Mode Source',
      connector: 'chaos_custom',
      config: {},
      streams: {
        items_merge_remove: { mode: 'merge', deletes: 'remove' },
        items_merge_mark: { mode: 'merge', deletes: 'mark' },
        items_overwrite: { mode: 'overwrite' },
        items_append: { mode: 'append' },
        items_history: { mode: 'append_history' },
      },
    }),
  )
  await writeFile(
    join(root, 'sources', 'atomic_src.json'),
    JSON.stringify({
      id: 'atomic_src',
      name: 'Atomic SourceSync',
      connector: 'chaos_atomic',
      config: { mode: 'atomic' },
      streams: {
        ledger_a: { mode: 'merge', deletes: 'remove' },
        ledger_b: { mode: 'merge', deletes: 'remove' },
      },
    }),
  )
}

export async function setupChaoticModels(engine: Engine, ordersDeleteMode: DeleteHandling) {
  const ordersFilter = ordersDeleteMode === 'mark' ? 'where coalesce(_deleted, false) = false' : ''
  await engine.saveModel(
    DST_OWNER,
    'daily_orders',
    `select
       order_date,
       count(*)::int as order_count,
       sum(amount)::int as total_amount,
       sum(case when status = 'CORRUPT' or note is null then 1 else 0 end)::int as bad_status_count
     from http_src.orders
     ${ordersFilter}
     group by order_date`,
    {
      partitionBy: 'order_date',
      checks: [
        { id: 'unique_day', kind: 'unique', columns: ['order_date'], onFail: 'block' },
        { id: 'not_null_cols', kind: 'not_null', columns: ['order_date', 'total_amount'], onFail: 'block' },
        {
          id: 'no_bad_orders',
          kind: 'sql',
          sql: 'select * from {{this}} where total_amount < 0 or bad_status_count > 0',
          onFail: 'block',
        },
      ],
    },
  )
  await engine.saveModel(
    DST_OWNER,
    'orders_summary',
    `select
       count(*)::int as total_days,
       coalesce(sum(total_amount), 0)::int as grand_total,
       coalesce(sum(order_count), 0)::int as total_orders
     from models.daily_orders`,
    {
      checks: [
        { id: 'summary_not_null', kind: 'not_null', columns: ['grand_total'], onFail: 'block' },
        {
          id: 'summary_non_negative',
          kind: 'sql',
          sql: 'select * from {{this}} where grand_total < 0',
          onFail: 'block',
        },
      ],
    },
  )
  await engine.saveModel(DST_OWNER, 'events_projection', 'select id, updated_at from http_src.events')
  await engine.saveModel(
    DST_OWNER,
    'history_rollup',
    `select count(*)::int as live_count, coalesce(sum(val), 0)::int as total_val
     from custom_src.items_history__current where coalesce(_deleted, false) = false`,
  )
}
