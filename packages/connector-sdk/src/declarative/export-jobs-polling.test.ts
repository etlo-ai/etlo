import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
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

interface ContextOptions {
  config?: Record<string, unknown>
  signal?: AbortSignal
  waitingUntil?: (at: number) => void
  trace?: (event: TraceEvent) => void
}

function ctx(options: ContextOptions = {}): ConnectorContext {
  return {
    config: options.config ?? {},
    secrets: {},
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
  const checkpoints = messages.flatMap((m) => (m.type === 'checkpoint' ? [m.state] : []))
  return { records, checkpoints, messages, error }
}

const jsonLines = (rows: unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join('')

describe('export job polling, backoff, timeout and abort', () => {
  test('backs off from interval to maxInterval, honours Retry-After, and reports waitingUntil on every wait', async () => {
    let polls = 0
    serve = (url) => {
      if (url.pathname === '/v1/exports') return Response.json({ id: 'j1', status: 'PENDING' })
      if (url.pathname === '/v1/exports/j1') {
        polls++
        if (polls === 1) return Response.json({ id: 'j1', status: 'RUNNING' })
        if (polls === 2) return Response.json({ id: 'j1', status: 'RUNNING' })
        if (polls === 3) {
          return Response.json({ id: 'j1', status: 'RUNNING' }, { headers: { 'Retry-After': '0.04' } })
        }
        return Response.json({ id: 'j1', status: 'DONE', url: `${api}/data.jsonl` })
      }
      return new Response(jsonLines([{ id: 1, name: 'Done', updated_at: '2026-01-01T00:00:00Z' }]))
    }

    const waits: { reason: string; ms: number }[] = []
    const deadlines: number[] = []
    const connector = buildConnector({
      export: {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        interval: 'PT0.01S',
        maxInterval: 'PT0.025S',
      },
      file: { format: 'jsonl', url: '{{ export.url }}' },
    })

    const result = await readAll(
      connector,
      ctx({
        waitingUntil: (at) => deadlines.push(at),
        trace: (event) => {
          if (event.type === 'wait') waits.push({ reason: event.reason, ms: event.ms })
        },
      }),
    )

    expect(result.error).toBeUndefined()
    expect(result.records).toEqual([{ id: 1, name: 'Done', updated_at: '2026-01-01T00:00:00.000000Z' }])
    expect(waits).toEqual([
      { reason: 'export poll', ms: 10 },
      { reason: 'export poll', ms: 20 },
      { reason: 'export poll', ms: 25 },
      { reason: 'export poll', ms: 40 },
    ])
    expect(deadlines).toHaveLength(4)
  })

  test('fails clearly past timeout naming the last observed status', async () => {
    serve = (url) =>
      url.pathname === '/v1/exports'
        ? Response.json({ id: 'slow', status: 'QUEUED' })
        : Response.json({ id: 'slow', status: 'RUNNING' })

    const connector = buildConnector({
      export: {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        interval: 'PT0.01S',
        maxInterval: 'PT0.02S',
        timeout: 'PT0.035S',
      },
      file: { format: 'jsonl', url: '{{ export.url }}' },
    })

    const result = await readAll(connector)
    expect(result.error).toBeInstanceOf(Error)
    const message = (result.error as Error).message
    expect(message).toContain('timed out')
    expect(message).toContain('RUNNING')
  })

  test('stops immediately when ctx.signal aborts during poll wait', async () => {
    serve = () => Response.json({ id: 'long', status: 'PENDING' })

    const connector = buildConnector({
      export: {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        interval: 'PT10S',
      },
      file: { format: 'jsonl', url: '{{ export.url }}' },
    })

    const controller = new AbortController()
    const started = performance.now()
    const result = await readAll(
      connector,
      ctx({
        signal: controller.signal,
        waitingUntil: () => controller.abort(new Error('sync stopped')),
      }),
    )

    expect(performance.now() - started).toBeLessThan(1000)
    expect(result.error).toBeInstanceOf(Error)
    expect((result.error as Error).message).toContain('sync stopped')
    expect(heard.map((h) => `${h.method} ${h.path}`)).toEqual(['POST /v1/exports'])
  })
})

describe('export jobs across partitions and incremental windows', () => {
  test('runs export per partition and lets an empty partition finish without blocking the rest', async () => {
    serve = (url, _req, body) => {
      if (url.pathname === '/v1/exports') {
        const region = (body as { region: string }).region
        return Response.json({ id: `job-${region}`, status: 'PENDING' })
      }
      if (url.pathname === '/v1/exports/job-us') {
        return Response.json({ status: 'DONE', url: `${api}/us.jsonl` })
      }
      if (url.pathname === '/v1/exports/job-eu') {
        return Response.json({ status: 'DONE_NO_DATA' })
      }
      if (url.pathname === '/v1/exports/job-apac') {
        return Response.json({ status: 'DONE', url: `${api}/apac.jsonl` })
      }
      if (url.pathname === '/us.jsonl') {
        return new Response(jsonLines([{ id: 1, name: 'US-1', updated_at: '2026-01-01T00:00:00Z' }]))
      }
      if (url.pathname === '/apac.jsonl') {
        return new Response(jsonLines([{ id: 2, name: 'APAC-1', updated_at: '2026-01-01T00:00:00Z' }]))
      }
      return new Response('not found', { status: 404 })
    }

    const connector = buildConnector(
      {
        partition: { type: 'list', config: 'regions', name: 'region' },
        primaryKey: ['region', 'id'],
        export: {
          create: { path: '/v1/exports', body: { region: '{{ partition.region }}' } },
          poll: { path: '/v1/exports/{{ job.id }}' },
          status: 'status',
          done: 'DONE',
          empty: 'DONE_NO_DATA',
          interval: 'PT0.005S',
        },
        file: { format: 'jsonl', url: '{{ export.url }}' },
      },
      { config: [{ key: 'regions', label: 'Regions', type: 'list', required: true }] },
    )

    const result = await readAll(connector, ctx({ config: { regions: ['us', 'eu', 'apac'] } }))
    expect(result.error).toBeUndefined()
    expect(result.records).toEqual([
      { id: 1, name: 'US-1', updated_at: '2026-01-01T00:00:00.000000Z', region: 'us' },
      { id: 2, name: 'APAC-1', updated_at: '2026-01-01T00:00:00.000000Z', region: 'apac' },
    ])
  })

  test('runs export once per incremental window with window and cursor in scope and resumes on the next sync', async () => {
    const created: unknown[] = []
    serve = (url, _req, body) => {
      if (url.pathname === '/v1/exports') {
        created.push(body)
        const { from } = body as { from: string }
        if (from.startsWith('2026-01-01')) {
          return Response.json({ id: 'w1', status: 'DONE', url: `${api}/w1.jsonl` })
        }
        if (from.startsWith('2026-01-02')) {
          return Response.json({ id: 'w2', status: 'NO_DATA' })
        }
        return Response.json({ id: 'w3', status: 'DONE', url: `${api}/w3.jsonl` })
      }
      if (url.pathname === '/w1.jsonl') {
        return new Response(
          jsonLines([
            { id: 1, name: 'Day1-A', updated_at: '2026-01-01T08:00:00Z' },
            { id: 2, name: 'Day1-B', updated_at: '2026-01-01T18:00:00Z' },
          ]),
        )
      }
      if (url.pathname === '/w3.jsonl') {
        return new Response(jsonLines([{ id: 3, name: 'Day3-A', updated_at: '2026-01-03T10:00:00Z' }]))
      }
      return new Response('not found', { status: 404 })
    }

    const connector = buildConnector({
      incremental: { cursorField: 'updated_at', start: '2026-01-01T00:00:00Z', step: 'P1D' },
      export: {
        create: {
          path: '/v1/exports',
          params: { since: '{{ cursor }}' },
          body: { from: '{{ window.start }}', to: '{{ window.end }}' },
        },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        empty: 'NO_DATA',
      },
      file: { format: 'jsonl', url: '{{ export.url }}' },
    })

    setSystemTime(new Date('2026-01-03T00:00:00Z'))
    const first = await readAll(connector)
    expect(first.error).toBeUndefined()
    expect(first.records.map((r) => r.id)).toEqual([1, 2])
    expect(created).toEqual([
      { from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z' },
      { from: '2026-01-02T00:00:00.000Z', to: '2026-01-03T00:00:00.000Z' },
    ])
    expect(heard[0]?.path).toBe('/v1/exports')

    const saved = first.checkpoints.at(-1)
    expect(saved).toBeDefined()

    created.length = 0
    heard = []
    setSystemTime(new Date('2026-01-04T00:00:00Z'))
    const second = await readAll(connector, ctx(), saved)
    expect(second.error).toBeUndefined()
    expect(second.records.map((r) => r.id)).toEqual([2, 3])
    expect(heard[0]?.path).toBe('/v1/exports?since=2026-01-01T18%3A00%3A00.000000Z')
  })
})
