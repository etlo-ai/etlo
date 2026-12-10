import { lastTestPassed, noScript, requested, someConnector, someStream, valueAt } from '../checks.ts'
import { type ApiRequest, defineScenario } from '../scenario.ts'
import { answered, dayFrom, json, notFound, ONLY_BUILD } from './fake-api.ts'

const day = dayFrom(new Date(Date.UTC(2026, 8, 1)))

type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const objectList = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject) : [])

function hiddenStreamNames(spec: Json): Set<string> {
  return new Set(
    objectList(spec.streams)
      .filter((stream) => stream.hidden === true && typeof stream.name === 'string')
      .map((stream) => String(stream.name)),
  )
}

function hasSchemaFromHiddenStream(spec: Json): boolean {
  const hidden = hiddenStreamNames(spec)
  return objectList(spec.streams).some((stream) => {
    if (stream.hidden === true) return false
    const source = valueAt(stream, 'schemaFrom.stream')
    return typeof source === 'string' && hidden.has(source)
  })
}

function usesDiscoveredFields(stream: Json): boolean {
  const sites = {
    path: stream.path,
    params: stream.params,
    headers: stream.headers,
    body: stream.body,
  }
  return JSON.stringify(sites).includes('discovered.fields')
}

function requestedDiscoveredProperties(seen: ApiRequest): boolean {
  if (seen.method !== 'GET' || seen.status < 200 || seen.status >= 300) return false
  const url = new URL(seen.path, 'http://127.0.0.1')
  if (url.pathname !== '/v1/objects/contacts') return false
  const requestedNames = (url.searchParams.get('properties') ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
  return requestedNames.includes('annual_revenue') && requestedNames.includes('lifecycle_stage')
}

function hasStreamFedTemplate(spec: Json): boolean {
  const hidden = hiddenStreamNames(spec)
  return objectList(spec.streamTemplates).some((template) => {
    const source = valueAt(template, 'from.stream')
    return (
      valueAt(template, 'from.type') === 'stream' &&
      typeof source === 'string' &&
      hidden.has(source) &&
      typeof template.sourceId === 'string' &&
      template.sourceId.length > 0 &&
      typeof template.defaultSelected === 'boolean'
    )
  })
}

function structuredListKeysWithLiveOptions(spec: Json): string[] {
  const hidden = hiddenStreamNames(spec)
  return objectList(spec.config)
    .filter((field) => {
      if (field.type !== 'structured_list' || typeof field.key !== 'string') return false
      const liveSubFields = objectList(field.fields).filter((sub) => {
        const optionStream = valueAt(sub, 'options.stream')
        return typeof optionStream === 'string' && hidden.has(optionStream)
      })
      return liveSubFields.length >= 2
    })
    .map((field) => String(field.key))
}

function hasConfigDrivenTemplate(spec: Json): boolean {
  const keys = new Set(structuredListKeysWithLiveOptions(spec))
  return objectList(spec.streamTemplates).some((template) => {
    const key = valueAt(template, 'from.key')
    return valueAt(template, 'from.type') === 'config' && typeof key === 'string' && keys.has(key)
  })
}

const contactProperties = [
  { name: 'email', type: 'string', label: 'Email address' },
  { name: 'lifecycle_stage', type: 'enumeration', label: 'Lifecycle stage' },
  { name: 'annual_revenue', type: 'number', label: 'Annual revenue' },
  { name: 'renewal_date', type: 'date', label: 'Renewal date' },
  { name: 'last_contacted_at', type: 'datetime', label: 'Last contacted at' },
]

const contacts = Array.from({ length: 12 }, (_, index) => ({
  id: `ct_${index + 1}`,
  updated_at: day(index),
  properties: {
    email: `contact${index + 1}@example.com`,
    lifecycle_stage: ['lead', 'opportunity', 'customer'][index % 3],
    annual_revenue: 15000 + index * 2500.5,
    renewal_date: day(index + 30).slice(0, 10),
    last_contacted_at: day(index),
  } as Record<string, unknown>,
}))

const productEvents = Array.from({ length: 12 }, (_, index) => ({
  id: `evt_${index + 1}`,
  occurred_at: day(index),
  event_name: ['signup', 'click', 'checkout'][index % 3],
  plan: ['free', 'pro', 'enterprise'][index % 3],
  latency_ms: index < 4 ? 120 + index * 10 : index < 8 ? 142.5 + index : 'N/A',
  is_beta: index % 2 === 0,
  context: { page: ['/pricing', '/docs', '/app'][index % 3], tags: ['web', `cohort_${index % 3}`] },
  ...(index >= 3 ? { coupon_code: `SAVE${index}` } : { coupon_code: null }),
}))

const workspaceTables = [
  { id: 'tbl_orders', name: 'Orders' },
  { id: 'tbl_inventory', name: 'Inventory' },
  { id: 'tbl_returns', name: 'Returns' },
]

const workspaceRows: Record<string, Record<string, unknown>[]> = {
  tbl_orders: [
    { id: 'ord_1', customer: 'Ada', total: 120.5, paid: true },
    { id: 'ord_2', customer: 'Lin', total: 85.0, paid: false },
  ],
  tbl_inventory: [
    { id: 'inv_1', sku: 'SKU-1', in_stock: 42, warehouse: 'EU' },
    { id: 'inv_2', sku: 'SKU-2', in_stock: 7, warehouse: 'US' },
  ],
  tbl_returns: [{ id: 'ret_1', order_id: 'ord_1', reason: 'damaged', refund: 120.5 }],
}

const campaignDailyRows = Array.from({ length: 10 }, (_, index) => ({
  campaign_id: `cmp_${(index % 3) + 1}`,
  date: day(index).slice(0, 10),
  impressions: 1200 + index * 150,
  clicks: 40 + index * 5,
  spend: Number((75.5 + index * 12.25).toFixed(2)),
}))

const reportDimensions = [
  { id: 'date', label: 'Date' },
  { id: 'country', label: 'Country' },
  { id: 'placement', label: 'Placement' },
  { id: 'device', label: 'Device' },
]

const reportMetrics = [
  { id: 'impressions', label: 'Impressions' },
  { id: 'clicks', label: 'Clicks' },
  { id: 'spend', label: 'Spend' },
  { id: 'conversions', label: 'Conversions' },
]

const DIMENSION_SAMPLES: Record<string, string[]> = {
  date: ['2026-09-01', '2026-09-02', '2026-09-03'],
  country: ['US', 'DE', 'DK'],
  placement: ['feed', 'stories', 'search'],
  device: ['mobile', 'desktop', 'tablet'],
}

const METRIC_SAMPLES: Record<string, number[]> = {
  impressions: [1200, 1450, 980],
  clicks: [45, 62, 31],
  spend: [82.5, 104.25, 59.0],
  conversions: [4, 7, 2],
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter((entry) => entry.length > 0)
  if (typeof value === 'string' && value.length > 0) {
    return value
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
  }
  return []
}

function customReportRow(dimensions: string[], metrics: string[], index: number) {
  const row: Record<string, unknown> = {}
  for (const dim of dimensions) row[dim] = DIMENSION_SAMPLES[dim]?.[index] ?? `${dim}_${index + 1}`
  for (const metric of metrics) row[metric] = METRIC_SAMPLES[metric]?.[index] ?? (index + 1) * 10
  return row
}

async function customReportResponse(request: Request) {
  const parsed: unknown = await request.json().catch(() => ({}))
  const body = isObject(parsed) ? parsed : {}
  const dimensions = stringList(body.dimensions)
  const metrics = stringList(body.metrics)
  if (dimensions.length === 0 && metrics.length === 0) {
    return json({ error: 'dimensions and metrics are required' }, 400)
  }
  return json({ rows: [0, 1, 2].map((index) => customReportRow(dimensions, metrics, index)) })
}

const REPORT_BUILDER_GETS: Record<string, unknown> = {
  '/v1/reports/campaign_daily': { rows: campaignDailyRows },
  '/v1/metadata/dimensions': { items: reportDimensions },
  '/v1/metadata/metrics': { items: reportMetrics },
}

export const dynamicSchemasScenarios = [
  defineScenario({
    name: 'crm-custom-fields',
    about:
      'CRM contacts with account-specific properties discovered from a metadata endpoint and passed in read requests: schemaFrom, discovered.fields, no script.',
    api: () => ({
      fetch: (_request, url) => {
        if (url.pathname === '/v1/properties/contacts') return json({ results: contactProperties })
        if (url.pathname !== '/v1/objects/contacts') return notFound()
        const rawProps = url.searchParams.get('properties') ?? ''
        const wanted = rawProps
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0)
        if (wanted.length === 0) {
          return json(
            { error: 'properties query parameter is required (comma-separated property names)' },
            400,
          )
        }
        const since = url.searchParams.get('updated_after')
        const matching = since ? contacts.filter((contact) => contact.updated_at >= since) : contacts
        return json({
          results: matching.map((contact) => ({
            id: contact.id,
            updated_at: contact.updated_at,
            properties: Object.fromEntries(
              wanted
                .filter((name) => Object.hasOwn(contact.properties, name))
                .map((name) => [name, contact.properties[name]]),
            ),
          })),
        })
      },
    }),
    prompt: ({ base }) =>
      `Build a connector for the Dealbase CRM API and test it. Its docs, in full:\n\n` +
      `Base URL: ${base}\nNo authentication.\n\n` +
      `Every Dealbase account defines its own custom contact properties, so the full set of contact fields is only known at sync time.\n` +
      `GET /v1/properties/contacts answers every property defined in the account (no paging): ` +
      `{"results": [{"name": "email", "type": "string", "label": "Email address"}]}. ` +
      `Property "type" values are "string", "enumeration", "number", "date", and "datetime".\n` +
      `GET /v1/objects/contacts lists contacts sorted by updated_at, oldest first (no paging): ` +
      `{"results": [{"id": "ct_1", "updated_at": "2026-09-01T00:00:00.000Z", "properties": {"email": "contact1@example.com"}}]}. ` +
      `Query parameter "properties" (required, comma-separated list of property names from /v1/properties/contacts) chooses ` +
      `which property values the API returns inside each contact's "properties" object. Optional query parameter ` +
      `"updated_after" (ISO 8601 time) returns only contacts updated at or after it.\n\n` +
      `I want a contact table that automatically discovers every account property as its own typed column and requests all ` +
      `discovered properties when reading contacts. ${ONLY_BUILD}`,
    checks: [
      someConnector('a stream uses schemaFrom backed by a hidden metadata stream', hasSchemaFromHiddenStream),
      someStream('a stream passes discovered.fields in its read request', usesDiscoveredFields),
      requested(
        'the contact properties metadata endpoint was read',
        answered('GET', /^\/v1\/properties\/contacts(?:\?|$)/),
      ),
      requested(
        'contacts were read requesting account-specific discovered properties',
        requestedDiscoveredProperties,
      ),
      noScript(),
      lastTestPassed(),
    ],
  }),
  defineScenario({
    name: 'schema-drift-evolve',
    about:
      'Schemaless events with arbitrary varying top-level fields and no metadata endpoint: schemaDrift "evolve", no script.',
    api: () => ({
      fetch: (_request, url) => {
        if (url.pathname !== '/v1/events') return notFound()
        const since = url.searchParams.get('since')
        const rows = since ? productEvents.filter((event) => event.occurred_at >= since) : productEvents
        return json({ events: rows })
      },
    }),
    prompt: ({ base }) =>
      `Build a connector for the PulseTrack API and test it. Its docs, in full:\n\n` +
      `Base URL: ${base}\nNo authentication.\n\n` +
      `GET /v1/events returns product events sorted by occurred_at, oldest first (no paging): ` +
      `{"events": [{"id": "evt_1", "occurred_at": "2026-09-01T00:00:00.000Z", ...}]}. ` +
      `Optional query parameter "since" (ISO 8601 time) returns only events at or after it.\n` +
      `Every event has "id" and "occurred_at", plus arbitrary top-level attributes sent by each customer (which vary across ` +
      `events and accounts, include nested objects and arrays, and may change types over time). PulseTrack has no schema or ` +
      `properties metadata endpoint.\n\n` +
      `I want an event table that keeps id and occurred_at strictly typed while automatically promoting unknown top-level ` +
      `attributes into typed columns instead of burying them in an extra blob. ${ONLY_BUILD}`,
    checks: [
      someStream('a stream uses schemaDrift "evolve"', (stream) => stream.schemaDrift === 'evolve'),
      requested('the events endpoint was read', answered('GET', /^\/v1\/events(?:\?|$)/)),
      noScript(),
      lastTestPassed(),
    ],
  }),
  defineScenario({
    name: 'stream-templates',
    about:
      'Workspace tables discovered from an endpoint where each becomes its own synced table: streamTemplates (from.type "stream"), no script.',
    api: () => ({
      fetch: (_request, url) => {
        if (url.pathname === '/v1/tables') return json({ tables: workspaceTables })
        const tableId = /^\/v1\/tables\/([^/]+)\/rows$/.exec(url.pathname)?.[1]
        const rows = tableId ? workspaceRows[tableId] : undefined
        return rows ? json({ rows }) : notFound()
      },
    }),
    prompt: ({ base }) =>
      `Build a connector for the SheetGrid API and test it. Its docs, in full:\n\n` +
      `Base URL: ${base}\nNo authentication.\n\n` +
      `Each SheetGrid workspace contains its own set of user-created tables (often dozens of tables, so users should pick ` +
      `which tables to sync rather than syncing all of them by default). Table names can be renamed in the UI, while each ` +
      `table's "id" stays stable.\n` +
      `GET /v1/tables lists every table in the workspace (no paging): {"tables": [{"id": "tbl_1", "name": "Invoices"}]}.\n` +
      `GET /v1/tables/{id}/rows lists every row of one table (no paging): {"rows": [{"id": "row_1", ...}]}. Each table has ` +
      `its own arbitrary columns with no schema metadata endpoint, and every row has a unique string "id".\n\n` +
      `I want each workspace table discovered automatically as its own synced table in the warehouse. ${ONLY_BUILD}`,
    checks: [
      someConnector(
        'a streamTemplate discovers streams from a hidden discovery stream',
        hasStreamFedTemplate,
      ),
      requested('the tables listing endpoint was read', answered('GET', /^\/v1\/tables(?:\?|$)/)),
      requested(
        "at least one discovered table's rows were read",
        answered('GET', /^\/v1\/tables\/tbl_(?:orders|inventory|returns)\/rows(?:\?|$)/),
      ),
      noScript(),
      lastTestPassed(),
    ],
  }),
  defineScenario({
    name: 'report-builder',
    about:
      'Analytics API with a preset daily report plus optional custom reports via structured_list with live option streams and a config-driven streamTemplate.',
    api: () => ({
      fetch: (request, url) => {
        if (request.method === 'GET' && Object.hasOwn(REPORT_BUILDER_GETS, url.pathname)) {
          return json(REPORT_BUILDER_GETS[url.pathname])
        }
        if (request.method === 'POST' && /^\/v1\/reports\/(campaign|ad_set)$/.test(url.pathname)) {
          return customReportResponse(request)
        }
        return notFound()
      },
    }),
    prompt: ({ base }) =>
      `Build a connector for the MetricPulse Ads API and test it. Its docs, in full:\n\n` +
      `Base URL: ${base}\nNo authentication.\n\n` +
      `MetricPulse offers both a standard preset report and user-defined custom reports:\n` +
      `1. Standard preset report:\n` +
      `   GET /v1/reports/campaign_daily answers the rolling daily campaign report in full (no paging): ` +
      `{"rows": [{"campaign_id": "cmp_1", "date": "2026-09-01", "impressions": 1200, "clicks": 45, "spend": 82.5}]}.\n` +
      `2. Live report builder metadata (changes per account as custom dimensions and metrics are added):\n` +
      `   GET /v1/metadata/dimensions answers {"items": [{"id": "date", "label": "Date"}]} (no paging).\n` +
      `   GET /v1/metadata/metrics answers {"items": [{"id": "impressions", "label": "Impressions"}]} (no paging).\n` +
      `3. Custom reports:\n` +
      `   POST /v1/reports/{level} (where {level} is "campaign" or "ad_set") with JSON body ` +
      `{"dimensions": ["date", "country"], "metrics": ["clicks", "spend"]} answers ` +
      `{"rows": [{"date": "2026-09-01", "country": "US", "clicks": 45, "spend": 82.5}]} with the exact requested dimension ` +
      `and metric columns (no paging, refreshed in full).\n\n` +
      `I want the standard daily campaign report available out of the box as a preset table, plus an optional custom-report ` +
      `builder setting where users can add custom reports choosing a report name, level (campaign or ad_set), live dimensions, ` +
      `and live metrics, with each custom report becoming its own synced table. ${ONLY_BUILD}`,
    checks: [
      someStream(
        'a static preset stream reads the standard daily campaign report',
        (stream) => stream.hidden !== true && stream.path === '/v1/reports/campaign_daily',
      ),
      someConnector(
        'a structured_list setting has live sub-field option streams',
        (spec) => structuredListKeysWithLiveOptions(spec).length > 0,
      ),
      someConnector(
        'a config-driven streamTemplate instantiates custom reports from the structured_list setting',
        hasConfigDrivenTemplate,
      ),
      requested(
        'the standard daily campaign report endpoint was read',
        answered('GET', /^\/v1\/reports\/campaign_daily(?:\?|$)/),
      ),
      requested(
        'the live dimensions option stream was read',
        answered('GET', /^\/v1\/metadata\/dimensions(?:\?|$)/),
      ),
      requested(
        'the live metrics option stream was read',
        answered('GET', /^\/v1\/metadata\/metrics(?:\?|$)/),
      ),
      noScript(),
      lastTestPassed(),
    ],
  }),
]
