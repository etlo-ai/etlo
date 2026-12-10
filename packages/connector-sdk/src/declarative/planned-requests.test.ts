import { expect, test } from 'bun:test'
import { parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { plannedRequests, type PlannedRequest } from './planned-requests.ts'

const helpdesk: ConnectorSpecInput = {
  id: 'helpdesk',
  name: 'Helpdesk',
  hosts: ['api.helpdesk.test'],
  baseUrl: 'https://api.helpdesk.test/v2',
  config: [
    { key: 'account', label: 'Account', type: 'string', required: true },
    { key: 'team', label: 'Team', type: 'string' },
    { key: 'key', label: 'API key', type: 'secret', required: true },
  ],
  auth: { type: 'query', name: 'api_key', value: '{{ secrets.key }}' },
  streams: [
    {
      name: 'comment',
      path: '/tickets/{{ partition.ticketId }}/comments',
      records: 'comments',
      primaryKey: ['id'],
      schema: { type: 'object', properties: { id: { type: 'integer' } } },
      partition: { type: 'parent', stream: 'ticket', values: { ticketId: 'id' } },
    },
    {
      name: 'ticket',
      path: '/accounts/{{ config.account }}/tickets',
      params: { state: 'all' },
      records: 'tickets',
      primaryKey: ['id'],
      schema: { type: 'object', properties: { id: { type: 'integer' } } },
      pagination: { type: 'page', param: 'page', sizeParam: 'per_page', size: 50 },
    },
    {
      name: 'report',
      path: '/reports',
      method: 'POST',
      body: { query: 'tickets', team: '{{ config.team }}' },
      records: 'rows',
      schema: { type: 'object', properties: { day: { type: 'string' } } },
    },
  ],
}

function requestOf(plan: PlannedRequest | undefined) {
  if (plan === undefined || 'requestsDecidedByScript' in plan) {
    throw new Error(`expected a planned request, got ${JSON.stringify(plan)}`)
  }
  return plan
}

function planned(config: Record<string, unknown>) {
  const parsed = parseConnectorSpec(helpdesk)
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('; '))
  return plannedRequests(parsed.spec, config)
}

test("each stream's first request, parents first, with what isn't known yet left as its placeholder", async () => {
  expect(await planned({ team: 'support' })).toEqual([
    {
      stream: 'ticket',
      method: 'GET',
      url: 'https://api.helpdesk.test/v2/accounts/{{ config.account }}/tickets?api_key={{ secrets.key }}&state=all&page=1&per_page=50',
    },
    {
      stream: 'comment',
      method: 'GET',
      url: 'https://api.helpdesk.test/v2/tickets/{{ partition.ticketId }}/comments?api_key={{ secrets.key }}',
    },
    {
      stream: 'report',
      method: 'POST',
      url: 'https://api.helpdesk.test/v2/reports?api_key={{ secrets.key }}',
      body: { query: 'tickets', team: 'support' },
    },
  ])
})

test('settings that are set fill in, and a secret never does', async () => {
  const [ticket] = await planned({ account: 'acme', key: 'not-a-setting' })
  expect(requestOf(ticket).url).toBe(
    'https://api.helpdesk.test/v2/accounts/acme/tickets?api_key={{ secrets.key }}&state=all&page=1&per_page=50',
  )
})

test("an expression that can't compute from what isn't known yet says so for its stream", async () => {
  const parsed = parseConnectorSpec({
    ...helpdesk,
    config: [...helpdesk.config!, { key: 'start', label: 'Start', type: 'string' }],
    streams: [
      {
        ...helpdesk.streams[1]!,
        params: {
          since: "{{ $formatTime(config.start, '%Y-%m-%d') }}",
          account: '{{ $uppercase(config.account) }}',
        },
      },
    ],
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('; '))
  const [unknown] = await plannedRequests(parsed.spec, { account: 'acme' })
  expect(unknown).toMatchObject({ stream: 'ticket', url: '' })
  expect(requestOf(unknown).error).toContain('streams.ticket.params.since')
  expect(requestOf(unknown).error).toContain('{{ config.start }}')
  const [known] = await plannedRequests(parsed.spec, { account: 'acme', start: '2026-01-02' })
  expect(requestOf(known).url).toContain('since=2026-01-02&account=ACME')
})

test("a file stream's request is listed, and says the file its response names is fetched next", async () => {
  const parsed = parseConnectorSpec({
    ...helpdesk,
    streams: [
      {
        name: 'export',
        path: '/exports/latest',
        file: { format: 'jsonl', url: '{{ response.download_uri }}' },
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
      {
        name: 'sharded',
        path: '/exports/sharded',
        file: { format: 'csv', urls: '{{ response.files }}' },
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
      { ...helpdesk.streams[2]!, records: undefined, file: { format: 'jsonl' } },
    ],
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('; '))

  expect(await plannedRequests(parsed.spec, {})).toEqual([
    {
      stream: 'export',
      method: 'GET',
      url: 'https://api.helpdesk.test/v2/exports/latest?api_key={{ secrets.key }}',
      fetchesNext: 'a GET fetches the file its response names, at {{ response.download_uri }}',
    },
    {
      stream: 'sharded',
      method: 'GET',
      url: 'https://api.helpdesk.test/v2/exports/sharded?api_key={{ secrets.key }}',
      fetchesNext: 'GET requests fetch the files its response names, at {{ response.files }}',
    },
    {
      stream: 'report',
      method: 'POST',
      url: 'https://api.helpdesk.test/v2/reports?api_key={{ secrets.key }}',
      body: { query: 'tickets', team: '{{ config.team }}' },
    },
  ])
})

test("a script stream is listed by name, saying its script decides its requests, and the others' are planned around it", async () => {
  const scripts = { 'export.js': 'export default async function* read() {}' }
  const parsed = parseConnectorSpec(
    {
      ...helpdesk,
      streams: [
        {
          name: 'export',
          script: 'export.js',
          records: 'rows',
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
        },
        helpdesk.streams[1]!,
      ],
    },
    scripts,
  )
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('; '))

  expect(await plannedRequests(parsed.spec, { account: 'acme' })).toEqual([
    { stream: 'export', requestsDecidedByScript: 'export.js' },
    {
      stream: 'ticket',
      method: 'GET',
      url: 'https://api.helpdesk.test/v2/accounts/acme/tickets?api_key={{ secrets.key }}&state=all&page=1&per_page=50',
    },
  ])
})

test('an export stream plans its create request and describes polling and reading next', async () => {
  const parsed = parseConnectorSpec({
    ...helpdesk,
    streams: [
      {
        name: 'bulk_export',
        export: {
          create: { path: '/accounts/{{ config.account }}/exports', body: { team: '{{ config.team }}' } },
          poll: { path: '/exports/{{ job.id }}' },
          status: 'status',
          done: 'DONE',
        },
        file: { format: 'csv', url: '{{ export.downloadUrl }}' },
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
      {
        name: 'doc_export',
        export: {
          create: { path: '/accounts/{{ config.account }}/reports' },
          poll: { path: '/reports/{{ job.id }}' },
          status: 'status',
          done: 'DONE',
        },
        path: '/documents/{{ export.docId }}',
        file: { format: 'jsonl', url: '{{ response.url }}' },
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
    ],
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('; '))

  expect(await plannedRequests(parsed.spec, { account: 'acme', team: 'support' })).toEqual([
    {
      stream: 'bulk_export',
      method: 'POST',
      url: 'https://api.helpdesk.test/v2/accounts/acme/exports?api_key={{ secrets.key }}',
      body: { team: 'support' },
      fetchesNext: 'polls /exports/{{ job.id }}, then fetches the file at {{ export.downloadUrl }}',
    },
    {
      stream: 'doc_export',
      method: 'POST',
      url: 'https://api.helpdesk.test/v2/accounts/acme/reports?api_key={{ secrets.key }}',
      fetchesNext: 'polls /reports/{{ job.id }}, then reads /documents/{{ export.docId }}',
    },
  ])
})
