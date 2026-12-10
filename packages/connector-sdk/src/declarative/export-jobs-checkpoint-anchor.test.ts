import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { noDial, type Connector, type ConnectorContext, type ReadMessage } from '../connector.ts'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import type { SavedCheckpointState } from './stream-state.ts'

type StreamInput = ConnectorSpecInput['streams'][number]

interface Heard {
  method: string
  path: string
  body: unknown
}

let server: ReturnType<typeof Bun.serve>
let api: string
let heard: Heard[] = []
let serve: (url: URL, request: Request, body: unknown) => Response | Promise<Response>

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const text = request.method === 'POST' ? await request.text() : ''
      const body = text ? (JSON.parse(text) as unknown) : undefined
      heard.push({ method: request.method, path: `${url.pathname}${url.search}`, body })
      return serve(url, request, body)
    },
  })
  api = `http://127.0.0.1:${server.port}`
})

afterAll(async () => {
  await server.stop(true)
})

beforeEach(() => {
  heard = []
})

afterEach(() => {
  setSystemTime()
})

function ctx(config: Record<string, unknown> = {}): ConnectorContext {
  return {
    config,
    secrets: {},
    fetch: globalThis.fetch,
    dial: noDial,
    log: () => {},
    debug: () => {},
    signal: new AbortController().signal,
  }
}

function buildConnector(
  streamOverrides: Record<string, unknown>,
  specOverrides: Partial<ConnectorSpecInput> = {},
): Connector {
  const parsed = parseConnectorSpec({
    id: 'reports',
    name: 'Reports',
    hosts: ['127.0.0.1'],
    baseUrl: api,
    streams: [
      {
        name: 'report',
        primaryKey: ['id'],
        schema: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            name: { type: 'string' },
            updated_at: { type: 'string', format: 'date-time' },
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
  const checkpoints = messages.flatMap((m) =>
    m.type === 'checkpoint' ? [m.state as SavedCheckpointState] : [],
  )
  return { records, checkpoints, messages, error }
}

const jsonLines = (rows: unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join('')

describe('export job anchor-window and partition-key guards', () => {
  test('ignores a fresh pendingJob anchor window when incremental.start moves earlier', async () => {
    const created: { from?: string; to?: string }[] = []
    serve = (url, req, raw) => {
      if (url.pathname === '/v1/exports' && req.method === 'POST') {
        created.push((raw ?? {}) as { from?: string; to?: string })
        return Response.json({ id: `fresh-${created.length}`, status: 'DONE', url: `${api}/rows.jsonl` })
      }
      if (url.pathname === '/rows.jsonl') {
        return new Response(jsonLines([{ id: 1, name: 'Earlier', updated_at: '2026-01-03T10:00:00Z' }]))
      }
      return new Response('unexpected', { status: 404 })
    }

    const connector = buildConnector({
      incremental: { cursorField: 'updated_at', start: '2026-01-01T00:00:00Z', step: 'P1D' },
      export: {
        create: { path: '/v1/exports', body: { from: '{{ window.start }}', to: '{{ window.end }}' } },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        jobId: 'id',
      },
      file: { format: 'jsonl', url: '{{ export.url }}' },
    })

    setSystemTime(new Date('2026-01-03T23:00:00Z'))
    const saved: SavedCheckpointState = {
      partitions: {
        '{}': {
          cursor: '2026-01-03T06:00:00.000000Z',
          startMs: Date.parse('2026-01-03T00:00:00Z'),
          pendingJob: {
            id: 'old-anchor-job',
            createdAt: '2026-01-03T22:00:00.000Z',
            createResponse: { id: 'old-anchor-job', status: 'PENDING' },
            partition: {},
            window: { start: '2026-01-03T06:00:00.000Z', end: '2026-01-03T22:00:00.000Z' },
            liveEnd: true,
          },
        },
      },
    }

    const res = await readAll(connector, ctx(), saved)
    expect(res.error).toBeUndefined()
    expect(heard.some((h) => h.path.includes('old-anchor-job'))).toBe(false)
    expect(created).toEqual([
      { from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z' },
      { from: '2026-01-02T00:00:00.000Z', to: '2026-01-03T00:00:00.000Z' },
      { from: '2026-01-03T00:00:00.000Z', to: '2026-01-03T23:00:00.000Z' },
    ])
    const finalPartition = res.checkpoints.at(-1)?.partitions['{}']
    expect(finalPartition).toEqual({
      cursor: '2026-01-03T10:00:00.000000Z',
      startMs: Date.parse('2026-01-01T00:00:00Z'),
    })
    expect('pendingJob' in (finalPartition ?? {})).toBe(false)
  })

  test('ignores a fresh pendingJob whose saved partition does not match the current partition key', async () => {
    const created: { region?: string; to?: string }[] = []
    serve = (url, req, raw) => {
      if (url.pathname === '/v1/exports' && req.method === 'POST') {
        created.push((raw ?? {}) as { region?: string; to?: string })
        return Response.json({ id: 'fresh-us', status: 'DONE', url: `${api}/us.jsonl` })
      }
      if (url.pathname === '/us.jsonl') {
        return new Response(jsonLines([{ id: 1, name: 'US', updated_at: '2026-01-01T12:00:00Z' }]))
      }
      return new Response('unexpected', { status: 404 })
    }

    const connector = buildConnector(
      {
        partition: { type: 'list', config: 'regions', name: 'region' },
        primaryKey: ['region', 'id'],
        incremental: { cursorField: 'updated_at', start: '2026-01-01T00:00:00Z', step: 'P1D' },
        export: {
          create: { path: '/v1/exports', body: { region: '{{ partition.region }}', to: '{{ window.end }}' } },
          poll: { path: '/v1/exports/{{ job.id }}' },
          status: 'status',
          done: 'DONE',
          jobId: 'id',
        },
        file: { format: 'jsonl', url: '{{ export.url }}' },
      },
      { config: [{ key: 'regions', label: 'Regions', type: 'list', required: true }] },
    )

    setSystemTime(new Date('2026-01-01T18:00:00Z'))
    const saved: SavedCheckpointState = {
      partitions: {
        '{"region":"us"}': {
          pendingJob: {
            id: 'wrong-partition-job',
            createdAt: '2026-01-01T17:00:00.000Z',
            createResponse: { id: 'wrong-partition-job', status: 'PENDING' },
            partition: { region: 'eu' },
            window: { start: '2026-01-01T00:00:00.000Z', end: '2026-01-01T17:00:00.000Z' },
            liveEnd: true,
          },
        },
      },
    }

    const res = await readAll(connector, ctx({ regions: ['us'] }), saved)
    expect(res.error).toBeUndefined()
    expect(heard.some((h) => h.path.includes('wrong-partition-job'))).toBe(false)
    expect(created).toEqual([{ region: 'us', to: '2026-01-01T18:00:00.000Z' }])
  })

  test('reuses a fresh live-end pendingJob on a later window after an empty earlier window when retrying at a later time', async () => {
    let seq = 0
    let failFirstW2Poll = true
    const created: { id: string; from?: string; to?: string }[] = []
    serve = (url, req, raw) => {
      if (url.pathname === '/v1/exports' && req.method === 'POST') {
        const body = (raw ?? {}) as { from?: string; to?: string }
        const id = `job-${++seq}`
        created.push({ id, ...body })
        if (body.from === '2026-01-01T00:00:00.000Z') {
          return Response.json({ id, status: 'DONE', url: `${api}/empty.jsonl` })
        }
        return Response.json({ id, status: 'PENDING' })
      }
      if (url.pathname.startsWith('/v1/exports/')) {
        const id = url.pathname.slice('/v1/exports/'.length)
        if (id === 'job-2' && failFirstW2Poll) {
          failFirstW2Poll = false
          return new Response('transient', { status: 400 })
        }
        return Response.json({ id, status: 'DONE', url: `${api}/w2.jsonl` })
      }
      if (url.pathname === '/empty.jsonl') return new Response('')
      if (url.pathname === '/w2.jsonl') {
        return new Response(jsonLines([{ id: 42, name: 'LiveEnd', updated_at: '2026-01-02T11:30:00Z' }]))
      }
      return new Response('unexpected', { status: 404 })
    }

    const connector = buildConnector({
      incremental: { cursorField: 'updated_at', start: '2026-01-01T00:00:00Z', step: 'P1D' },
      export: {
        create: { path: '/v1/exports', body: { from: '{{ window.start }}', to: '{{ window.end }}' } },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        jobId: 'id',
        interval: 'PT0.005S',
      },
      file: { format: 'jsonl', url: '{{ export.url }}' },
    })

    const initialState: SavedCheckpointState = {
      partitions: {
        '{}': {
          cursor: '2026-01-01T00:00:00.000000Z',
          startMs: Date.parse('2026-01-01T00:00:00Z'),
        },
      },
    }

    setSystemTime(new Date('2026-01-02T12:00:00Z'))
    const first = await readAll(connector, ctx(), initialState)
    expect(first.error).toBeInstanceOf(Error)
    const saved = first.checkpoints.at(-1)!
    expect(saved.partitions['{}']?.cursor).toBe('2026-01-01T00:00:00.000000Z')
    expect(saved.partitions['{}']?.pendingJob).toMatchObject({
      id: 'job-2',
      window: { start: '2026-01-02T00:00:00.000Z', end: '2026-01-02T12:00:00.000Z' },
      liveEnd: true,
    })

    heard = []
    setSystemTime(new Date('2026-01-02T13:00:00Z'))
    const retry = await readAll(connector, ctx(), saved)
    expect(retry.error).toBeUndefined()
    expect(created.filter((c) => c.from === '2026-01-02T00:00:00.000Z')).toHaveLength(1)
    expect(heard.some((h) => h.method === 'GET' && h.path === '/v1/exports/job-2')).toBe(true)
    const finalPartition = retry.checkpoints.at(-1)?.partitions['{}']
    expect(finalPartition).toEqual({
      cursor: '2026-01-02T11:30:00.000000Z',
      startMs: Date.parse('2026-01-01T00:00:00Z'),
    })
  })

  test('maps resumed live-end export rows against the pending job window.end instead of the retry time', async () => {
    let seq = 0
    let failFirstW2Poll = true
    serve = (url, req, raw) => {
      if (url.pathname === '/v1/exports' && req.method === 'POST') {
        const body = (raw ?? {}) as { from?: string }
        const id = `job-${++seq}`
        if (body.from === '2026-01-01T00:00:00.000Z') {
          return Response.json({ id, status: 'DONE', url: `${api}/empty.jsonl` })
        }
        return Response.json({ id, status: 'PENDING' })
      }
      if (url.pathname.startsWith('/v1/exports/')) {
        const id = url.pathname.slice('/v1/exports/'.length)
        if (id === 'job-2' && failFirstW2Poll) {
          failFirstW2Poll = false
          return new Response('transient', { status: 400 })
        }
        return Response.json({ id, status: 'DONE', url: `${api}/w2.jsonl` })
      }
      if (url.pathname === '/empty.jsonl') return new Response('')
      if (url.pathname === '/w2.jsonl') {
        return new Response(jsonLines([{ id: 42, name: 'LiveEnd', updated_at: '2026-01-02T11:30:00Z' }]))
      }
      return new Response('unexpected', { status: 404 })
    }

    const connector = buildConnector({
      incremental: { cursorField: 'updated_at', start: '2026-01-01T00:00:00Z', step: 'P1D' },
      computed: { window_end: '{{ window.end }}' },
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          name: { type: 'string' },
          updated_at: { type: 'string', format: 'date-time' },
          window_end: { type: 'string' },
        },
      },
      export: {
        create: { path: '/v1/exports', body: { from: '{{ window.start }}', to: '{{ window.end }}' } },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        jobId: 'id',
        interval: 'PT0.005S',
      },
      file: { format: 'jsonl', url: '{{ export.url }}' },
    })

    const initialState: SavedCheckpointState = {
      partitions: {
        '{}': {
          cursor: '2026-01-01T00:00:00.000000Z',
          startMs: Date.parse('2026-01-01T00:00:00Z'),
        },
      },
    }

    setSystemTime(new Date('2026-01-02T12:00:00Z'))
    const first = await readAll(connector, ctx(), initialState)
    expect(first.error).toBeInstanceOf(Error)
    const saved = first.checkpoints.at(-1)!

    setSystemTime(new Date('2026-01-02T13:00:00Z'))
    const retry = await readAll(connector, ctx(), saved)
    expect(retry.error).toBeUndefined()
    expect(retry.records).toEqual([
      {
        id: 42,
        name: 'LiveEnd',
        updated_at: '2026-01-02T11:30:00.000000Z',
        window_end: '2026-01-02T12:00:00.000Z',
      },
    ])
  })
})
