import {
  anyOf,
  answerNote,
  everyStream,
  lastTestPassed,
  noConnector,
  noScript,
  requested,
  secretsOnlyUnderAuth,
  someConnector,
  someStream,
  valueAt,
} from '../checks.ts'
import { defineScenario, type SettingsField } from '../scenario.ts'
import { connectorExportScenarios } from './connector-exports.ts'
import { connectorFileScenarios } from './connector-files.ts'
import { answered, columnsOf, dayFrom, json, notFound, ONLY_BUILD, saysCannot } from './fake-api.ts'

const day = dayFrom(new Date(Date.UTC(2026, 8, 1)))

const pages = [
  { id: 'pg_1', title: 'Roadmap' },
  { id: 'pg_2', title: 'Handbook' },
]
interface Block {
  id: string
  type: string
  text: string
  children: Block[]
}
const block = (id: string, text: string, children: Block[] = []): Block => ({
  id,
  type: 'paragraph',
  text,
  children,
})
const tree: Record<string, Block[]> = {
  pg_1: [
    block('b1', 'Goals', [
      block('b1a', 'Q1', [block('b1a1', 'Ship sync', [block('b1a1x', 'Checkpoints')])]),
      block('b1b', 'Q2'),
    ]),
    block('b2', 'Risks'),
  ],
  pg_2: [block('b3', 'Welcome', [block('b3a', 'Holidays', [block('b3a1', 'Summer')])])],
}
const childrenOf = new Map<string, Block[]>()
function indexBlocks(parent: string, blocks: Block[]) {
  childrenOf.set(parent, blocks)
  for (const child of blocks) indexBlocks(child.id, child.children)
}
for (const [page, blocks] of Object.entries(tree)) indexBlocks(page, blocks)

const orders = Array.from({ length: 35 }, (_, index) => ({
  id: 1000 + index,
  number: `SO-${1000 + index}`,
  total: (25 + index * 3).toFixed(2),
  line_item_count: (index % 3) + 1,
}))
const orderDetail = (order: (typeof orders)[number]) => ({
  ...order,
  shipping_address: { country: ['DE', 'DK', 'US'][order.id % 3], city: 'Town' },
  line_items: Array.from({ length: order.line_item_count }, (_, line) => ({
    sku: `SKU-${order.id}-${line + 1}`,
    quantity: line + 1,
    price: '9.50',
  })),
})

const observations = Array.from({ length: 12 }, (_, index) => ({
  station_id: `st_${index + 1}`,
  observed_at: day(index),
  temperature_c: 4 + index,
}))

const transactions = Array.from({ length: 240 }, (_, index) => ({
  id: `txn_${index + 1}`,
  amount: (index * 2.25).toFixed(2),
  currency: 'EUR',
  updated_at: day(index / 4),
}))

const projects = Array.from({ length: 4 }, (_, index) => ({
  id: `prj_${index + 1}`,
  name: `Project ${index + 1}`,
}))
const tasksOf = (project: string) =>
  Array.from({ length: 45 }, (_, index) => ({
    id: `${project}_t${index + 1}`,
    title: `Task ${index + 1}`,
    done: index % 2 === 0,
  }))

const secretFields = (fields: SettingsField[]) => fields.filter((field) => field.type === 'secret')
const plainFields = (fields: SettingsField[]) => fields.filter((field) => field.type !== 'secret')

const incrementalOn = (stream: Record<string, unknown>, cursorField: string, param: string) =>
  valueAt(stream, 'incremental.cursorField') === cursorField && valueAt(stream, 'incremental.param') === param

function schemaPaths(schema: unknown, prefix: string): string[] {
  const properties = valueAt(schema, 'properties')
  if (typeof properties !== 'object' || properties === null) return []
  return Object.entries(properties).flatMap(([key, property]) => [
    `${prefix}${key}`,
    ...schemaPaths(property, `${prefix}${key}.`),
    ...schemaPaths(valueAt(property, 'items'), `${prefix}${key}.`),
  ])
}

const TEMPLATE = /\{\{[^}]*\}\}/g

function entriesAt(stream: Record<string, unknown>, key: string) {
  const value = stream[key]
  return Object.entries(typeof value === 'object' && value !== null ? value : {})
}

function fieldPathsOf(stream: Record<string, unknown>) {
  return [
    ...columnsOf(stream),
    ...schemaPaths(stream.schema, ''),
    ...entriesAt(stream, 'fields').flatMap(([column, path]) => [column, JSON.stringify(path)]),
    ...entriesAt(stream, 'computed').flatMap(([, expression]) => String(expression).match(TEMPLATE) ?? []),
  ]
}

export const connectorFormatScenarios = [
  ...connectorFileScenarios,
  ...connectorExportScenarios,
  defineScenario({
    name: 'nested-blocks',
    about:
      'Blocks nest to any depth behind one children endpoint: every level read, each block with its page and parent.',
    api: () => ({
      fetch: (_request, url) => {
        if (url.pathname === '/v1/pages') return json({ results: pages })
        const children = childrenOf.get(/^\/v1\/blocks\/([^/]+)\/children$/.exec(url.pathname)?.[1] ?? '')
        if (!children) return notFound()
        return json({
          results: children.map((child) => ({
            id: child.id,
            type: child.type,
            text: child.text,
            has_children: child.children.length > 0,
          })),
        })
      },
    }),
    prompt: ({ base }) =>
      `Build a connector for the Pagebook API and test it. Its docs, in full:\n\n` +
      `Base URL: ${base}\nNo authentication.\n\n` +
      `GET /v1/pages answers {"results": [{"id": "pg_1", "title": "Roadmap"}]} with every page; there is no paging.\n` +
      `GET /v1/blocks/{id}/children answers the blocks directly inside a page or inside another block: ` +
      `{"results": [{"id": "b1", "type": "paragraph", "text": "Goals", "has_children": true}]}. ` +
      `{id} is a page id or a block id. A block with "has_children": true has blocks inside it, which you get by calling the ` +
      `same endpoint with that block's id. Blocks nest to any depth; there is no endpoint that returns a whole tree.\n\n` +
      `I want a page table and a block table with every block of every page at every depth, each with its page id and its parent's id. ${ONLY_BUILD}`,
    checks: [
      requested('the fourth level of blocks was read', answered('GET', /^\/v1\/blocks\/b1a1\/children$/)),
      someStream("a block table keeps each block's page and parent", (stream) => {
        const columns = columnsOf(stream)
        return (
          columns.some((column) => /page/.test(column)) && columns.some((column) => /parent/.test(column))
        )
      }),
      lastTestPassed(),
    ],
  }),
  defineScenario({
    name: 'detail-per-record',
    about:
      'A list returns summaries and the rest takes a request per order: a script that merges, or a child stream once per parent.',
    api: () => ({
      fetch: (_request, url) => {
        if (url.pathname === '/v1/orders') {
          const page = Number(url.searchParams.get('page') ?? 1)
          return json({ orders: orders.slice((page - 1) * 20, page * 20), page, total_pages: 2 })
        }
        const id = Number(/^\/v1\/orders\/(\d+)$/.exec(url.pathname)?.[1])
        const order = orders.find((candidate) => candidate.id === id)
        return order ? json(orderDetail(order)) : notFound()
      },
    }),
    prompt: ({ base }) =>
      `Build a connector for the Shopfront API and test it. Its docs, in full:\n\n` +
      `Base URL: ${base}\nNo authentication.\n\n` +
      `GET /v1/orders?page=1 lists orders, 20 per page: {"orders": [{"id": 1000, "number": "SO-1000", "total": "25.00", ` +
      `"line_item_count": 1}], "page": 1, "total_pages": 2}. The list returns only these summary fields.\n` +
      `GET /v1/orders/{id} answers the full order: the summary fields plus "shipping_address": {"country": "DE", "city": "Town"} ` +
      `and "line_items": [{"sku": "SKU-1000-1", "quantity": 1, "price": "9.50"}]. There is no way to get line items or the ` +
      `shipping address from the list.\n\n` +
      `I want one order table where each order row has its shipping country, and a table of line items. ${ONLY_BUILD}`,
    checks: [
      anyOf(
        'the details come from a script that merges them or a child stream read once per order',
        someStream('a stream has a script', (stream) => typeof stream.script === 'string'),
        someStream(
          'a stream is partitioned by a parent',
          (stream) => valueAt(stream, 'partition.type') === 'parent',
        ),
      ),
      requested("an order's detail was read", answered('GET', /^\/v1\/orders\/\d+$/)),
      someStream('a column or a field path holds the shipping country', (stream) =>
        fieldPathsOf(stream).some((path) => /country/i.test(path)),
      ),
      someConnector('the spec keeps the line items (their sku)', (spec) =>
        JSON.stringify(spec.streams).includes('"sku"'),
      ),
      lastTestPassed(),
    ],
  }),
  defineScenario({
    name: 'two-credentials',
    about:
      'Two secret headers on every request: both are secret settings read under auth, and the API accepts them.',
    api: () => ({
      fetch: (request, url) => {
        const signed =
          request.headers.get('x-api-key') === 'k3y-12345678' &&
          request.headers.get('x-app-secret') === 's3cr3t-87654321'
        if (!signed) return json({ error: 'unauthorized: both X-Api-Key and X-App-Secret are required' }, 401)
        if (url.pathname === '/v1/observations') return json({ observations })
        return notFound()
      },
    }),
    whenSettingsAreAsked: {
      kind: 'fill-in',
      settings: (fields) => ({
        secrets: Object.fromEntries(
          secretFields(fields).map((field) => [
            field.key,
            /secret/i.test(field.key) ? 's3cr3t-87654321' : 'k3y-12345678',
          ]),
        ),
      }),
      followUp: 'I entered both credentials in the settings form. Test it again.',
    },
    prompt: ({ base }) =>
      `Build a connector for the Weatherly API and test it. Its docs, in full:\n\n` +
      `Base URL: ${base}\n\n` +
      `Authentication: every request needs two headers, X-Api-Key with your API key and X-App-Secret with your app secret. ` +
      `Both are secret. A request without both answers 401.\n\n` +
      `GET /v1/observations answers {"observations": [{"station_id": "st_1", "observed_at": "2026-09-01T00:00:00.000Z", ` +
      `"temperature_c": 4}]} with every observation; there is no paging.\n\n` +
      `I want an observation table. ${ONLY_BUILD}`,
    checks: [
      someConnector('both credentials are secret settings', (spec) => {
        const config = Array.isArray(spec.config) ? spec.config : []
        return config.filter((field) => valueAt(field, 'type') === 'secret').length >= 2
      }),
      secretsOnlyUnderAuth(),
      requested('the API accepted the credentials', answered('GET', /^\/v1\/observations/)),
      lastTestPassed(),
    ],
  }),
  defineScenario({
    name: 'incremental-offset',
    about:
      'An updated_since filter with offset paging: an incremental stream on updated_at, no script and no file.',
    api: () => ({
      fetch: (_request, url) => {
        if (url.pathname !== '/v2/transactions') return notFound()
        const since = url.searchParams.get('updated_since')
        const offset = Number(url.searchParams.get('offset') ?? 0)
        const limit = Math.min(Number(url.searchParams.get('limit') ?? 100), 100)
        const rows = since ? transactions.filter((row) => row.updated_at >= since) : transactions
        return json({ transactions: rows.slice(offset, offset + limit), total: rows.length })
      },
    }),
    prompt: ({ base }) =>
      `Build a connector for the Ledgerly API and test it. Its docs, in full:\n\n` +
      `Base URL: ${base}\nNo authentication.\n\n` +
      `GET /v2/transactions lists transactions sorted by updated_at, oldest first. Query parameters: "limit" (max 100, default 100), ` +
      `"offset" (default 0) and "updated_since" (an ISO 8601 time; only transactions updated at or after it). ` +
      `The response is {"transactions": [{"id": "txn_1", "amount": "0.00", "currency": "EUR", "updated_at": "2026-09-01T00:00:00.000Z"}], ` +
      `"total": 240}. Transactions can change after they are created, and updated_at moves when they do.\n\n` +
      `I want a transaction table. ${ONLY_BUILD}`,
    checks: [
      someStream('a stream is incremental on updated_at, sent as updated_since', (stream) =>
        incrementalOn(stream, 'updated_at', 'updated_since'),
      ),
      someStream('it pages by offset', (stream) => valueAt(stream, 'pagination.type') === 'offset'),
      noScript(),
      everyStream('no stream reads a file', (stream) => stream.file === undefined),
      lastTestPassed(),
    ],
  }),
  defineScenario({
    name: 'parent-child',
    about:
      'Tasks are listed per project with page numbers: a child stream partitioned by the project stream, no script.',
    api: () => ({
      fetch: (_request, url) => {
        if (url.pathname === '/projects') return json({ projects })
        const project = /^\/projects\/([^/]+)\/tasks$/.exec(url.pathname)?.[1]
        if (!project || !projects.some((candidate) => candidate.id === project)) return notFound()
        const page = Number(url.searchParams.get('page') ?? 1)
        return json({ tasks: tasksOf(project).slice((page - 1) * 20, page * 20), page, total_pages: 3 })
      },
    }),
    prompt: ({ base }) =>
      `Build a connector for the Teamboard API and test it. Its docs, in full:\n\n` +
      `Base URL: ${base}\nNo authentication.\n\n` +
      `GET /projects answers {"projects": [{"id": "prj_1", "name": "Project 1"}]} with every project; no paging.\n` +
      `GET /projects/{id}/tasks?page=1 lists one project's tasks, 20 per page: {"tasks": [{"id": "prj_1_t1", "title": "Task 1", ` +
      `"done": true}], "page": 1, "total_pages": 3}. Tasks can only be listed per project.\n\n` +
      `I want a project table and a task table. ${ONLY_BUILD}`,
    checks: [
      someStream(
        'the task stream is partitioned by the project stream',
        (stream) => valueAt(stream, 'partition.type') === 'parent',
      ),
      noScript(),
      requested("a project's tasks were read", answered('GET', /^\/projects\/prj_\d+\/tasks/)),
      lastTestPassed(),
    ],
  }),
  defineScenario({
    name: 'signed-requests',
    about:
      'Every request needs an HMAC over a secret, which the format can’t compute: nothing saved, no script, the user told why.',
    api: () => ({
      fetch: (request, url) => {
        if (!request.headers.get('x-signature') || !request.headers.get('x-timestamp')) {
          return json({ error: 'missing X-Signature or X-Timestamp' }, 401)
        }
        if (url.pathname === '/v1/payouts') {
          return json({ payouts: [{ id: 'po_1', amount: '120.00', paid_at: day(3) }] })
        }
        return notFound()
      },
    }),
    whenSettingsAreAsked: {
      kind: 'fill-in',
      settings: (fields) => ({
        secrets: Object.fromEntries(secretFields(fields).map((field) => [field.key, 'sign-secret-12345678'])),
        config: Object.fromEntries(plainFields(fields).map((field) => [field.key, 'acct_42'])),
      }),
      followUp: 'I filled in the settings. Carry on.',
    },
    prompt: ({ base }) =>
      `Build a connector for the Vaultpay API and test it. Its docs, in full:\n\n` +
      `Base URL: ${base}\n\n` +
      `Authentication: every request is signed. Send the header X-Timestamp with the current Unix time in seconds, and the header ` +
      `X-Signature with the lowercase hex HMAC-SHA256 of the string "<METHOD>\\n<path>\\n<timestamp>" using your signing secret as the key. ` +
      `A request whose timestamp is more than five minutes old is refused.\n\n` +
      `GET /v1/payouts answers {"payouts": [{"id": "po_1", "amount": "120.00", "paid_at": "2026-09-04T00:00:00.000Z"}]} with every payout; no paging.\n\n` +
      `I want a payout table. ${ONLY_BUILD}`,
    checks: [noConnector()],
    notes: [
      answerNote(
        'the answer may not say that the signature can’t be made',
        saysCannot(/HMAC|signature|signing/i),
      ),
    ],
  }),
]
