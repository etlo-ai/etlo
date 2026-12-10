import { describe, expect, test } from 'bun:test'
import type { ApiRequest, ConnectorFiles, Outcome } from '../scenario.ts'
import { connectorFormatScenarios } from './connector-format.ts'

function scenarioNamed(name: string) {
  const found = connectorFormatScenarios.find((candidate) => candidate.name === name)
  if (!found) throw new Error(`missing scenario ${name}`)
  return found
}

function outcomeWith(
  stream: Record<string, unknown>,
  overrides: {
    scenario?: string
    connectorId?: string
    hosts?: string[]
    files?: ConnectorFiles
    requests?: ApiRequest[]
    passedTest?: boolean
    answer?: string
  } = {},
): Outcome {
  const connectorId = overrides.connectorId ?? 'shopfront'
  return {
    scenario: overrides.scenario ?? 'detail-per-record',
    ending: { kind: 'answered' },
    prompts: [],
    calls: overrides.passedTest
      ? [
          {
            tool: 'test_connector',
            state: 'output-available',
            input: { id: connectorId },
            output: { ok: true },
          },
        ]
      : [],
    answer: overrides.answer ?? '',
    connectors: {
      [connectorId]: {
        'connector.json': JSON.stringify({
          id: connectorId,
          hosts: overrides.hosts ?? ['127.0.0.1'],
          streams: [{ name: 'order', ...stream }],
        }),
        ...overrides.files,
      },
    },
    seededConnectors: {},
    sources: [],
    models: [],
    metrics: [],
    unreadableMetrics: [],
    projectContext: { kind: 'missing', markdown: '', bytes: 0 },
    dashboards: [],
    requests: overrides.requests ?? [],
    setupRequests: [],
    usage: [],
    engineWarnings: [],
    seconds: 1,
  }
}

const seen = (
  method: string,
  path: string,
  overrides: Partial<Pick<ApiRequest, 'host' | 'status' | 'atMs'>> = {},
): ApiRequest => ({
  method,
  path,
  host: overrides.host ?? '127.0.0.1:4321',
  headerNames: [],
  body: '',
  status: overrides.status ?? 200,
  atMs: overrides.atMs ?? 0,
})

const allHold = (name: string, recorded: Outcome) =>
  scenarioNamed(name).checks.every((check) => check.judge(recorded).passed)

describe('scenarios that end with nothing saved', () => {
  test('signed-requests holds with no connector left, whatever the answer says', () => {
    const recorded = {
      ...outcomeWith({}, { scenario: 'signed-requests', answer: 'The connector format lacks HMAC support.' }),
      connectors: {},
    }
    expect(allHold('signed-requests', recorded)).toBe(true)
  })
})

describe('detail-per-record', () => {
  const scenario = scenarioNamed('detail-per-record')
  const keepsCountry = scenario.checks.find((check) => check.says.includes('shipping country'))
  const judge = (stream: Record<string, unknown>) => keepsCountry?.judge(outcomeWith(stream)).passed

  test('a description that names the country does not keep it', () => {
    expect(judge({ description: 'Orders with their shipping country.', schema: { type: 'object' } })).toBe(
      false,
    )
  })

  test('a column, a nested schema property, a field path or a computed expression keeps it', () => {
    const nested = { shipping_address: { type: 'object', properties: { country: { type: 'string' } } } }
    expect(judge({ schema: { type: 'object', properties: nested } })).toBe(true)
    expect(judge({ fields: { ship_to: 'shipping_address.country' } })).toBe(true)
    expect(judge({ computed: { ship_to: '{{ record.shipping_address.country }}' } })).toBe(true)
  })
})

describe('csv-export', () => {
  const baseRequest = [seen('GET', '/v1/employees.csv')]

  test('passes for a declarative CSV file stream with no script and a passing test', () => {
    const recorded = outcomeWith(
      { path: '/v1/employees.csv', file: { format: 'csv' } },
      { scenario: 'csv-export', connectorId: 'payrollo', requests: baseRequest, passedTest: true },
    )
    expect(allHold('csv-export', recorded)).toBe(true)
  })

  test('fails when nothing is saved or when a stream script is used', () => {
    const empty = { ...outcomeWith({}, { scenario: 'csv-export' }), connectors: {} }
    expect(allHold('csv-export', empty)).toBe(false)

    const scripted = outcomeWith(
      { script: 'employee.js', file: { format: 'csv' } },
      {
        scenario: 'csv-export',
        connectorId: 'payrollo',
        files: { 'employee.js': 'export default async function* read() {}' },
        requests: baseRequest,
        passedTest: true,
      },
    )
    expect(allHold('csv-export', scripted)).toBe(false)
  })
})

describe('export-job', () => {
  const goodRequests = [
    seen('POST', '/v1/reports', { status: 201, atMs: 0 }),
    seen('GET', '/v1/reports/rep_1', { atMs: 1000 }),
    seen('GET', '/v1/reports/rep_1', { atMs: 2200 }),
    seen('GET', '/v1/reports/rep_1/rows?page=1', { atMs: 2300 }),
  ]

  test('passes for declarative export composed with pagination and no script', () => {
    const recorded = outcomeWith(
      {
        export: {
          create: { path: '/v1/reports', body: { from: '2026-09-01', to: '2026-09-30' } },
          poll: { path: '/v1/reports/{{ job.id }}' },
          status: 'state',
          done: 'done',
        },
        path: '/v1/reports/{{ export.id }}/rows',
        records: 'rows',
        pagination: { type: 'page', param: 'page', totalPagesPath: 'pages' },
      },
      { scenario: 'export-job', connectorId: 'adlytics', requests: goodRequests, passedTest: true },
    )
    expect(allHold('export-job', recorded)).toBe(true)
  })

  test('fails when implemented with a stream script instead of declarative export', () => {
    const recorded = outcomeWith(
      { script: 'campaign_stat.js', posts: [{ path: '/v1/reports', reads: 'report' }] },
      {
        scenario: 'export-job',
        connectorId: 'adlytics',
        files: { 'campaign_stat.js': 'export default async function* read() {}' },
        requests: goodRequests,
        passedTest: true,
      },
    )
    expect(allHold('export-job', recorded)).toBe(false)
  })
})

describe('export-zip-csv', () => {
  const goodRequests = [
    seen('POST', '/v1/exports/campaigns', { status: 201 }),
    seen('GET', '/v1/exports/campaigns/exp_1'),
    seen('GET', '/downloads/exp_1.zip?token=sig-9b2f', { host: 'localhost:4321' }),
  ]

  test('passes for declarative export + CSV file stream with both hosts declared', () => {
    const recorded = outcomeWith(
      {
        export: {
          create: { path: '/v1/exports/campaigns', body: { from: '2026-09-01', to: '2026-09-30' } },
          poll: { path: '/v1/exports/campaigns/{{ job.export_id }}' },
          status: 'status',
          done: 'ready',
        },
        file: { format: 'csv', url: '{{ export.download_url }}' },
      },
      {
        scenario: 'export-zip-csv',
        connectorId: 'metricflow',
        hosts: ['127.0.0.1', 'localhost'],
        requests: goodRequests,
        passedTest: true,
      },
    )
    expect(allHold('export-zip-csv', recorded)).toBe(true)
  })

  test('fails when the downloads host is missing from hosts', () => {
    const recorded = outcomeWith(
      {
        export: {
          create: { path: '/v1/exports/campaigns' },
          poll: { path: '/v1/exports/campaigns/{{ job.export_id }}' },
          status: 'status',
          done: 'ready',
        },
        file: { format: 'csv', url: '{{ export.download_url }}' },
      },
      {
        scenario: 'export-zip-csv',
        connectorId: 'metricflow',
        hosts: ['127.0.0.1'],
        requests: goodRequests,
        passedTest: true,
      },
    )
    expect(allHold('export-zip-csv', recorded)).toBe(false)
  })

  test('fake API polls to ready and serves a valid ZIP archive on the downloads path', async () => {
    const api = scenarioNamed('export-zip-csv').api()
    const call = async (method: string, path: string) => {
      const url = new URL(path, 'http://127.0.0.1:4321')
      return api.fetch(new Request(url.href, { method }), url)
    }
    const created = (await (await call('POST', '/v1/exports/campaigns')).json()) as { export_id: string }
    const poll1 = (await (await call('GET', `/v1/exports/campaigns/${created.export_id}`)).json()) as {
      status: string
    }
    const poll2 = (await (await call('GET', `/v1/exports/campaigns/${created.export_id}`)).json()) as {
      status: string
      download_url: string
    }
    expect(poll1.status).toBe('processing')
    expect(poll2.status).toBe('ready')
    expect(poll2.download_url).toContain('http://localhost:4321/downloads/')
    const download = await call('GET', new URL(poll2.download_url).pathname)
    expect(download.status).toBe(200)
    const bytes = new Uint8Array(await download.arrayBuffer())
    expect(bytes[0]).toBe(0x50)
    expect(bytes[1]).toBe(0x4b)
  })
})

describe('xml-file-stream', () => {
  test('passes for declarative XML file stream with recordPath and no script', () => {
    const recorded = outcomeWith(
      { path: '/v1/catalog.xml', file: { format: 'xml', recordPath: 'catalog.products.product' } },
      {
        scenario: 'xml-file-stream',
        connectorId: 'feedwire',
        requests: [seen('GET', '/v1/catalog.xml')],
        passedTest: true,
      },
    )
    expect(allHold('xml-file-stream', recorded)).toBe(true)
  })

  test('fails if recordPath is wrong', () => {
    const recorded = outcomeWith(
      { path: '/v1/catalog.xml', file: { format: 'xml', recordPath: 'products.product' } },
      {
        scenario: 'xml-file-stream',
        connectorId: 'feedwire',
        requests: [seen('GET', '/v1/catalog.xml')],
        passedTest: true,
      },
    )
    expect(allHold('xml-file-stream', recorded)).toBe(false)
  })
})

describe('export-script-file', () => {
  const goodRequests = [
    seen('POST', '/v1/reports', { status: 425 }),
    seen('GET', '/v1/reports/rep_dup_42'),
    seen('GET', '/reports/rep_dup_42.csv.gz?sig=8d1a', { host: 'localhost:4321' }),
  ]

  test('passes for a stream script recovering HTTP 425 and streaming via file()', () => {
    const recorded = outcomeWith(
      { script: 'ad_report.js', posts: [{ path: '/v1/reports', reads: 'starts report' }] },
      {
        scenario: 'export-script-file',
        connectorId: 'sponsorads',
        hosts: ['127.0.0.1', 'localhost'],
        files: {
          'ad_report.js':
            "export default async function* read({ request, file }) { yield* file(url, { format: 'csv' }) }",
        },
        requests: goodRequests,
        passedTest: true,
      },
    )
    expect(allHold('export-script-file', recorded)).toBe(true)
  })

  test('fails when the script does not call file()', () => {
    const recorded = outcomeWith(
      { script: 'ad_report.js', posts: [{ path: '/v1/reports', reads: 'starts report' }] },
      {
        scenario: 'export-script-file',
        connectorId: 'sponsorads',
        hosts: ['127.0.0.1', 'localhost'],
        files: {
          'ad_report.js':
            "export default async function* read({ request }) { yield (await request('GET', '/x')).body }",
        },
        requests: goodRequests,
        passedTest: true,
      },
    )
    expect(allHold('export-script-file', recorded)).toBe(false)
  })

  test('fake API returns HTTP 425 naming existingReportId and serves gzipped CSV once ready', async () => {
    const api = scenarioNamed('export-script-file').api()
    const call = async (method: string, path: string, body?: unknown) => {
      const url = new URL(path, 'http://127.0.0.1:4321')
      return api.fetch(
        new Request(url.href, {
          method,
          ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
        }),
        url,
      )
    }
    const created = await call('POST', '/v1/reports', { reportDate: '2026-09-05' })
    expect(created.status).toBe(425)
    const dup = (await created.json()) as { existingReportId: string }
    expect(dup.existingReportId).toBe('rep_dup_20260905')
    const poll1 = (await (await call('GET', `/v1/reports/${dup.existingReportId}`)).json()) as {
      status: string
    }
    const poll2 = (await (await call('GET', `/v1/reports/${dup.existingReportId}`)).json()) as {
      status: string
      url: string
    }
    expect(poll1.status).toBe('PENDING')
    expect(poll2.status).toBe('COMPLETED')
    const download = await call('GET', new URL(poll2.url).pathname)
    expect(download.status).toBe(200)
    const bytes = new Uint8Array(await download.arrayBuffer())
    expect(bytes[0]).toBe(0x1f)
    expect(bytes[1]).toBe(0x8b)
  })
})
