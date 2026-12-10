import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import {
  noDial,
  type Connector,
  type ConnectorContext,
  type ReadMessage,
  type TraceEvent,
} from '../connector.ts'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import type { SavedCheckpointState } from './stream-state.ts'

type StreamInput = ConnectorSpecInput['streams'][number]

interface Heard {
  method: string
  path: string
  headers: Headers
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
      heard.push({
        method: request.method,
        path: `${url.pathname}${url.search}`,
        headers: request.headers,
        body,
      })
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
  const checkpointMessages = messages.filter((m) => m.type === 'checkpoint')
  const checkpoints = checkpointMessages.map((m) => m.state as SavedCheckpointState)
  return { records, checkpoints, checkpointMessages, messages, error }
}

const jsonLines = (rows: unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join('')

describe('export job pendingJob checkpointing and resume', () => {
  test('checkpoints pendingJob after create without moving the cursor, resumes polling with job and jobHeaders, and clears pendingJob once read succeeds', async () => {
    let polls = 0
    serve = (url) => {
      if (url.pathname === '/v1/exports') {
        return Response.json({ id: 'job-99', status: 'PENDING' }, { headers: { 'x-job-token': 'tok-99' } })
      }
      if (url.pathname === '/v1/exports/job-99') {
        polls++
        if (polls === 1) return Response.json({ id: 'job-99', status: 'RUNNING' })
        return Response.json({ id: 'job-99', status: 'DONE', url: `${api}/job-99.jsonl` })
      }
      if (url.pathname === '/job-99.jsonl') {
        return new Response(
          jsonLines([
            { id: 1, name: 'First', updated_at: '2026-01-02T10:00:00Z' },
            { id: 2, name: 'Second', updated_at: '2026-01-02T12:00:00Z' },
          ]),
        )
      }
      return new Response('not found', { status: 404 })
    }

    const connector = buildConnector({
      incremental: { cursorField: 'updated_at', start: '2026-01-01T00:00:00Z', step: 'P1D' },
      export: {
        create: {
          path: '/v1/exports',
          body: { from: '{{ window.start }}', to: '{{ window.end }}' },
        },
        poll: {
          path: '/v1/exports/{{ job.id }}',
          headers: { 'X-Job-Token': '{{ $lookup(jobHeaders, "x-job-token") }}' },
        },
        status: 'status',
        done: 'DONE',
        jobId: 'id',
        interval: 'PT0.005S',
        maxInterval: 'PT0.01S',
      },
      file: { format: 'jsonl', url: '{{ export.url }}' },
    })

    setSystemTime(new Date('2026-01-02T14:00:00Z'))
    const initialState: SavedCheckpointState = {
      partitions: {
        '{}': { cursor: '2026-01-02T00:00:00.000000Z', startMs: Date.parse('2026-01-01T00:00:00Z') },
      },
    }
    const controller = new AbortController()
    const first = await readAll(
      connector,
      ctx({
        signal: controller.signal,
        waitingUntil: () => {
          if (polls >= 1) controller.abort(new Error('stopped mid-poll'))
        },
      }),
      initialState,
    )

    expect(first.error).toBeInstanceOf(Error)
    expect(first.records).toEqual([])
    expect(first.checkpoints).toHaveLength(1)
    expect(first.checkpointMessages[0]).toMatchObject({ type: 'checkpoint', resumable: true })
    const savedMidPoll = first.checkpoints[0]!
    expect(savedMidPoll.partitions['{}']?.cursor).toBe('2026-01-02T00:00:00.000000Z')
    expect(savedMidPoll.partitions['{}']?.pendingJob).toMatchObject({
      id: 'job-99',
      createdAt: '2026-01-02T14:00:00.000Z',
      createResponse: { id: 'job-99', status: 'PENDING' },
      partition: {},
      window: { start: '2026-01-02T00:00:00.000Z', end: '2026-01-02T14:00:00.000Z' },
    })

    heard = []
    setSystemTime(new Date('2026-01-02T14:05:00Z'))
    const resumed = await readAll(connector, ctx(), savedMidPoll)
    expect(resumed.error).toBeUndefined()
    expect(resumed.records.map((r) => r.id)).toEqual([1, 2])
    expect(heard.map((h) => `${h.method} ${h.path}`)).toEqual(['GET /v1/exports/job-99', 'GET /job-99.jsonl'])
    expect(heard[0]?.headers.get('x-job-token')).toBe('tok-99')

    const finalState = resumed.checkpoints.at(-1)!
    expect('resumable' in resumed.checkpointMessages.at(-1)!).toBe(false)
    expect(finalState.partitions['{}']?.cursor).toBe('2026-01-02T12:00:00.000000Z')
    expect(finalState.partitions['{}']?.pendingJob).toBeUndefined()
  })

  test('works for non-incremental streams with jobId and clears pendingJob once read succeeds', async () => {
    let polls = 0
    serve = (url) => {
      if (url.pathname === '/v1/exports') return Response.json({ job: { key: 'snap-1' }, status: 'PENDING' })
      if (url.pathname === '/v1/exports/snap-1') {
        polls++
        if (polls === 1) return Response.json({ status: 'RUNNING' })
        return Response.json({ status: 'DONE', url: `${api}/snap-1.jsonl` })
      }
      return new Response(jsonLines([{ id: 7, name: 'Snapshot', updated_at: '2026-01-01T00:00:00Z' }]))
    }

    const connector = buildConnector({
      export: {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.job.key }}' },
        status: 'status',
        done: 'DONE',
        jobId: '{{ response.job.key }}',
        interval: 'PT0.005S',
      },
      file: { format: 'jsonl', url: '{{ export.url }}' },
    })

    const controller = new AbortController()
    const first = await readAll(
      connector,
      ctx({
        signal: controller.signal,
        waitingUntil: () => {
          if (polls >= 1) controller.abort(new Error('stopped'))
        },
      }),
    )
    expect(first.error).toBeInstanceOf(Error)
    expect(first.checkpointMessages.at(-1)).toMatchObject({ type: 'checkpoint', resumable: true })
    const saved = first.checkpoints.at(-1)!
    expect(saved.partitions['{}']?.pendingJob?.id).toBe('snap-1')

    heard = []
    const second = await readAll(connector, ctx(), saved)
    expect(second.error).toBeUndefined()
    expect(second.records.map((r) => r.id)).toEqual([7])
    expect(heard.map((h) => `${h.method} ${h.path}`)).toEqual(['GET /v1/exports/snap-1', 'GET /snap-1.jsonl'])
    expect(second.checkpoints.at(-1)).toEqual({ partitions: {} })
    expect('resumable' in second.checkpointMessages.at(-1)!).toBe(false)
  })

  test('does not checkpoint pendingJob when export.jobId is omitted', async () => {
    serve = () => Response.json({ id: 'no-checkpoint', status: 'PENDING' })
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
    const result = await readAll(
      connector,
      ctx({
        signal: controller.signal,
        waitingUntil: () => controller.abort(new Error('stopped')),
      }),
    )
    expect(result.error).toBeInstanceOf(Error)
    expect(result.checkpoints).toEqual([])
  })

  test('clears pendingJob when resumed job finishes empty or enters terminal failed state', async () => {
    let outcome: 'DONE_NO_DATA' | 'FAILED' = 'DONE_NO_DATA'
    let creates = 0
    serve = (url) => {
      if (url.pathname === '/v1/exports') {
        creates++
        return Response.json({ id: `job-${creates}`, status: 'PENDING' })
      }
      if (url.pathname === '/v1/exports/job-1') return Response.json({ status: outcome, reason: 'bad range' })
      if (url.pathname === '/v1/exports/job-2') {
        return Response.json({ status: 'DONE', url: `${api}/ok.jsonl` })
      }
      return new Response(jsonLines([{ id: 1, name: 'Recovered', updated_at: '2026-01-02T05:00:00Z' }]))
    }

    const connector = buildConnector({
      incremental: { cursorField: 'updated_at', start: '2026-01-01T00:00:00Z' },
      export: {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        empty: 'DONE_NO_DATA',
        failed: 'FAILED',
        error: 'reason',
        jobId: 'id',
        interval: 'PT0.005S',
      },
      file: { format: 'jsonl', url: '{{ export.url }}' },
    })

    const existingCursor = '2026-01-01T12:00:00.000000Z'
    const baseState: SavedCheckpointState = { partitions: { '{}': { cursor: existingCursor } } }
    const stop = new AbortController()
    const interrupted = await readAll(
      connector,
      ctx({ signal: stop.signal, waitingUntil: () => stop.abort(new Error('stop')) }),
      baseState,
    )
    const saved = interrupted.checkpoints[0]!
    expect(saved.partitions['{}']?.pendingJob?.id).toBe('job-1')
    expect(saved.partitions['{}']?.cursor).toBe(existingCursor)

    outcome = 'DONE_NO_DATA'
    heard = []
    const emptyRes = await readAll(connector, ctx(), saved)
    expect(emptyRes.error).toBeUndefined()
    expect(emptyRes.records).toEqual([])
    expect(heard.map((h) => `${h.method} ${h.path}`)).toEqual(['GET /v1/exports/job-1'])
    expect(emptyRes.checkpoints.at(-1)).toEqual({ partitions: { '{}': { cursor: existingCursor } } })
    expect('resumable' in emptyRes.checkpointMessages.at(-1)!).toBe(false)

    outcome = 'FAILED'
    heard = []
    const failedRes = await readAll(connector, ctx(), saved)
    expect(failedRes.error).toBeInstanceOf(Error)
    expect((failedRes.error as Error).message).toContain('bad range')
    expect(heard.map((h) => `${h.method} ${h.path}`)).toEqual(['GET /v1/exports/job-1'])
    const clearedAfterFail = failedRes.checkpoints.at(-1)!
    expect(clearedAfterFail).toEqual({ partitions: { '{}': { cursor: existingCursor } } })
    expect('resumable' in failedRes.checkpointMessages.at(-1)!).toBe(false)

    heard = []
    const freshAfterFail = await readAll(connector, ctx(), clearedAfterFail)
    expect(freshAfterFail.error).toBeUndefined()
    expect(freshAfterFail.records.map((r) => r.id)).toEqual([1])
    expect(heard[0]).toMatchObject({ method: 'POST', path: '/v1/exports' })
  })

  test('preserves pendingJob across mid-download ascending cursor checkpoints and resumes the existing job on retry', async () => {
    let creates = 0
    let failShard2 = true
    serve = (url) => {
      if (url.pathname === '/v1/exports') {
        creates++
        return Response.json({ id: `job-${creates}`, status: 'PENDING' })
      }
      if (url.pathname === '/v1/exports/job-1') {
        return Response.json({
          id: 'job-1',
          status: 'DONE',
          files: [`${api}/shard-1.jsonl`, `${api}/shard-2.jsonl`],
        })
      }
      if (url.pathname === '/shard-1.jsonl') {
        return new Response(
          jsonLines([
            { id: 1, name: 'S1A', updated_at: '2026-01-01T06:00:00Z' },
            { id: 2, name: 'S1B', updated_at: '2026-01-01T08:00:00Z' },
          ]),
        )
      }
      if (url.pathname === '/shard-2.jsonl') {
        if (failShard2) return new Response('gone', { status: 404 })
        return new Response(jsonLines([{ id: 3, name: 'S2A', updated_at: '2026-01-01T14:00:00Z' }]))
      }
      return new Response('not found', { status: 404 })
    }

    const connector = buildConnector({
      incremental: {
        cursorField: 'updated_at',
        order: 'asc',
        lookbackSeconds: 0,
        start: '2026-01-01T00:00:00Z',
        step: 'P1D',
      },
      export: {
        create: {
          path: '/v1/exports',
          body: { from: '{{ window.start }}', to: '{{ window.end }}' },
        },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        jobId: 'id',
        interval: 'PT0.005S',
      },
      file: { format: 'jsonl', urls: '{{ export.files }}' },
    })

    setSystemTime(new Date('2026-01-01T20:00:00Z'))
    const first = await readAll(connector)
    expect(first.error).toBeInstanceOf(Error)
    expect(first.records.map((r) => r.id)).toEqual([1, 2])
    const committed = first.checkpoints.at(-1)!
    expect(first.checkpointMessages.at(-1)).toMatchObject({ type: 'checkpoint', resumable: true })
    expect(committed.partitions['{}']?.cursor).toBe('2026-01-01T06:00:00.000000Z')
    expect(committed.partitions['{}']?.pendingJob?.id).toBe('job-1')

    heard = []
    failShard2 = false
    setSystemTime(new Date('2026-01-01T20:05:00Z'))
    const retry = await readAll(connector, ctx(), committed)
    expect(retry.error).toBeUndefined()
    expect(creates).toBe(1)
    expect(heard.some((h) => h.method === 'POST' && h.path === '/v1/exports')).toBe(false)
    expect(heard[0]).toMatchObject({ method: 'GET', path: '/v1/exports/job-1' })
    expect(retry.records.map((r) => r.id)).toEqual([1, 2, 3])
    const finalState = retry.checkpoints.at(-1)!
    expect('resumable' in retry.checkpointMessages.at(-1)!).toBe(false)
    expect(finalState.partitions['{}']?.cursor).toBe('2026-01-01T14:00:00.000000Z')
    expect(finalState.partitions['{}']?.pendingJob).toBeUndefined()
  })

  test('preserves pendingJob on takesBack checkpoints during ascending export download', async () => {
    let creates = 0
    let failShard3 = true
    serve = (url) => {
      if (url.pathname === '/v1/exports') {
        creates++
        return Response.json({ id: `job-${creates}`, status: 'PENDING' })
      }
      if (url.pathname === '/v1/exports/job-1') {
        return Response.json({
          id: 'job-1',
          status: 'DONE',
          files: [`${api}/s1.jsonl`, `${api}/s2.jsonl`, `${api}/s3.jsonl`],
        })
      }
      if (url.pathname === '/s1.jsonl') {
        return new Response(
          jsonLines([
            { id: 1, name: 'A', updated_at: '2026-01-01T06:00:00Z' },
            { id: 2, name: 'B', updated_at: '2026-01-01T10:00:00Z' },
          ]),
        )
      }
      if (url.pathname === '/s2.jsonl') {
        return new Response(jsonLines([{ id: 3, name: 'OutOfOrder', updated_at: '2026-01-01T05:00:00Z' }]))
      }
      if (url.pathname === '/s3.jsonl') {
        if (failShard3) return new Response('gone', { status: 404 })
        return new Response(jsonLines([{ id: 4, name: 'C', updated_at: '2026-01-01T12:00:00Z' }]))
      }
      return new Response('not found', { status: 404 })
    }

    const connector = buildConnector({
      incremental: { cursorField: 'updated_at', order: 'asc', lookbackSeconds: 0 },
      export: {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        jobId: 'id',
        interval: 'PT0.005S',
      },
      file: { format: 'jsonl', urls: '{{ export.files }}' },
    })

    setSystemTime(new Date('2026-01-02T00:00:00Z'))
    const first = await readAll(connector)
    expect(first.error).toBeInstanceOf(Error)
    const takesBack = first.messages.find((m) => m.type === 'checkpoint' && 'takesBack' in m && m.takesBack)
    expect(takesBack).toMatchObject({ type: 'checkpoint', takesBack: true, resumable: true })
    const committed = first.checkpoints.at(-1)!
    expect(committed.partitions['{}']?.pendingJob?.id).toBe('job-1')

    heard = []
    failShard3 = false
    setSystemTime(new Date('2026-01-02T00:05:00Z'))
    const retry = await readAll(connector, ctx(), committed)
    expect(retry.error).toBeUndefined()
    expect(creates).toBe(1)
    expect(heard[0]).toMatchObject({ method: 'GET', path: '/v1/exports/job-1' })
    expect(retry.checkpoints.at(-1)?.partitions['{}']?.cursor).toBe('2026-01-01T12:00:00.000000Z')
    expect(retry.checkpoints.at(-1)?.partitions['{}']?.pendingJob).toBeUndefined()
    expect('resumable' in retry.checkpointMessages.at(-1)!).toBe(false)
    expect('takesBack' in retry.checkpointMessages.at(-1)!).toBe(false)
  })
})
