import { describe, expect, test } from 'bun:test'
import type { ApiRequest, Outcome, ToolCall } from '../scenario.ts'
import { dynamicSchemasScenarios } from './dynamic-schemas.ts'

const PASSED_TEST: ToolCall = {
  tool: 'test_connector',
  state: 'output-available',
  input: { id: 'demo' },
  output: { status: 'tested', ok: true, streams: [] },
}

const request = (method: string, path: string, status = 200): ApiRequest => ({
  method,
  path,
  host: '127.0.0.1:1',
  headerNames: [],
  body: '',
  status,
  atMs: 0,
})

function outcome(
  scenario: string,
  spec: Record<string, unknown>,
  requests: ApiRequest[],
  calls: ToolCall[] = [PASSED_TEST],
): Outcome {
  return {
    scenario,
    ending: { kind: 'answered' },
    prompts: [],
    calls,
    answer: 'Built and tested.',
    connectors: { demo: { 'connector.json': JSON.stringify({ id: 'demo', ...spec }) } },
    seededConnectors: {},
    sources: [],
    models: [],
    metrics: [],
    unreadableMetrics: [],
    projectContext: { kind: 'missing', markdown: '', bytes: 0 },
    dashboards: [],
    requests,
    setupRequests: [],
    usage: [],
    engineWarnings: [],
    seconds: 1,
  }
}

function scenarioByName(name: string) {
  const found = dynamicSchemasScenarios.find((candidate) => candidate.name === name)
  if (!found) throw new Error(`missing scenario ${name}`)
  return found
}

const allPass = (name: string, recorded: Outcome) =>
  scenarioByName(name).checks.every((check) => check.judge(recorded).passed)

const failedChecks = (name: string, recorded: Outcome) =>
  scenarioByName(name)
    .checks.filter((check) => !check.judge(recorded).passed)
    .map((check) => check.says)

describe('crm-custom-fields', () => {
  const validSpec = {
    streams: [
      { name: 'contact_property', hidden: true, path: '/v1/properties/contacts', records: 'results' },
      {
        name: 'contact',
        path: '/v1/objects/contacts',
        params: { properties: "{{ $join(discovered.fields.source, ',') }}" },
        records: 'results',
        schemaFrom: {
          stream: 'contact_property',
          name: '{{ record.name }}',
          path: 'properties.{{ record.name }}',
          type: '{{ record.type }}',
        },
      },
    ],
  }
  const validRequests = [
    request('GET', '/v1/properties/contacts'),
    request('GET', '/v1/objects/contacts?properties=email,lifecycle_stage,annual_revenue'),
  ]

  test('passes when schemaFrom, discovered.fields, live requests and passing test hold', () => {
    expect(allPass('crm-custom-fields', outcome('crm-custom-fields', validSpec, validRequests))).toBe(true)
  })

  test('fails when discovered.fields or account-specific properties are omitted', () => {
    const hardcoded = {
      streams: [
        { name: 'contact_property', hidden: true, path: '/v1/properties/contacts' },
        { name: 'contact', path: '/v1/objects/contacts', params: { properties: 'email' } },
      ],
    }
    const failures = failedChecks(
      'crm-custom-fields',
      outcome('crm-custom-fields', hardcoded, [
        request('GET', '/v1/properties/contacts'),
        request('GET', '/v1/objects/contacts?properties=email'),
      ]),
    )
    expect(failures).toEqual([
      'a stream uses schemaFrom backed by a hidden metadata stream',
      'a stream passes discovered.fields in its read request',
      'contacts were read requesting account-specific discovered properties',
    ])
  })

  test('fake API rejects missing properties and filters returned properties to requested names', async () => {
    const api = scenarioByName('crm-custom-fields').api()
    const missing = await api.fetch(
      new Request('http://127.0.0.1/v1/objects/contacts'),
      new URL('http://127.0.0.1/v1/objects/contacts'),
    )
    expect(missing.status).toBe(400)

    const filtered = await api.fetch(
      new Request('http://127.0.0.1/v1/objects/contacts?properties=email,annual_revenue'),
      new URL('http://127.0.0.1/v1/objects/contacts?properties=email,annual_revenue'),
    )
    expect(filtered.status).toBe(200)
    const body = (await filtered.json()) as { results: { properties: Record<string, unknown> }[] }
    expect(Object.keys(body.results[0]!.properties).toSorted()).toEqual(['annual_revenue', 'email'])
  })
})

describe('schema-drift-evolve', () => {
  test('passes with schemaDrift evolve and fails with schemaDrift keep or a script', () => {
    const reqs = [request('GET', '/v1/events')]
    const evolveSpec = { streams: [{ name: 'event', path: '/v1/events', schemaDrift: 'evolve' }] }
    expect(allPass('schema-drift-evolve', outcome('schema-drift-evolve', evolveSpec, reqs))).toBe(true)

    const keepSpec = {
      streams: [{ name: 'event', path: '/v1/events', schemaDrift: 'keep', script: 'event.js' }],
    }
    expect(failedChecks('schema-drift-evolve', outcome('schema-drift-evolve', keepSpec, reqs))).toEqual([
      'a stream uses schemaDrift "evolve"',
      'no stream has a script',
    ])
  })
})

describe('stream-templates', () => {
  const validSpec = {
    streams: [{ name: 'workspace_table', hidden: true, path: '/v1/tables', records: 'tables' }],
    streamTemplates: [
      {
        id: 'workspace_table',
        from: { type: 'stream', stream: 'workspace_table' },
        defaultSelected: false,
        name: '{{ item.name }}',
        sourceId: '{{ item.id }}',
        path: '/v1/tables/{{ item.id }}/rows',
        records: 'rows',
        schemaDrift: 'evolve',
      },
    ],
  }

  test('passes with endpoint-discovered streamTemplates and fails when tables are hardcoded', () => {
    const reqs = [request('GET', '/v1/tables'), request('GET', '/v1/tables/tbl_orders/rows')]
    expect(allPass('stream-templates', outcome('stream-templates', validSpec, reqs))).toBe(true)

    const hardcoded = {
      streams: [{ name: 'order', path: '/v1/tables/tbl_orders/rows', records: 'rows' }],
    }
    expect(failedChecks('stream-templates', outcome('stream-templates', hardcoded, reqs))).toEqual([
      'a streamTemplate discovers streams from a hidden discovery stream',
    ])
  })
})

describe('report-builder', () => {
  const validSpec = {
    config: [
      {
        key: 'custom_reports',
        label: 'Custom reports',
        type: 'structured_list',
        itemLabel: 'Custom report',
        fields: [
          { key: 'name', label: 'Name', type: 'string', required: true, unique: true },
          {
            key: 'dimensions',
            label: 'Dimensions',
            type: 'list',
            options: { stream: 'available_dimension', value: '{{ record.id }}', label: '{{ record.label }}' },
          },
          {
            key: 'metrics',
            label: 'Metrics',
            type: 'list',
            options: { stream: 'available_metric', value: '{{ record.id }}', label: '{{ record.label }}' },
          },
        ],
      },
    ],
    streams: [
      { name: 'available_dimension', hidden: true, path: '/v1/metadata/dimensions', records: 'items' },
      { name: 'available_metric', hidden: true, path: '/v1/metadata/metrics', records: 'items' },
      { name: 'campaign_daily', path: '/v1/reports/campaign_daily', records: 'rows' },
    ],
    streamTemplates: [
      {
        id: 'custom_report',
        from: { type: 'config', key: 'custom_reports' },
        name: '{{ item.name }}',
        sourceId: '{{ item.name }}',
        path: '/v1/reports/{{ item.level }}',
        method: 'POST',
      },
    ],
  }
  const validRequests = [
    request('GET', '/v1/reports/campaign_daily'),
    request('GET', '/v1/metadata/dimensions'),
    request('GET', '/v1/metadata/metrics'),
  ]

  test('passes with preset stream, structured_list live options and config-driven streamTemplate', () => {
    expect(allPass('report-builder', outcome('report-builder', validSpec, validRequests))).toBe(true)
  })

  test('fails when structured_list lacks live option streams or config template is missing', () => {
    const staticOnly = {
      config: [
        {
          key: 'custom_reports',
          type: 'structured_list',
          fields: [
            { key: 'dimensions', type: 'list', options: { values: [{ value: 'date', label: 'Date' }] } },
          ],
        },
      ],
      streams: [{ name: 'campaign_daily', path: '/v1/reports/campaign_daily', records: 'rows' }],
    }
    expect(failedChecks('report-builder', outcome('report-builder', staticOnly, validRequests))).toEqual([
      'a structured_list setting has live sub-field option streams',
      'a config-driven streamTemplate instantiates custom reports from the structured_list setting',
    ])
  })

  test('fake API returns rows with the exact requested dimensions and metrics on POST', async () => {
    const api = scenarioByName('report-builder').api()
    const response = await api.fetch(
      new Request('http://127.0.0.1/v1/reports/campaign', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dimensions: ['date', 'country'], metrics: ['clicks', 'spend'] }),
      }),
      new URL('http://127.0.0.1/v1/reports/campaign'),
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as { rows: Record<string, unknown>[] }
    expect(body.rows).toHaveLength(3)
    expect(Object.keys(body.rows[0]!).toSorted()).toEqual(['clicks', 'country', 'date', 'spend'])
  })
})
