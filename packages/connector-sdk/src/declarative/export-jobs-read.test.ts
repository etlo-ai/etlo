import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import {
  noDial,
  type Connector,
  type ConnectorContext,
  type ReadMessage,
  type TraceEvent,
} from '../connector.ts'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'

type StreamInput = ConnectorSpecInput['streams'][number]

interface Heard {
  method: string
  host: string
  path: string
  headers: Headers
  body: unknown
}

let servers: ReturnType<typeof Bun.serve>[] = []
let api: string
let elsewhere: string
let heard: Heard[] = []
let serve: (url: URL, request: Request, body: unknown) => Response | Promise<Response>

beforeAll(() => {
  const fetch = async (request: Request) => {
    const url = new URL(request.url)
    const text = request.method === 'POST' ? await request.text() : ''
    let body: unknown
    if (text) {
      try {
        body = JSON.parse(text)
      } catch {
        body = text
      }
    }
    heard.push({
      method: request.method,
      host: url.hostname,
      path: `${url.pathname}${url.search}`,
      headers: request.headers,
      body,
    })
    return serve(url, request, body)
  }
  const first = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch })
  servers = [first, Bun.serve({ hostname: '::1', port: first.port, fetch })]
  api = `http://127.0.0.1:${first.port}`
  elsewhere = `http://localhost:${first.port}`
})

afterAll(async () => {
  await Promise.all(servers.map((server) => server.stop(true)))
})

beforeEach(() => {
  heard = []
})

interface ContextOptions {
  config?: Record<string, unknown>
  secrets?: Record<string, string>
  signal?: AbortSignal
  waitingUntil?: (at: number) => void
  trace?: (event: TraceEvent) => void
}

function ctx(options: ContextOptions = {}): ConnectorContext {
  return {
    config: options.config ?? {},
    secrets: options.secrets ?? { token: 'secret-tok-123' },
    fetch: globalThis.fetch,
    dial: noDial,
    log: () => {},
    debug: () => {},
    signal: options.signal ?? new AbortController().signal,
    ...(options.waitingUntil ? { waitingUntil: options.waitingUntil } : {}),
    ...(options.trace ? { trace: options.trace } : {}),
  }
}

function buildConnector(
  streamOverrides: Record<string, unknown>,
  specOverrides: Partial<ConnectorSpecInput> = {},
): Connector {
  const parsed = parseConnectorSpec({
    id: 'reports',
    name: 'Reports',
    hosts: ['127.0.0.1', 'localhost'],
    baseUrl: api,
    config: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
    auth: { type: 'bearer', token: '{{ secrets.token }}' },
    streams: [
      {
        name: 'report',
        primaryKey: ['id'],
        schema: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            name: { type: 'string' },
          },
        },
        ...streamOverrides,
      } as StreamInput,
    ],
    ...specOverrides,
  } as ConnectorSpecInput)
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

async function readAll(connector: Connector, context: ConnectorContext = ctx(), state?: unknown) {
  const [stream] = await connector.discover(context, { landed: [] })
  const messages: ReadMessage[] = []
  let error: unknown
  try {
    for await (const message of connector.read(context, { stream: stream!, state })) {
      messages.push(message)
    }
  } catch (caught) {
    error = caught
  }
  const records = messages.flatMap((m) => (m.type === 'records' ? m.records : []))
  const checkpoints = messages.flatMap((m) => (m.type === 'checkpoint' ? [m.state] : []))
  return { records, checkpoints, messages, error }
}

const jsonLines = (rows: unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join('')

describe('two-step declarative export jobs', () => {
  test('creates, polls, and downloads a CSV file via file.url reading export and exportHeaders, stripping auth off-origin', async () => {
    let polls = 0
    serve = (url, _req, body) => {
      if (url.pathname === '/v1/exports') {
        expect(body).toEqual({ report: 'daily' })
        return Response.json({ id: 'job-42', status: 'PENDING' }, { headers: { 'x-job-token': 'jt-9' } })
      }
      if (url.pathname === '/v1/exports/job-42') {
        polls++
        if (polls === 1) return Response.json({ id: 'job-42', status: 'RUNNING' })
        return Response.json(
          { id: 'job-42', status: 'DONE', downloadUrl: `${elsewhere}/files/job-42.csv?sig=topsecret` },
          { headers: { 'x-file-ready': 'yes' } },
        )
      }
      if (url.pathname === '/files/job-42.csv') {
        return new Response('id,name\n1,Alpha\n2,Beta\n')
      }
      return new Response('not found', { status: 404 })
    }

    const connector = buildConnector({
      export: {
        create: { path: '/v1/exports', body: { report: 'daily' } },
        poll: {
          path: '/v1/exports/{{ job.id }}',
          headers: { 'X-Job-Token': '{{ $lookup(jobHeaders, "x-job-token") }}' },
        },
        status: 'status',
        done: 'DONE',
        interval: 'PT0.005S',
        maxInterval: 'PT0.01S',
      },
      file: {
        format: 'csv',
        url: '{{ $lookup(exportHeaders, "x-file-ready") = "yes" ? export.downloadUrl : "" }}',
      },
    })

    const { records, error } = await readAll(connector)
    expect(error).toBeUndefined()
    expect(records).toEqual([
      { id: 1, name: 'Alpha' },
      { id: 2, name: 'Beta' },
    ])
    expect(heard.map((h) => `${h.method} ${h.path}`)).toEqual([
      'POST /v1/exports',
      'GET /v1/exports/job-42',
      'GET /v1/exports/job-42',
      'GET /files/job-42.csv?sig=topsecret',
    ])
    expect(heard[0]?.headers.get('authorization')).toBe('Bearer secret-tok-123')
    expect(heard[1]?.headers.get('authorization')).toBe('Bearer secret-tok-123')
    expect(heard[1]?.headers.get('x-job-token')).toBe('jt-9')
    expect(heard[3]?.headers.get('authorization')).toBeNull()
  })

  test('streams multiple files via file.urls reading export, and treats an empty list cleanly', async () => {
    serve = (url) => {
      if (url.pathname === '/v1/exports') {
        return Response.json({ id: 'j1', status: 'DONE', files: [`${api}/f1.jsonl`, `${api}/f2.jsonl`] })
      }
      if (url.pathname === '/f1.jsonl') return new Response(jsonLines([{ id: 1, name: 'One' }]))
      if (url.pathname === '/f2.jsonl') return new Response(jsonLines([{ id: 2, name: 'Two' }]))
      return new Response('not found', { status: 404 })
    }

    const connector = buildConnector({
      export: {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
      },
      file: { format: 'jsonl', urls: '{{ export.files }}' },
    })

    const first = await readAll(connector)
    expect(first.error).toBeUndefined()
    expect(first.records).toEqual([
      { id: 1, name: 'One' },
      { id: 2, name: 'Two' },
    ])
    expect(heard.map((h) => `${h.method} ${h.path}`)).toEqual([
      'POST /v1/exports',
      'GET /f1.jsonl',
      'GET /f2.jsonl',
    ])

    heard = []
    serve = () => Response.json({ id: 'j2', status: 'DONE', files: [] })
    const second = await readAll(connector)
    expect(second.error).toBeUndefined()
    expect(second.records).toEqual([])
    expect(heard.map((h) => `${h.method} ${h.path}`)).toEqual(['POST /v1/exports'])
  })

  test('skips polling when create is already empty, and handles poll empty or missing URL with emptyOnMissingUrl', async () => {
    const connector = buildConnector({
      export: {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: ['DONE', 'COMPLETED'],
        empty: ['DONE_NO_DATA', 'EMPTY'],
        emptyOnMissingUrl: true,
        interval: 'PT0.005S',
      },
      file: { format: 'jsonl', url: '{{ export.downloadUrl }}' },
    })

    serve = () => Response.json({ id: 'j1', status: 'DONE_NO_DATA' })
    const immediateEmpty = await readAll(connector)
    expect(immediateEmpty.error).toBeUndefined()
    expect(immediateEmpty.records).toEqual([])
    expect(heard.map((h) => `${h.method} ${h.path}`)).toEqual(['POST /v1/exports'])

    heard = []
    serve = (url) =>
      url.pathname === '/v1/exports'
        ? Response.json({ id: 'j2', status: 'PENDING' })
        : Response.json({ id: 'j2', status: 'EMPTY' })
    const polledEmpty = await readAll(connector)
    expect(polledEmpty.error).toBeUndefined()
    expect(polledEmpty.records).toEqual([])
    expect(heard.map((h) => `${h.method} ${h.path}`)).toEqual(['POST /v1/exports', 'GET /v1/exports/j2'])

    heard = []
    serve = () => Response.json({ id: 'j3', status: 'COMPLETED', downloadUrl: null })
    const missingUrl = await readAll(connector)
    expect(missingUrl.error).toBeUndefined()
    expect(missingUrl.records).toEqual([])
  })

  test('fails when file.url is missing and emptyOnMissingUrl is false', async () => {
    const connector = buildConnector({
      export: {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
      },
      file: { format: 'jsonl', url: '{{ export.downloadUrl }}' },
    })

    serve = () => Response.json({ id: 'j1', status: 'DONE', downloadUrl: null })
    const result = await readAll(connector)
    expect(result.error).toBeInstanceOf(Error)
    expect((result.error as Error).message).toContain('rendered nothing')
  })

  test('fails immediately on terminal failed status with redacted error message', async () => {
    serve = (url) =>
      url.pathname === '/v1/exports'
        ? Response.json({ id: 'j1', status: 'PENDING' })
        : Response.json({
            id: 'j1',
            status: 'FATAL',
            detail: { reason: 'Rejected token secret-tok-123 for account' },
          })

    const connector = buildConnector({
      export: {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: '{{ response.status }}',
        done: 'DONE',
        failed: ['FAILED', 'FATAL'],
        error: 'detail.reason',
        interval: 'PT0.005S',
      },
      file: { format: 'jsonl', url: '{{ export.downloadUrl }}' },
    })

    const result = await readAll(connector)
    expect(result.error).toBeInstanceOf(Error)
    const message = (result.error as Error).message
    expect(message).toContain('FATAL')
    expect(message).toContain('Rejected token')
    expect(message).not.toContain('secret-tok-123')
    expect(heard.length).toBe(2)
  })
})

describe('three-step file export, export-then-paginate JSON, and check()', () => {
  test('three-step file export resolves document id via path reading export and downloads file.url reading response', async () => {
    serve = (url) => {
      if (url.pathname === '/v1/reports') return Response.json({ reportId: 'rep-7', status: 'IN_QUEUE' })
      if (url.pathname === '/v1/reports/rep-7') {
        return Response.json(
          { reportId: 'rep-7', status: 'DONE', reportDocumentId: 'doc-99' },
          { headers: { 'x-region': 'eu' } },
        )
      }
      if (url.pathname === '/v1/documents/doc-99') {
        return Response.json({ url: `${elsewhere}/s3/doc-99.tsv?X-Amz-Signature=abc` })
      }
      if (url.pathname === '/s3/doc-99.tsv') {
        return new Response('id\tname\n10\tWidget\n11\tGadget\n')
      }
      return new Response('not found', { status: 404 })
    }

    const connector = buildConnector({
      export: {
        create: { path: '/v1/reports' },
        poll: { path: '/v1/reports/{{ job.reportId }}' },
        status: 'status',
        done: 'DONE',
        interval: 'PT0.005S',
      },
      path: '/v1/documents/{{ export.reportDocumentId }}',
      params: { region: '{{ $lookup(exportHeaders, "x-region") }}' },
      file: { format: 'csv', delimiter: '\t', url: '{{ response.url }}' },
    })

    const { records, error } = await readAll(connector)
    expect(error).toBeUndefined()
    expect(records).toEqual([
      { id: 10, name: 'Widget' },
      { id: 11, name: 'Gadget' },
    ])
    expect(heard.map((h) => `${h.method} ${h.path}`)).toEqual([
      'POST /v1/reports',
      'GET /v1/reports/rep-7',
      'GET /v1/documents/doc-99?region=eu',
      'GET /s3/doc-99.tsv?X-Amz-Signature=abc',
    ])
    expect(heard[2]?.headers.get('authorization')).toBe('Bearer secret-tok-123')
    expect(heard[3]?.headers.get('authorization')).toBeNull()
  })

  test('export-then-paginate JSON composes export with path, POST body, headers and cursor pagination', async () => {
    serve = (url, _req, body) => {
      if (url.pathname === '/v1/queries') return Response.json({ queryId: 'q-1', state: 'QUEUED' })
      if (url.pathname === '/v1/queries/q-1') {
        return Response.json(
          { queryId: 'q-1', state: 'SUCCEEDED', resultToken: 'rt-5' },
          { headers: { 'x-shard': 's2' } },
        )
      }
      if (url.pathname === '/v1/queries/q-1/results') {
        const page = (body as { cursor?: string } | undefined)?.cursor
        if (!page) {
          return Response.json({
            rows: [
              { id: 1, name: 'First' },
              { id: 2, name: 'Second' },
            ],
            next: 'p2',
          })
        }
        return Response.json({
          rows: [{ id: 3, name: 'Third' }],
          next: null,
        })
      }
      return new Response('not found', { status: 404 })
    }

    const connector = buildConnector({
      export: {
        create: { path: '/v1/queries', body: { sql: 'SELECT *' } },
        poll: { path: '/v1/queries/{{ job.queryId }}' },
        status: 'state',
        done: 'SUCCEEDED',
        interval: 'PT0.005S',
      },
      path: '/v1/queries/{{ export.queryId }}/results',
      method: 'POST',
      headers: { 'X-Shard': '{{ $lookup(exportHeaders, "x-shard") }}' },
      body: { resultToken: '{{ export.resultToken }}' },
      records: 'rows',
      pagination: { type: 'cursor', path: 'next', param: 'cursor', in: 'body' },
    })

    const { records, error } = await readAll(connector)
    expect(error).toBeUndefined()
    expect(records).toEqual([
      { id: 1, name: 'First' },
      { id: 2, name: 'Second' },
      { id: 3, name: 'Third' },
    ])
    expect(heard.map((h) => `${h.method} ${h.path}`)).toEqual([
      'POST /v1/queries',
      'GET /v1/queries/q-1',
      'POST /v1/queries/q-1/results',
      'POST /v1/queries/q-1/results',
    ])
    expect(heard[2]?.headers.get('x-shard')).toBe('s2')
    expect(heard[2]?.body).toEqual({ resultToken: 'rt-5' })
    expect(heard[3]?.body).toEqual({ resultToken: 'rt-5', cursor: 'p2' })
  })

  test('connector.check() skips export-only streams instead of crashing or starting a job', async () => {
    serve = () => new Response('should not be called', { status: 500 })
    const connector = buildConnector({
      export: {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
      },
      file: { format: 'csv', url: '{{ export.downloadUrl }}' },
    })

    if (!connector.check) throw new Error('expected check')
    await expect(connector.check(ctx())).resolves.toBeUndefined()
    expect(heard).toEqual([])
  })

  test('readTombstones never re-runs an export job or marks live rows deleted', async () => {
    serve = (url) => {
      if (url.pathname === '/v1/exports') {
        return Response.json({ id: 'j-live', status: 'DONE', url: `${api}/live.jsonl` })
      }
      if (url.pathname === '/live.jsonl') {
        return new Response(jsonLines([{ id: 1, name: 'Alive' }]))
      }
      return new Response('not found', { status: 404 })
    }
    const parsed = parseConnectorSpec({
      id: 'reports',
      name: 'Reports',
      hosts: ['127.0.0.1'],
      baseUrl: api,
      streams: [
        {
          name: 'report',
          export: {
            create: { path: '/v1/exports' },
            poll: { path: '/v1/exports/{{ job.id }}' },
            status: 'status',
            done: 'DONE',
          },
          file: { format: 'jsonl', url: '{{ export.url }}' },
          primaryKey: ['id'],
          schema: {
            type: 'object',
            properties: {
              id: { type: 'integer' },
              name: { type: 'string' },
            },
          },
        },
      ],
    })
    if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
    const withTombstones = {
      ...parsed.spec,
      streams: parsed.spec.streams.map((stream) => ({
        ...stream,
        tombstones: { params: { deleted: 'true' } },
      })),
    }

    const result = await readAll(connectorFromSpec(withTombstones))
    expect(result.error).toBeUndefined()
    expect(result.records).toEqual([{ id: 1, name: 'Alive' }])
    expect(heard.map((h) => `${h.method} ${h.path}`)).toEqual(['POST /v1/exports', 'GET /live.jsonl'])
  })
})
