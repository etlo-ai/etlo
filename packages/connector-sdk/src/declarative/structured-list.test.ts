import { afterAll, beforeAll, expect, test } from 'bun:test'
import { noDial, type ConnectorContext } from '../connector.ts'
import {
  configFieldsOf,
  connectorFromSpec,
  parseConnectorSpec,
  type ConnectorSpecInput,
  type HttpConnectorSpecInput,
} from './interpreter.ts'

let api: ReturnType<typeof Bun.serve>
let baseUrl: string

beforeAll(() => {
  api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (request.headers.get('authorization') !== 'Bearer tok-1') {
        return new Response('unauthorized', { status: 401 })
      }
      if (url.pathname === '/metadata/metrics') {
        return Response.json([
          { id: 'custom_roas', name: 'Custom ROAS' },
          { id: 'custom_ltv', name: 'Custom LTV' },
        ])
      }
      if (url.pathname === '/metadata/levels') {
        return Response.json([
          { id: 'campaign', name: 'Campaign' },
          { id: 'adset', name: 'Ad set' },
        ])
      }
      return Response.json([{ id: 1 }])
    },
  })
  baseUrl = `http://127.0.0.1:${api.port}`
})

afterAll(() => api.stop(true))

function ctx(overrides: Partial<ConnectorContext> = {}): ConnectorContext {
  return {
    config: {},
    secrets: { token: 'tok-1' },
    fetch,
    dial: noDial,
    log: () => {},
    debug: () => {},
    signal: new AbortController().signal,
    ...overrides,
  }
}

function reportSpec(overrides: Partial<HttpConnectorSpecInput> = {}): ConnectorSpecInput {
  return {
    id: 'ads',
    name: 'Ads',
    hosts: ['127.0.0.1'],
    baseUrl,
    config: [
      { key: 'token', label: 'API token', type: 'secret', required: true },
      {
        key: 'custom_reports',
        label: 'Custom reports',
        type: 'structured_list',
        itemLabel: 'Custom report',
        fields: [
          { key: 'name', label: 'Report name', type: 'string', required: true, unique: true },
          {
            key: 'level',
            label: 'Level',
            type: 'string',
            required: true,
            options: { stream: 'available_level', value: '{{ record.id }}', label: '{{ record.name }}' },
          },
          {
            key: 'metrics',
            label: 'Metrics',
            type: 'list',
            required: true,
            options: {
              values: [
                { value: 'impressions', label: 'Impressions' },
                { value: 'clicks', label: 'Clicks' },
              ],
              stream: 'available_metric',
              value: '{{ record.id }}',
              label: '{{ record.name }}',
            },
          },
          { key: 'lookback_days', label: 'Lookback days', type: 'number' },
          { key: 'include_deleted', label: 'Include deleted', type: 'boolean', default: false },
        ],
      },
    ],
    setup: {
      steps: [
        { title: 'Enter token', fields: ['token'] },
        { title: 'Configure custom reports', fields: ['custom_reports'] },
      ],
    },
    auth: { type: 'bearer', token: '{{ secrets.token }}' },
    streams: [
      {
        name: 'available_metric',
        hidden: true,
        path: '/metadata/metrics',
        schema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
      },
      {
        name: 'available_level',
        hidden: true,
        path: '/metadata/levels',
        schema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
      },
      {
        name: 'campaign',
        path: '/campaigns',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
    ],
    ...overrides,
  }
}

function problemsOf(input: unknown) {
  const parsed = parseConnectorSpec(input)
  return 'problems' in parsed ? parsed.problems : []
}

test('a structured_list setting with flat sub-fields and option streams parses and exposes configFields', () => {
  const parsed = parseConnectorSpec(reportSpec())
  expect('problems' in parsed ? parsed.problems : []).toEqual([])
  if ('problems' in parsed) return
  const fields = configFieldsOf(parsed.spec)
  expect(fields[1]).toEqual({
    key: 'custom_reports',
    label: 'Custom reports',
    type: 'structured_list',
    itemLabel: 'Custom report',
    fields: [
      { key: 'name', label: 'Report name', type: 'string', required: true, unique: true },
      { key: 'level', label: 'Level', type: 'string', required: true, options: true },
      { key: 'metrics', label: 'Metrics', type: 'list', required: true, options: true },
      { key: 'lookback_days', label: 'Lookback days', type: 'number' },
      { key: 'include_deleted', label: 'Include deleted', type: 'boolean', default: false },
    ],
  })
})

test('structured_list refuses secret sub-fields, nested structured_list, missing itemLabel or fields, and duplicate keys', () => {
  const withSub = (subField: Record<string, unknown>) => ({
    ...reportSpec(),
    config: [
      { key: 'token', label: 'API token', type: 'secret', required: true },
      {
        key: 'custom_reports',
        label: 'Custom reports',
        type: 'structured_list',
        itemLabel: 'Custom report',
        fields: [subField],
      },
    ],
    streams: [reportSpec().streams[2]!],
  })

  expect(problemsOf(withSub({ key: 'secret_key', label: 'Secret', type: 'secret' }))).toEqual([
    expect.objectContaining({ path: ['config', 1, 'fields', 0, 'type'] }),
  ])
  expect(
    problemsOf(
      withSub({
        key: 'nested',
        label: 'Nested',
        type: 'structured_list',
        itemLabel: 'Inner',
        fields: [{ key: 'a', label: 'A', type: 'string' }],
      }),
    ),
  ).toEqual([expect.objectContaining({ path: ['config', 1, 'fields', 0, 'type'] })])

  const noItemLabel = {
    ...reportSpec(),
    config: [
      { key: 'token', label: 'API token', type: 'secret', required: true },
      {
        key: 'custom_reports',
        label: 'Custom reports',
        type: 'structured_list',
        fields: [{ key: 'name', label: 'Name', type: 'string' }],
      },
    ],
    streams: [reportSpec().streams[2]!],
  }
  expect(problemsOf(noItemLabel)).toContainEqual(
    expect.objectContaining({ path: ['config', 1, 'itemLabel'] }),
  )

  const noFields = {
    ...reportSpec(),
    config: [
      { key: 'token', label: 'API token', type: 'secret', required: true },
      {
        key: 'custom_reports',
        label: 'Custom reports',
        type: 'structured_list',
        itemLabel: 'Custom report',
      },
    ],
    streams: [reportSpec().streams[2]!],
  }
  expect(problemsOf(noFields)).toContainEqual(expect.objectContaining({ path: ['config', 1, 'fields'] }))

  const duplicateKeys = {
    ...reportSpec(),
    config: [
      { key: 'token', label: 'API token', type: 'secret', required: true },
      {
        key: 'custom_reports',
        label: 'Custom reports',
        type: 'structured_list',
        itemLabel: 'Custom report',
        fields: [
          { key: 'name', label: 'Name', type: 'string' },
          { key: 'name', label: 'Other name', type: 'string' },
        ],
      },
    ],
    streams: [reportSpec().streams[2]!],
  }
  expect(problemsOf(duplicateKeys)).toContainEqual(
    expect.objectContaining({ path: ['config', 1, 'fields', 1, 'key'] }),
  )

  const itemLabelOnString = {
    ...reportSpec(),
    config: [
      { key: 'token', label: 'API token', type: 'secret', required: true },
      { key: 'region', label: 'Region', type: 'string', itemLabel: 'Region' },
    ],
    setup: undefined,
    streams: [reportSpec().streams[2]!],
  }
  expect(problemsOf(itemLabelOnString)).toContainEqual(
    expect.objectContaining({ path: ['config', 1, 'itemLabel'] }),
  )
})

test('sub-field option streams validate stream existence, hidden flag, templates, setup order, and picker independence', () => {
  const base = reportSpec()
  const badSubOptions = (options: Record<string, unknown>, type: 'string' | 'number' | 'list' = 'list') => ({
    ...base,
    config: [
      base.config![0]!,
      {
        key: 'custom_reports',
        label: 'Custom reports',
        type: 'structured_list',
        itemLabel: 'Custom report',
        fields: [{ key: 'metrics', label: 'Metrics', type, options }],
      },
    ],
    streams: [base.streams[0]!, base.streams[2]!],
  })

  expect(problemsOf(badSubOptions({ values: [{ value: '1' }] }, 'number'))).toContainEqual({
    path: ['config', 1, 'fields', 0, 'options'],
    message: 'config.custom_reports.metrics: only a string or list setting takes options, not a number',
  })
  expect(problemsOf(badSubOptions({ stream: 'missing', value: '{{ record.id }}' }))).toContainEqual({
    path: ['config', 1, 'fields', 0, 'options', 'stream'],
    message: 'config.custom_reports.metrics: options.stream "missing" isn\'t a stream in this spec',
  })
  expect(problemsOf(badSubOptions({ stream: 'campaign', value: '{{ record.id }}' }))).toContainEqual({
    path: ['config', 1, 'fields', 0, 'options', 'stream'],
    message:
      'config.custom_reports.metrics: options.stream "campaign" must be a hidden stream; add hidden: true to it',
  })
  expect(problemsOf(badSubOptions({ stream: 'available_metric', value: '{{ response.id }}' }))).toEqual([
    expect.objectContaining({ path: ['config', 1, 'fields', 0, 'options', 'value'] }),
  ])

  const sameStep = {
    ...base,
    setup: {
      steps: [
        {
          title: 'Setup',
          url: 'https://example.com',
          fields: ['token', 'custom_reports'],
        },
      ],
    },
  }
  expect(problemsOf(sameStep)).toContainEqual(
    expect.objectContaining({
      path: ['config', 1, 'fields', 1, 'options'],
      message: expect.stringContaining(
        'put custom_reports in the fields of a setup step after the one holding token',
      ),
    }),
  )

  const readsSelf = {
    ...base,
    streams: [
      { ...base.streams[0]!, path: '/metadata/metrics/{{ config.custom_reports }}' },
      base.streams[1]!,
      base.streams[2]!,
    ],
  }
  expect(problemsOf(readsSelf)).toContainEqual(
    expect.objectContaining({
      path: ['streams', 0, 'path'],
      message: expect.stringContaining('config.custom_reports'),
    }),
  )
})

test('options() RPC resolves <key>.<subKey> for structured_list sub-fields with static values and live option streams', async () => {
  const parsed = parseConnectorSpec(reportSpec())
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  const connector = connectorFromSpec(parsed.spec)

  const metrics = await connector.options!(ctx(), { field: 'custom_reports.metrics', limit: 100 })
  expect(metrics).toEqual({
    options: [
      { value: 'impressions', label: 'Impressions' },
      { value: 'clicks', label: 'Clicks' },
      { value: 'custom_roas', label: 'Custom ROAS' },
      { value: 'custom_ltv', label: 'Custom LTV' },
    ],
    complete: true,
  })

  const levels = await connector.options!(ctx(), { field: 'custom_reports.level', limit: 100 })
  expect(levels).toEqual({
    options: [
      { value: 'campaign', label: 'Campaign' },
      { value: 'adset', label: 'Ad set' },
    ],
    complete: true,
  })

  await expect(connector.options!(ctx(), { field: 'custom_reports.name', limit: 100 })).rejects.toThrow(
    'config.custom_reports.name has no options to load',
  )
  await expect(connector.options!(ctx(), { field: 'custom_reports.unknown', limit: 100 })).rejects.toThrow(
    'config.custom_reports.unknown has no options to load',
  )
})
