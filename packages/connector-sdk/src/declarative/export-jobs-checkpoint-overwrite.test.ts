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

type CheckpointMessage = Extract<ReadMessage, { type: 'checkpoint' }>

async function readAll(
  connector: Connector,
  options: { context?: ConnectorContext; state?: unknown; overwrite?: true } = {},
) {
  const context = options.context ?? ctx()
  const [stream] = await connector.discover(context, { landed: [] })
  const messages: ReadMessage[] = []
  let error: unknown
  try {
    for await (const message of connector.read(context, {
      stream: stream!,
      state: options.state,
      ...(options.overwrite ? { overwrite: true as const } : {}),
    })) {
      messages.push(message)
    }
  } catch (caught) {
    error = caught
  }
  const checkpoints = messages.flatMap((m): CheckpointMessage[] => (m.type === 'checkpoint' ? [m] : []))
  return { checkpoints, messages, error }
}

const jsonLines = (rows: unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join('')

describe('export job overwrite checkpointing', () => {
  test('windowed overwrite retry preserves a later window queued pendingJob when an earlier window returns rows and finishes', async () => {
    let seq = 0
    const created: { id: string; from?: string; to?: string }[] = []
    let w2PollAttempts = 0
    serve = (url, req, raw) => {
      if (url.pathname === '/v1/exports' && req.method === 'POST') {
        const body = (raw ?? {}) as { from?: string; to?: string }
        const id = `job-${++seq}`
        created.push({ id, ...body })
        if (body.from === '2026-01-01T00:00:00.000Z') {
          return Response.json({ id, status: 'DONE', url: `${api}/w1.jsonl` })
        }
        return Response.json({ id, status: 'PENDING' })
      }
      if (url.pathname === '/w1.jsonl') {
        return new Response(jsonLines([{ id: 1, name: 'W1', updated_at: '2026-01-01T12:00:00Z' }]))
      }
      if (url.pathname === '/v1/exports/job-w2') {
        w2PollAttempts++
        if (w2PollAttempts === 1) return new Response('transient', { status: 400 })
        return Response.json({ id: 'job-w2', status: 'DONE', url: `${api}/w2.jsonl` })
      }
      if (url.pathname === '/w2.jsonl') {
        return new Response(jsonLines([{ id: 2, name: 'W2', updated_at: '2026-01-02T06:00:00Z' }]))
      }
      return new Response('unexpected', { status: 404 })
    }

    const connector = buildConnector({
      incremental: { cursorField: 'updated_at', start: '2026-01-01T00:00:00Z', step: 'P1D', order: 'asc' },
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

    setSystemTime(new Date('2026-01-02T12:00:00Z'))
    const savedW2: SavedCheckpointState = {
      partitions: {
        '{}': {
          pendingJob: {
            id: 'job-w2',
            createdAt: '2026-01-02T11:30:00.000Z',
            createResponse: { id: 'job-w2', status: 'PENDING' },
            partition: {},
            window: { start: '2026-01-02T00:00:00.000Z', end: '2026-01-02T12:00:00.000Z' },
            liveEnd: true,
          },
        },
      },
    }

    const retry1 = await readAll(connector, { state: savedW2, overwrite: true })
    expect(retry1.error).toBeInstanceOf(Error)
    expect(w2PollAttempts).toBe(1)
    expect(retry1.checkpoints.length).toBeGreaterThan(0)
    for (const checkpoint of retry1.checkpoints) {
      const saved = checkpoint.state as SavedCheckpointState
      expect(saved.partitions['{}']?.cursor).toBeUndefined()
      expect(saved.partitions['{}']?.pendingJob?.id).toBe('job-w2')
      expect(checkpoint.resumable).toBe(true)
    }

    heard = []
    const lastState = retry1.checkpoints.at(-1)?.state
    const retry2 = await readAll(connector, { state: lastState, overwrite: true })
    expect(retry2.error).toBeUndefined()
    expect(w2PollAttempts).toBe(2)
    expect(created.filter((c) => c.from === '2026-01-02T00:00:00.000Z')).toHaveLength(0)
    expect(heard.some((h) => h.method === 'GET' && h.path === '/v1/exports/job-w2')).toBe(true)
    const finalCheckpoint = retry2.checkpoints.at(-1)!
    expect(finalCheckpoint.resumable).toBeUndefined()
    expect((finalCheckpoint.state as SavedCheckpointState).partitions).toEqual({})
  })

  test('strips mid-download ascending cursors in overwrite mode while keeping pendingJob and resumable true', async () => {
    serve = (url, req) => {
      if (url.pathname === '/v1/exports' && req.method === 'POST') {
        return Response.json({ id: 'job-asc', status: 'PENDING' })
      }
      if (url.pathname === '/v1/exports/job-asc') {
        return Response.json({ id: 'job-asc', status: 'DONE', url: '/pages?page=1' })
      }
      if (url.pathname === '/pages' && url.searchParams.get('page') === '1') {
        return Response.json({
          data: [{ id: 1, name: 'First', updated_at: '2026-01-01T01:00:00Z' }],
          next: `${api}/pages?page=2`,
        })
      }
      if (url.pathname === '/pages' && url.searchParams.get('page') === '2') {
        return Response.json({
          data: [{ id: 2, name: 'Second', updated_at: '2026-01-01T02:00:00Z' }],
        })
      }
      return new Response('unexpected', { status: 404 })
    }

    const connector = buildConnector({
      path: '{{ export.url }}',
      records: 'data',
      pagination: { type: 'next_url', path: 'next' },
      incremental: { cursorField: 'updated_at', order: 'asc' },
      export: {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        jobId: 'id',
        interval: 'PT0.005S',
      },
    })

    setSystemTime(new Date('2026-01-01T12:00:00Z'))
    const res = await readAll(connector, { overwrite: true })
    expect(res.error).toBeUndefined()
    expect(res.checkpoints.length).toBeGreaterThanOrEqual(3)

    const midDownload = res.checkpoints.slice(0, -1)
    for (const checkpoint of midDownload) {
      const saved = (checkpoint.state as SavedCheckpointState).partitions['{}']
      expect(saved?.cursor).toBeUndefined()
      expect(saved?.pendingJob?.id).toBe('job-asc')
      expect(checkpoint.resumable).toBe(true)
    }

    const finalCheckpoint = res.checkpoints.at(-1)!
    expect(finalCheckpoint.resumable).toBeUndefined()
    expect((finalCheckpoint.state as SavedCheckpointState).partitions).toEqual({})
  })

  test('overwrite cross-partition resume keeps resumable true only while a fresh remaining partition pendingJob exists', async () => {
    serve = (url, req, raw) => {
      if (url.pathname === '/v1/exports' && req.method === 'POST') {
        const { region } = (raw ?? {}) as { region: string }
        return Response.json({ id: `fresh-${region}`, status: 'DONE', url: `${api}/${region}.jsonl` })
      }
      if (url.pathname === '/v1/exports/job-eu') {
        return Response.json({ id: 'job-eu', status: 'DONE', url: `${api}/eu.jsonl` })
      }
      if (url.pathname === '/us.jsonl') {
        return new Response(jsonLines([{ id: 1, name: 'US', updated_at: '2026-01-01T10:00:00Z' }]))
      }
      if (url.pathname === '/eu.jsonl') {
        return new Response(jsonLines([{ id: 2, name: 'EU', updated_at: '2026-01-01T11:00:00Z' }]))
      }
      return new Response('unexpected', { status: 404 })
    }

    const connector = buildConnector(
      {
        partition: { type: 'list', config: 'regions', name: 'region' },
        primaryKey: ['region', 'id'],
        incremental: { cursorField: 'updated_at', order: 'asc' },
        export: {
          create: { path: '/v1/exports', body: { region: '{{ partition.region }}' } },
          poll: { path: '/v1/exports/{{ job.id }}' },
          status: 'status',
          done: 'DONE',
          jobId: 'id',
          ttl: 'PT2H',
          interval: 'PT0.005S',
        },
        file: { format: 'jsonl', url: '{{ export.url }}' },
      },
      { config: [{ key: 'regions', label: 'Regions', type: 'list', required: true }] },
    )

    setSystemTime(new Date('2026-01-01T12:00:00Z'))
    const freshSaved: SavedCheckpointState = {
      partitions: {
        '{"region":"eu"}': {
          pendingJob: {
            id: 'job-eu',
            createdAt: '2026-01-01T11:30:00.000Z',
            createResponse: { id: 'job-eu', status: 'PENDING' },
            partition: { region: 'eu' },
          },
        },
      },
    }

    const freshRun = await readAll(connector, {
      context: ctx({ regions: ['us', 'eu'] }),
      state: freshSaved,
      overwrite: true,
    })
    expect(freshRun.error).toBeUndefined()
    const afterUs = freshRun.checkpoints.find(
      (cp) => (cp.state as SavedCheckpointState).partitions['{"region":"eu"}']?.pendingJob?.id === 'job-eu',
    )
    expect(afterUs?.resumable).toBe(true)
    expect(freshRun.checkpoints.at(-1)?.resumable).toBeUndefined()

    const expiredSaved: SavedCheckpointState = {
      partitions: {
        '{"region":"eu"}': {
          pendingJob: {
            id: 'job-eu-old',
            createdAt: '2026-01-01T08:00:00.000Z',
            createResponse: { id: 'job-eu-old', status: 'PENDING' },
            partition: { region: 'eu' },
          },
        },
      },
    }
    const expiredRun = await readAll(connector, {
      context: ctx({ regions: ['us', 'eu'] }),
      state: expiredSaved,
      overwrite: true,
    })
    expect(expiredRun.error).toBeUndefined()
    expect(expiredRun.checkpoints.some((cp) => cp.resumable === true)).toBe(false)

    const removedRun = await readAll(connector, {
      context: ctx({ regions: ['us'] }),
      state: freshSaved,
      overwrite: true,
    })
    expect(removedRun.error).toBeUndefined()
    expect(removedRun.checkpoints.some((cp) => cp.resumable === true)).toBe(false)
  })

  test('merge mode does not mark partition A checkpoints resumable because of an expired or removed partition pendingJob', async () => {
    serve = (url, req, raw) => {
      if (url.pathname === '/v1/exports' && req.method === 'POST') {
        const { region } = (raw ?? {}) as { region: string }
        return Response.json({ id: `fresh-${region}`, status: 'DONE', url: `${api}/${region}.jsonl` })
      }
      if (url.pathname === '/us.jsonl') {
        return new Response(jsonLines([{ id: 1, name: 'US', updated_at: '2026-01-01T10:00:00Z' }]))
      }
      if (url.pathname === '/eu.jsonl') {
        return new Response(jsonLines([{ id: 2, name: 'EU', updated_at: '2026-01-01T11:00:00Z' }]))
      }
      return new Response('unexpected', { status: 404 })
    }

    const connector = buildConnector(
      {
        partition: { type: 'list', config: 'regions', name: 'region' },
        primaryKey: ['region', 'id'],
        incremental: { cursorField: 'updated_at', order: 'asc' },
        export: {
          create: { path: '/v1/exports', body: { region: '{{ partition.region }}' } },
          poll: { path: '/v1/exports/{{ job.id }}' },
          status: 'status',
          done: 'DONE',
          jobId: 'id',
          ttl: 'PT2H',
          interval: 'PT0.005S',
        },
        file: { format: 'jsonl', url: '{{ export.url }}' },
      },
      { config: [{ key: 'regions', label: 'Regions', type: 'list', required: true }] },
    )

    setSystemTime(new Date('2026-01-01T12:00:00Z'))
    const staleSaved: SavedCheckpointState = {
      partitions: {
        '{"region":"eu"}': {
          pendingJob: {
            id: 'job-eu-old',
            createdAt: '2026-01-01T08:00:00.000Z',
            createResponse: { id: 'job-eu-old', status: 'PENDING' },
            partition: { region: 'eu' },
          },
        },
        '{"region":"apac"}': {
          pendingJob: {
            id: 'job-apac-removed',
            createdAt: '2026-01-01T11:30:00.000Z',
            createResponse: { id: 'job-apac-removed', status: 'PENDING' },
            partition: { region: 'apac' },
          },
        },
      },
    }

    const mergeRun = await readAll(connector, {
      context: ctx({ regions: ['us', 'eu'] }),
      state: staleSaved,
    })
    expect(mergeRun.error).toBeUndefined()
    expect(mergeRun.checkpoints.length).toBeGreaterThan(0)
    expect(mergeRun.checkpoints.some((cp) => cp.resumable === true)).toBe(false)
  })
})
