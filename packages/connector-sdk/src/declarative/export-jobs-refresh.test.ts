import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { noDial, type Connector, type ConnectorContext, type ReadMessage } from '../connector.ts'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'

type StreamInput = ConnectorSpecInput['streams'][number]

interface Heard {
  method: string
  host: string
  path: string
  headers: Headers
}

let servers: ReturnType<typeof Bun.serve>[] = []
let api: string
let elsewhere: string
let heard: Heard[] = []
let serve: (url: URL, request: Request) => Response | Promise<Response>

beforeAll(() => {
  const fetch = async (request: Request) => {
    const url = new URL(request.url)
    heard.push({
      method: request.method,
      host: url.hostname,
      path: `${url.pathname}${url.search}`,
      headers: request.headers,
    })
    return serve(url, request)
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

function ctx(logs: string[] = []): ConnectorContext {
  return {
    config: {},
    secrets: { token: 'secret-tok-123' },
    fetch: globalThis.fetch,
    dial: noDial,
    log: (message) => logs.push(message),
    debug: () => {},
    signal: new AbortController().signal,
  }
}

function buildConnector(streamOverrides: Record<string, unknown>): Connector {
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
  } as ConnectorSpecInput)
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

async function readAll(connector: Connector, context: ConnectorContext = ctx()) {
  const [stream] = await connector.discover(context, { landed: [] })
  const messages: ReadMessage[] = []
  let error: unknown
  try {
    for await (const message of connector.read(context, { stream: stream!, state: undefined })) {
      messages.push(message)
    }
  } catch (caught) {
    error = caught
  }
  const records = messages.flatMap((m) => (m.type === 'records' ? m.records : []))
  return { records, messages, error }
}

const jsonLines = (rows: unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join('')

describe('expired download URL refresh on pre-first-byte 401/403', () => {
  test('two-step export re-runs poll once on pre-first-byte 403 and retries the download with the fresh URL', async () => {
    let polls = 0
    serve = (url) => {
      if (url.pathname === '/v1/exports') {
        return Response.json({ id: 'j1', status: 'PENDING' }, { headers: { 'x-job-token': 'jt-1' } })
      }
      if (url.pathname === '/v1/exports/j1') {
        polls++
        const version = polls === 1 ? 'expired' : 'fresh'
        return Response.json({
          id: 'j1',
          status: 'DONE',
          downloadUrl: `${elsewhere}/files/j1.jsonl?sig=${version}`,
        })
      }
      if (url.pathname === '/files/j1.jsonl') {
        if (url.searchParams.get('sig') === 'expired') {
          return new Response('Signature expired', { status: 403 })
        }
        return new Response(jsonLines([{ id: 1, name: 'Refreshed' }]))
      }
      return new Response('not found', { status: 404 })
    }

    const connector = buildConnector({
      export: {
        create: { path: '/v1/exports' },
        poll: {
          path: '/v1/exports/{{ job.id }}',
          headers: { 'X-Job-Token': '{{ $lookup(jobHeaders, "x-job-token") }}' },
        },
        status: 'status',
        done: 'DONE',
        interval: 'PT0.005S',
      },
      file: { format: 'jsonl', url: '{{ export.downloadUrl }}' },
    })

    const logs: string[] = []
    const result = await readAll(connector, ctx(logs))
    expect(result.error).toBeUndefined()
    expect(result.records).toEqual([{ id: 1, name: 'Refreshed' }])
    expect(heard.map((h) => `${h.method} ${h.host} ${h.path}`)).toEqual([
      'POST 127.0.0.1 /v1/exports',
      'GET 127.0.0.1 /v1/exports/j1',
      'GET localhost /files/j1.jsonl?sig=expired',
      'GET 127.0.0.1 /v1/exports/j1',
      'GET localhost /files/j1.jsonl?sig=fresh',
    ])
    expect(heard[3]?.headers.get('x-job-token')).toBe('jt-1')
    expect(heard[4]?.headers.get('authorization')).toBeNull()
    expect(logs.join('\n')).not.toContain('sig=')
  })

  test('three-step export re-runs the path resolution request once on pre-first-byte 401 without re-polling', async () => {
    let docCalls = 0
    serve = (url) => {
      if (url.pathname === '/v1/exports') return Response.json({ id: 'j3', status: 'PENDING' })
      if (url.pathname === '/v1/exports/j3') return Response.json({ status: 'DONE', documentId: 'doc-7' })
      if (url.pathname === '/v1/documents/doc-7') {
        docCalls++
        const token = docCalls === 1 ? 'stale' : 'fresh'
        return Response.json({ url: `${elsewhere}/files/doc-7.csv?token=${token}` })
      }
      if (url.pathname === '/files/doc-7.csv') {
        if (url.searchParams.get('token') === 'stale') {
          return new Response('Token expired', { status: 401 })
        }
        return new Response('id,name\n10,ThreeStep\n')
      }
      return new Response('not found', { status: 404 })
    }

    const connector = buildConnector({
      export: {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        interval: 'PT0.005S',
      },
      path: '/v1/documents/{{ export.documentId }}',
      file: { format: 'csv', url: '{{ response.url }}' },
    })

    const result = await readAll(connector)
    expect(result.error).toBeUndefined()
    expect(result.records).toEqual([{ id: 10, name: 'ThreeStep' }])
    expect(heard.map((h) => `${h.method} ${h.path}`)).toEqual([
      'POST /v1/exports',
      'GET /v1/exports/j3',
      'GET /v1/documents/doc-7',
      'GET /files/doc-7.csv?token=stale',
      'GET /v1/documents/doc-7',
      'GET /files/doc-7.csv?token=fresh',
    ])
  })

  test('fails normally on a second 401/403 after refresh and never loops', async () => {
    serve = (url) => {
      if (url.pathname === '/v1/exports') {
        return Response.json({ id: 'j-fail', status: 'DONE', url: `${elsewhere}/bad.jsonl?sig=1` })
      }
      if (url.pathname === '/v1/exports/j-fail') {
        return Response.json({ id: 'j-fail', status: 'DONE', url: `${elsewhere}/bad.jsonl?sig=2` })
      }
      if (url.pathname === '/bad.jsonl') return new Response('Access denied', { status: 403 })
      return new Response('not found', { status: 404 })
    }

    const connector = buildConnector({
      export: {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
      },
      file: { format: 'jsonl', url: '{{ export.url }}' },
    })

    const result = await readAll(connector)
    expect(result.error).toBeInstanceOf(Error)
    expect((result.error as Error).message).toContain('HTTP 403')
    expect((result.error as Error).message).not.toContain('sig=')
    expect(heard.map((h) => `${h.method} ${h.path}`)).toEqual([
      'POST /v1/exports',
      'GET /bad.jsonl?sig=1',
      'GET /v1/exports/j-fail',
      'GET /bad.jsonl?sig=2',
    ])
  })

  test('never refreshes after bytes have started streaming', async () => {
    const gzipped = Bun.gzipSync(
      jsonLines(Array.from({ length: 200 }, (_, i) => ({ id: i + 1, name: `Row ${i}` }))),
    )
    serve = (url) => {
      if (url.pathname === '/v1/exports') {
        return Response.json({ id: 'j-mid', status: 'DONE', url: `${elsewhere}/stream.jsonl?sig=1` })
      }
      if (url.pathname === '/v1/exports/j-mid') {
        return Response.json({ id: 'j-mid', status: 'DONE', url: `${elsewhere}/stream.jsonl?sig=2` })
      }
      if (url.pathname === '/stream.jsonl') {
        return new Response(gzipped.slice(0, Math.floor(gzipped.length / 2)), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }

    const connector = buildConnector({
      export: {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
      },
      file: { format: 'jsonl', url: '{{ export.url }}' },
    })

    const result = await readAll(connector)
    expect(result.error).toBeInstanceOf(Error)
    expect((result.error as Error).message).toContain('the file broke off after')
    expect(heard.map((h) => `${h.method} ${h.path}`)).toEqual(['POST /v1/exports', 'GET /stream.jsonl?sig=1'])
  })

  test('refreshes multi-file file.urls on a later shard 403 without re-downloading earlier shards', async () => {
    let polls = 0
    serve = (url) => {
      if (url.pathname === '/v1/exports') return Response.json({ id: 'j-multi', status: 'PENDING' })
      if (url.pathname === '/v1/exports/j-multi') {
        polls++
        const sig = polls === 1 ? 'v1' : 'v2'
        return Response.json({
          status: 'DONE',
          files: [`${elsewhere}/part1.jsonl?sig=${sig}`, `${elsewhere}/part2.jsonl?sig=${sig}`],
        })
      }
      if (url.pathname === '/part1.jsonl') return new Response(jsonLines([{ id: 1, name: 'Part1' }]))
      if (url.pathname === '/part2.jsonl') {
        if (url.searchParams.get('sig') === 'v1') return new Response('Expired', { status: 403 })
        return new Response(jsonLines([{ id: 2, name: 'Part2' }]))
      }
      return new Response('not found', { status: 404 })
    }

    const connector = buildConnector({
      export: {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        interval: 'PT0.005S',
      },
      file: { format: 'jsonl', urls: '{{ export.files }}' },
    })

    const result = await readAll(connector)
    expect(result.error).toBeUndefined()
    expect(result.records).toEqual([
      { id: 1, name: 'Part1' },
      { id: 2, name: 'Part2' },
    ])
    expect(heard.map((h) => `${h.method} ${h.path}`)).toEqual([
      'POST /v1/exports',
      'GET /v1/exports/j-multi',
      'GET /part1.jsonl?sig=v1',
      'GET /part2.jsonl?sig=v1',
      'GET /v1/exports/j-multi',
      'GET /part2.jsonl?sig=v2',
    ])
  })

  test('three-step export fails normally on a second 401/403 after re-running path once', async () => {
    serve = (url) => {
      if (url.pathname === '/v1/exports') {
        return Response.json({ id: 'j3b', status: 'DONE', documentId: 'd9' })
      }
      if (url.pathname === '/v1/documents/d9') return Response.json({ url: `${elsewhere}/files/d9.csv?s=x` })
      if (url.pathname === '/files/d9.csv') return new Response('Forbidden', { status: 403 })
      return new Response('not found', { status: 404 })
    }

    const connector = buildConnector({
      export: {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
      },
      path: '/v1/documents/{{ export.documentId }}',
      file: { format: 'csv', url: '{{ response.url }}' },
    })

    const result = await readAll(connector)
    expect(result.error).toBeInstanceOf(Error)
    expect((result.error as Error).message).toContain('HTTP 403')
    expect(heard.map((h) => `${h.method} ${h.path}`)).toEqual([
      'POST /v1/exports',
      'GET /v1/documents/d9',
      'GET /files/d9.csv?s=x',
      'GET /v1/documents/d9',
      'GET /files/d9.csv?s=x',
    ])
  })
})
