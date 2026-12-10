import { simulateReadableStream } from 'ai'
import { onCleanup } from '../testing/harness.ts'

export function localServer(fetch: (request: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch })
  onCleanup(() => server.stop(true))
  return server
}

export function localTcpServer(reply = 'ok') {
  const heard: string[] = []
  const server = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      data: (socket, data) => {
        heard.push(data.toString())
        socket.write(reply)
      },
    },
  })
  onCleanup(() => server.stop(true))
  return { port: server.port, heard }
}

export function keyApi(valid: string) {
  const hits: string[] = []
  const server = localServer((request) => {
    const url = new URL(request.url)
    hits.push(url.search)
    const key = url.searchParams.get('api_key')
    if (key !== valid) return new Response(`invalid api_key ${key}`, { status: 401 })
    return Response.json([{ id: 1 }, { id: 2 }])
  })
  const spec = (hosts = ['127.0.0.1']) => ({
    id: 'keyed',
    name: 'Keyed',
    hosts,
    baseUrl: `http://127.0.0.1:${server.port}`,
    config: [{ key: 'key', label: 'API key', type: 'secret', required: true }],
    auth: { type: 'query', name: 'api_key', value: '{{ secrets.key }}' },
    streams: [
      {
        name: 'items',
        path: '/items',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
    ],
  })
  return { server, hits, spec }
}

export function apiLinkingToKeyedPath(keyedPage: (request: Request) => Response | Promise<Response>) {
  const server = localServer((request) => {
    if (new URL(request.url).pathname !== '/items') return keyedPage(request)
    return Response.json({ items: [{ id: 0 }], next: `/items/${request.headers.get('x-key')}` })
  })
  const spec = (id: string, more: Record<string, unknown> = {}) => ({
    id,
    name: id,
    hosts: ['127.0.0.1'],
    baseUrl: `http://127.0.0.1:${server.port}`,
    config: [{ key: 'key', label: 'API key', type: 'secret', required: true }],
    auth: { type: 'header', name: 'X-Key', value: '{{ secrets.key }}' },
    streams: [
      {
        name: 'items',
        path: '/items',
        records: 'items',
        pagination: { type: 'next_url', path: 'next' },
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
    ],
    ...more,
  })
  return { server, spec }
}

export function step(part: { tool: string; input: unknown } | { text: string }) {
  const chunks =
    'tool' in part
      ? [
          {
            type: 'tool-call' as const,
            toolCallId: crypto.randomUUID(),
            toolName: part.tool,
            input: JSON.stringify(part.input),
          },
        ]
      : [
          { type: 'text-start' as const, id: 't' },
          { type: 'text-delta' as const, id: 't', delta: part.text },
          { type: 'text-end' as const, id: 't' },
        ]
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 1, text: 1, reasoning: undefined },
  }
  const finishReason = {
    unified: 'tool' in part ? ('tool-calls' as const) : ('stop' as const),
    raw: undefined,
  }
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'stream-start' as const, warnings: [] },
        ...chunks,
        { type: 'finish' as const, finishReason, usage },
      ],
    }),
  }
}
