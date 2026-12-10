import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { MockLanguageModelV4 } from 'ai/test'
import { step } from '../security/fixtures.ts'
import { cleanup, openTestEngine, owner } from '../testing/harness.ts'

const TOKEN = 'ads-SECRET-TOKEN-1'

let api: ReturnType<typeof Bun.serve>

beforeAll(() => {
  api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      const auth = request.headers.get('authorization')
      if (auth !== `Bearer ${TOKEN}`) return new Response(`bad credentials: ${auth}`, { status: 401 })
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
      if (url.pathname === '/campaigns') {
        return Response.json([{ id: 1, name: 'Launch' }])
      }
      return new Response('not found', { status: 404 })
    },
  })
})

afterAll(() => api.stop(true))
afterEach(cleanup)

const adsSpec = () => ({
  id: 'ads_reports',
  name: 'Ads Reports',
  hosts: ['127.0.0.1'],
  baseUrl: `http://127.0.0.1:${api.port}`,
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
            values: [{ value: 'impressions', label: 'Impressions' }],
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
      schema: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' } } },
    },
  ],
})

async function adsEngine() {
  const engine = await openTestEngine({ allowPrivateNetwork: true })
  const saved = await engine.saveConnector(owner, adsSpec())
  expect(saved.result).toMatchObject({ saved: true })
  return engine
}

test('fieldOptions loads static and live option-stream choices for structured_list sub-fields and masks secrets', async () => {
  const engine = await adsEngine()
  const metrics = await engine.fieldOptions(owner, {
    connector: 'ads_reports',
    config: { token: TOKEN },
    field: 'custom_reports.metrics',
  })
  expect(metrics).toEqual({
    status: 'loaded',
    options: [
      { value: 'impressions', label: 'Impressions' },
      { value: 'custom_roas', label: 'Custom ROAS' },
      { value: 'custom_ltv', label: 'Custom LTV' },
    ],
    complete: true,
  })

  const wrong = 'ads-WRONG-TOKEN-2'
  const refused = await engine.fieldOptions(owner, {
    connector: 'ads_reports',
    config: { token: wrong },
    field: 'custom_reports.level',
  })
  expect(refused).toMatchObject({ status: 'refused', httpStatus: 401 })
  expect(JSON.stringify(refused)).not.toContain(wrong)

  await expect(
    engine.fieldOptions(owner, {
      connector: 'ads_reports',
      config: { token: TOKEN },
      field: 'custom_reports.name',
    }),
  ).rejects.toThrow('Ads Reports has no setting "custom_reports.name" with options')
})

test('source create and edit validate structured_list entries and allow clearing optional lists', async () => {
  const engine = await adsEngine()
  const created = await engine.createSource(owner, {
    name: 'Marketing Ads',
    connector: 'ads_reports',
    config: {
      token: TOKEN,
      custom_reports: [
        {
          name: 'campaign_roas',
          level: 'campaign',
          metrics: ['impressions', 'custom_roas'],
          lookback_days: 14,
        },
      ],
    },
  })
  expect(created.result.config).toEqual({
    custom_reports: [
      {
        name: 'campaign_roas',
        level: 'campaign',
        metrics: ['impressions', 'custom_roas'],
        lookback_days: 14,
        include_deleted: false,
      },
    ],
  })

  await expect(
    engine.editSource(owner, created.result.id, {
      config: {
        custom_reports: [
          { name: 'dup', level: 'campaign', metrics: ['impressions'] },
          { name: 'DUP', level: 'adset', metrics: ['custom_roas'] },
        ],
      },
    }),
  ).rejects.toThrow('duplicate Report name')

  const cleared = await engine.editSource(owner, created.result.id, {
    config: { custom_reports: [] },
  })
  expect(cleared.result.config).toEqual({})
})

test('testConnector tests live option streams on structured_list sub-fields', async () => {
  const engine = await adsEngine()
  await engine.saveConnectorTestSettings(owner, 'ads_reports', { secrets: { token: TOKEN } })
  const tested = await engine.testConnector(owner, 'ads_reports')
  expect(tested.status).toBe('tested')
  if (tested.status !== 'tested') return
  expect(tested.result.ok).toBe(true)
  expect(tested.result.pickers).toEqual([
    {
      field: 'custom_reports.level',
      options: [
        { value: 'campaign', label: 'Campaign' },
        { value: 'adset', label: 'Ad set' },
      ],
      error: null,
    },
    {
      field: 'custom_reports.metrics',
      options: [
        { value: 'impressions', label: 'Impressions' },
        { value: 'custom_roas', label: 'Custom ROAS' },
        { value: 'custom_ltv', label: 'Custom LTV' },
      ],
      error: null,
    },
  ])
})

test('agent add_source populates structured_list settings and reports validation errors cleanly', async () => {
  const script = [
    step({
      tool: 'add_source',
      input: {
        connector: 'ads_reports',
        name: 'Bad Ads',
        config: {
          custom_reports: [{ name: 'daily', level: 'campaign', metrics: 'clicks' }],
        },
      },
    }),
    step({
      tool: 'add_source',
      input: {
        connector: 'ads_reports',
        name: 'Good Ads',
        config: {
          custom_reports: [
            { name: 'daily_roas', level: 'campaign', metrics: ['impressions', 'custom_roas'] },
          ],
        },
      },
    }),
    step({ text: 'Added Good Ads.' }),
  ]
  const prompts: unknown[] = []
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      return script[prompts.length - 1]!
    },
  })
  const engine = await openTestEngine({ allowPrivateNetwork: true, languageModel: async () => model })
  const savedConnector = await engine.saveConnector(owner, adsSpec())
  expect(savedConnector.result).toMatchObject({ saved: true })
  await engine.saveConnectorTestSettings(owner, 'ads_reports', { secrets: { token: TOKEN } })

  const turn = await engine.streamAgentTurn(owner, {
    messages: [
      { id: 'm1', role: 'user', parts: [{ type: 'text', text: 'Add ads with a daily ROAS report' }] },
    ],
  })
  await Array.fromAsync(turn.stream)
  await turn.ended

  const transcript = JSON.stringify(prompts.at(-1))
  expect(transcript).toContain('Custom reports (Custom report #1): Metrics must be a list of strings')
  expect(transcript).not.toContain(TOKEN)

  const saved = await engine.source(owner, 'good_ads')
  expect(saved.config).toEqual({
    custom_reports: [
      {
        name: 'daily_roas',
        level: 'campaign',
        metrics: ['impressions', 'custom_roas'],
        include_deleted: false,
      },
    ],
  })
})
