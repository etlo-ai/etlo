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

interface ContextOptions {
  config?: Record<string, unknown>
  signal?: AbortSignal
  waitingUntil?: (at: number) => void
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

describe('export job pendingJob partition, window, and TTL scoping', () => {
  test('tracks pendingJob independently per partition and resumes only the interrupted partition', async () => {
    let euPolls = 0
    serve = (url, _req, body) => {
      if (url.pathname === '/v1/exports') {
        const region = (body as { region: string }).region
        return Response.json({ id: `job-${region}`, status: 'PENDING' })
      }
      if (url.pathname === '/v1/exports/job-us') {
        return Response.json({ status: 'DONE', url: `${api}/us.jsonl` })
      }
      if (url.pathname === '/v1/exports/job-eu') {
        euPolls++
        if (euPolls === 1) return Response.json({ status: 'RUNNING' })
        return Response.json({ status: 'DONE', url: `${api}/eu.jsonl` })
      }
      if (url.pathname === '/us.jsonl') {
        return new Response(jsonLines([{ id: 1, name: 'US', updated_at: '2026-01-01T10:00:00Z' }]))
      }
      if (url.pathname === '/eu.jsonl') {
        return new Response(jsonLines([{ id: 2, name: 'EU', updated_at: '2026-01-01T11:00:00Z' }]))
      }
      return new Response('not found', { status: 404 })
    }

    const connector = buildConnector(
      {
        partition: { type: 'list', config: 'regions', name: 'region' },
        primaryKey: ['region', 'id'],
        incremental: { cursorField: 'updated_at', start: '2026-01-01T00:00:00Z' },
        export: {
          create: { path: '/v1/exports', body: { region: '{{ partition.region }}' } },
          poll: { path: '/v1/exports/{{ job.id }}' },
          status: 'status',
          done: 'DONE',
          jobId: 'id',
          interval: 'PT0.005S',
        },
        file: { format: 'jsonl', url: '{{ export.url }}' },
      },
      { config: [{ key: 'regions', label: 'Regions', type: 'list', required: true }] },
    )

    setSystemTime(new Date('2026-01-01T12:00:00Z'))
    const stop = new AbortController()
    const first = await readAll(
      connector,
      ctx({
        config: { regions: ['us', 'eu'] },
        signal: stop.signal,
        waitingUntil: () => {
          if (euPolls >= 1) stop.abort(new Error('stopped on eu'))
        },
      }),
    )
    expect(first.error).toBeInstanceOf(Error)
    const saved = first.checkpoints.at(-1)!
    expect(saved.partitions['{"region":"us"}']?.cursor).toBe('2026-01-01T10:00:00.000000Z')
    expect(saved.partitions['{"region":"us"}']?.pendingJob).toBeUndefined()
    expect(saved.partitions['{"region":"eu"}']?.cursor).toBeUndefined()
    expect(saved.partitions['{"region":"eu"}']?.pendingJob?.id).toBe('job-eu')

    heard = []
    setSystemTime(new Date('2026-01-01T12:01:00Z'))
    const second = await readAll(connector, ctx({ config: { regions: ['us', 'eu'] } }), saved)
    expect(second.error).toBeUndefined()
    expect(heard.filter((h) => h.method === 'POST')).toHaveLength(1)
    expect(heard.filter((h) => h.method === 'POST')[0]?.body).toEqual({ region: 'us' })
    expect(heard.some((h) => h.method === 'GET' && h.path === '/v1/exports/job-eu')).toBe(true)
    const finalState = second.checkpoints.at(-1)!
    expect(finalState.partitions['{"region":"eu"}']?.cursor).toBe('2026-01-01T11:00:00.000000Z')
    expect(finalState.partitions['{"region":"eu"}']?.pendingJob).toBeUndefined()
  })

  test('discards a pendingJob older than ttl and runs a fresh create', async () => {
    let seq = 0
    serve = (url) => {
      if (url.pathname === '/v1/exports') return Response.json({ id: `job-${++seq}`, status: 'PENDING' })
      if (url.pathname.startsWith('/v1/exports/')) {
        return Response.json({ status: 'DONE', url: `${api}/rows.jsonl` })
      }
      return new Response(jsonLines([{ id: 1, name: 'Fresh', updated_at: '2026-01-01T00:00:00Z' }]))
    }

    const connector = buildConnector({
      export: {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        jobId: 'id',
        ttl: 'PT1H',
        interval: 'PT0.005S',
      },
      file: { format: 'jsonl', url: '{{ export.url }}' },
    })

    setSystemTime(new Date('2026-01-01T10:00:00Z'))
    const stop = new AbortController()
    const first = await readAll(
      connector,
      ctx({ signal: stop.signal, waitingUntil: () => stop.abort(new Error('stop')) }),
    )
    const saved = first.checkpoints[0]!
    expect(saved.partitions['{}']?.pendingJob?.id).toBe('job-1')

    heard = []
    setSystemTime(new Date('2026-01-01T11:00:01Z'))
    const expired = await readAll(connector, ctx(), saved)
    expect(expired.error).toBeUndefined()
    expect(heard.map((h) => `${h.method} ${h.path}`)).toEqual([
      'POST /v1/exports',
      'GET /v1/exports/job-2',
      'GET /rows.jsonl',
    ])
  })

  test('discards a pendingJob belonging to a different window and preserves Window 1 cursor when checkpointing Window 2', async () => {
    let seq = 0
    let w2Polls = 0
    serve = (url, _req, body) => {
      if (url.pathname === '/v1/exports') {
        const { from } = body as { from: string }
        const id = `job-${++seq}`
        if (from.startsWith('2026-01-01')) {
          return Response.json({ id, status: 'DONE', url: `${api}/w1.jsonl` })
        }
        return Response.json({ id, status: 'PENDING' })
      }
      if (url.pathname.startsWith('/v1/exports/')) {
        w2Polls++
        if (w2Polls === 1) return Response.json({ status: 'RUNNING' })
        return Response.json({ status: 'DONE', url: `${api}/w2.jsonl` })
      }
      if (url.pathname === '/w1.jsonl') {
        return new Response(jsonLines([{ id: 1, name: 'W1', updated_at: '2026-01-02T00:00:00Z' }]))
      }
      return new Response(jsonLines([{ id: 2, name: 'W2', updated_at: '2026-01-02T18:00:00Z' }]))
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

    setSystemTime(new Date('2026-01-03T00:00:00Z'))
    const stop = new AbortController()
    const first = await readAll(
      connector,
      ctx({
        signal: stop.signal,
        waitingUntil: () => {
          if (w2Polls >= 1) stop.abort(new Error('stop on window 2'))
        },
      }),
    )
    expect(first.error).toBeInstanceOf(Error)
    const savedOnW2 = first.checkpoints.at(-1)!
    expect(savedOnW2.partitions['{}']?.cursor).toBe('2026-01-02T00:00:00.000000Z')
    expect(savedOnW2.partitions['{}']?.pendingJob?.id).toBe('job-2')
    expect(savedOnW2.partitions['{}']?.pendingJob?.window).toEqual({
      start: '2026-01-02T00:00:00.000Z',
      end: '2026-01-03T00:00:00.000Z',
    })

    const wrongWindowState: SavedCheckpointState = {
      partitions: {
        '{}': {
          cursor: '2026-01-02T00:00:00.000000Z',
          startMs: Date.parse('2026-01-01T00:00:00Z'),
          pendingJob: {
            id: 'stale-window-job',
            createdAt: '2026-01-03T00:00:00.000Z',
            createResponse: { id: 'stale-window-job', status: 'PENDING' },
            partition: {},
            window: { start: '2026-01-01T00:00:00.000Z', end: '2026-01-02T00:00:00.000Z' },
          },
        },
      },
    }
    heard = []
    w2Polls = 1
    const mismatch = await readAll(connector, ctx(), wrongWindowState)
    expect(mismatch.error).toBeUndefined()
    expect(heard[0]).toMatchObject({ method: 'POST', path: '/v1/exports' })
    expect(heard.some((h) => h.path.includes('stale-window-job'))).toBe(false)
  })

  test('defaults ttl to PT6H and keeps pendingJob saved if the download fails before completion', async () => {
    let seq = 0
    let failDownload = true
    serve = (url) => {
      if (url.pathname === '/v1/exports') return Response.json({ id: `job-${++seq}`, status: 'PENDING' })
      if (url.pathname.startsWith('/v1/exports/')) {
        return Response.json({ status: 'DONE', url: `${api}/file.jsonl` })
      }
      if (url.pathname === '/file.jsonl') {
        if (failDownload) return new Response('gone', { status: 404 })
        return new Response(
          jsonLines([{ id: 5, name: 'AfterDownloadRetry', updated_at: '2026-01-01T08:00:00Z' }]),
        )
      }
      return new Response('not found', { status: 404 })
    }

    const connector = buildConnector({
      incremental: { cursorField: 'updated_at', start: '2026-01-02T00:00:00Z', step: 'P1D' },
      export: {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        jobId: 'id',
        interval: 'PT0.005S',
      },
      file: { format: 'jsonl', url: '{{ export.url }}' },
    })

    setSystemTime(new Date('2026-01-02T01:00:00Z'))
    const failedDownload = await readAll(connector)
    expect(failedDownload.error).toBeInstanceOf(Error)
    const saved = failedDownload.checkpoints.at(-1)!
    expect(saved.partitions['{}']?.cursor).toBeUndefined()
    expect(saved.partitions['{}']?.pendingJob?.id).toBe('job-1')

    heard = []
    failDownload = false
    setSystemTime(new Date('2026-01-02T06:59:00Z'))
    const withinDefaultTtl = await readAll(connector, ctx(), saved)
    expect(withinDefaultTtl.error).toBeUndefined()
    expect(withinDefaultTtl.records.map((r) => r.id)).toEqual([5])
    expect(heard.some((h) => h.method === 'POST' && h.path === '/v1/exports')).toBe(false)
    expect(heard[0]).toMatchObject({ method: 'GET', path: '/v1/exports/job-1' })

    heard = []
    setSystemTime(new Date('2026-01-02T07:00:01Z'))
    const pastDefaultTtl = await readAll(connector, ctx(), saved)
    expect(pastDefaultTtl.error).toBeUndefined()
    expect(heard[0]).toMatchObject({ method: 'POST', path: '/v1/exports' })
  })

  test('preserves a later-window pendingJob across window 1 when retrying without a cursor', async () => {
    let seq = 0
    let stopOnWindow2 = true
    const createdWindows: { start?: string; end?: string; id: string }[] = []
    serve = (url, req, rawBody) => {
      if (url.pathname === '/v1/exports' && req.method === 'POST') {
        const body = (rawBody ?? {}) as { start?: string; end?: string }
        const id = `job-${++seq}`
        createdWindows.push({ ...body, id })
        return Response.json({ id, status: 'PENDING' })
      }
      if (url.pathname.startsWith('/v1/exports/')) {
        const id = url.pathname.slice('/v1/exports/'.length)
        if (id === 'job-2' && stopOnWindow2) {
          stopOnWindow2 = false
          return new Response('transient', { status: 400 })
        }
        return Response.json({ status: 'DONE', url: `${api}/files/${id}.jsonl` })
      }
      if (url.pathname === '/files/job-1.jsonl' || url.pathname === '/files/job-3.jsonl') {
        return new Response('')
      }
      if (url.pathname === '/files/job-2.jsonl') {
        return new Response(jsonLines([{ id: 20, name: 'Win2', updated_at: '2026-01-02T10:00:00Z' }]))
      }
      return new Response('not found', { status: 404 })
    }

    const connector = buildConnector({
      incremental: { cursorField: 'updated_at', start: '2026-01-01T00:00:00Z', step: 'P1D' },
      export: {
        create: {
          path: '/v1/exports',
          body: { start: '{{ window.start }}', end: '{{ window.end }}' },
        },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        jobId: 'id',
        interval: 'PT0.005S',
      },
      file: { format: 'jsonl', url: '{{ export.url }}' },
    })

    setSystemTime(new Date('2026-01-02T12:00:00Z'))
    const first = await readAll(connector)
    expect(first.error).toBeInstanceOf(Error)
    const saved = first.checkpoints.at(-1)!
    expect(saved.partitions['{}']?.cursor).toBeUndefined()
    expect(saved.partitions['{}']?.pendingJob?.id).toBe('job-2')

    heard = []
    const retry = await readAll(connector, ctx(), saved)
    expect(retry.error).toBeUndefined()
    expect(retry.records.map((r) => r.id)).toEqual([20])
    expect(createdWindows.map((w) => w.id)).toEqual(['job-1', 'job-2', 'job-3'])
    expect(heard.some((h) => h.method === 'GET' && h.path === '/v1/exports/job-2')).toBe(true)
  })

  test('anchors a resumed live-end window across 30m and midnight retries, after empty W1, and skips anchoring once expired', async () => {
    let seq = 0
    let failJob = true
    const createdEnds: string[] = []
    const emptyJobs = new Set<string>()
    serve = (url, req, rawBody) => {
      if (url.pathname === '/v1/exports' && req.method === 'POST') {
        const body = (rawBody ?? {}) as { start?: string; end?: string }
        const id = `job-${++seq}`
        if (body.start === '2026-01-01T00:00:00.000Z') emptyJobs.add(id)
        if (body.end) createdEnds.push(body.end)
        return Response.json({ id, status: 'PENDING' })
      }
      if (url.pathname.startsWith('/v1/exports/')) {
        const id = url.pathname.slice('/v1/exports/'.length)
        if (id === 'job-2' && failJob) {
          failJob = false
          return new Response('offline', { status: 400 })
        }
        return Response.json({ status: 'DONE', url: `${api}/files/${id}.jsonl` })
      }
      if (url.pathname.startsWith('/files/')) {
        const id = url.pathname.slice('/files/'.length, -'.jsonl'.length)
        if (emptyJobs.has(id)) return new Response('')
        return new Response(jsonLines([{ id: 9, name: 'Row', updated_at: '2026-01-02T22:00:00Z' }]))
      }
      return new Response('not found', { status: 404 })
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
        create: { path: '/v1/exports', body: { start: '{{ window.start }}', end: '{{ window.end }}' } },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        jobId: 'id',
        ttl: 'PT2H',
        interval: 'PT0.005S',
      },
      file: { format: 'jsonl', url: '{{ export.url }}' },
    })

    setSystemTime(new Date('2026-01-02T23:00:00Z'))
    const first = await readAll(connector)
    expect(first.error).toBeInstanceOf(Error)
    const saved = first.checkpoints.at(-1)!
    expect(saved.partitions['{}']?.cursor).toBeUndefined()
    expect(saved.partitions['{}']?.pendingJob?.id).toBe('job-2')

    heard = []
    setSystemTime(new Date('2026-01-02T23:30:00Z'))
    const retry30m = await readAll(connector, ctx(), saved)
    expect(retry30m.error).toBeUndefined()
    expect(heard.some((h) => h.method === 'GET' && h.path === '/v1/exports/job-2')).toBe(true)
    expect(retry30m.records[0]?.window_end).toBe('2026-01-02T23:00:00.000Z')

    heard = []
    setSystemTime(new Date('2026-01-03T00:30:00Z'))
    const retryNextDay = await readAll(connector, ctx(), saved)
    expect(retryNextDay.error).toBeUndefined()
    expect(heard.some((h) => h.method === 'GET' && h.path === '/v1/exports/job-2')).toBe(true)
    expect(retryNextDay.records[0]?.window_end).toBe('2026-01-02T23:00:00.000Z')

    createdEnds.length = 0
    setSystemTime(new Date('2026-01-03T02:00:00Z'))
    const expired = await readAll(connector, ctx(), saved)
    expect(expired.error).toBeUndefined()
    expect(createdEnds.at(-1)).toBe('2026-01-03T02:00:00.000Z')
  })
})
