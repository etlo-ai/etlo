import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { normalizeHost } from '@etlo/connector-sdk'
import { isPrivateAddress } from '@etlo/connector-sdk/network'
import { cleanup, onCleanup } from '../testing/harness.ts'
import { guardedFetch } from './guarded-fetch.ts'

let api: ReturnType<typeof Bun.serve>
beforeAll(() => {
  api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => Response.redirect('https://example.com/elsewhere', 302),
  })
})
afterAll(() => api.stop(true))
afterEach(cleanup)

test('connectors can only reach their declared hosts, redirects included', async () => {
  const local = { allowPrivateNetwork: true, networkAccess: 'public' as const }
  const hosts = [{ host: '127.0.0.1', kind: 'fixed' as const }]
  const fetch = guardedFetch({ id: 'helpdesk', hosts }, local)
  await expect(fetch('https://example.com/steal')).rejects.toThrow(
    "tried to reach example.com, which isn't in its hosts (127.0.0.1)",
  )
  await expect(fetch(`http://127.0.0.1:${api.port}/redirect`)).rejects.toThrow('tried to reach example.com')
  const offline = guardedFetch({ id: 'csv', hosts: [] }, local)
  await expect(offline('https://example.com')).rejects.toThrow('(none)')
})

interface Sent {
  url: string
  host: string | null
  serverName: string | undefined
}

async function sentBy(fetch: typeof globalThis.fetch, url: string) {
  const realFetch = globalThis.fetch
  const sent: Sent[] = []
  globalThis.fetch = (async (input: string | URL, init: BunFetchRequestInit = {}) => {
    sent.push({
      url: String(input),
      host: new Headers(init.headers).get('host'),
      serverName: init.tls?.serverName,
    })
    return new Response('ok')
  }) as typeof fetch
  await fetch(url).finally(() => (globalThis.fetch = realFetch))
  return sent
}

test("a connector's request goes to the address its host was checked by, so the name can't rebind in between", async () => {
  const hosts = [{ host: 'dns.google', kind: 'fixed' as const }]
  const fetch = guardedFetch({ id: 'dns', hosts }, { allowPrivateNetwork: false, networkAccess: 'public' })
  const [request, ...more] = await sentBy(fetch, 'https://dns.google/resolve?name=x')
  expect(more).toEqual([])
  const address = normalizeHost(new URL(request!.url).hostname)
  expect(isPrivateAddress(address), address).toBe(false)
  expect(request).toMatchObject({ host: 'dns.google', serverName: 'dns.google' })
})

test('a host typed into the settings, on an engine that lets it be private, is fetched by its name with no address check', async () => {
  const hosts = [{ host: 'printer.local', kind: 'typed' as const }]
  const fetch = guardedFetch(
    { id: 'printer', hosts },
    { allowPrivateNetwork: false, networkAccess: 'private' },
  )
  expect(await sentBy(fetch, 'http://printer.local/status')).toEqual([
    { url: 'http://printer.local/status', host: null, serverName: undefined },
  ])
})

interface Heard {
  method: string
  path: string
  headers: Record<string, string>
  body: string
}

function echoApi(redirects: Record<string, number> = {}) {
  const heard: Heard[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request: Request) {
      const url = new URL(request.url)
      const { host: _, connection: __, 'user-agent': ___, ...headers } = Object.fromEntries(request.headers)
      heard.push({ method: request.method, path: url.pathname, headers, body: await request.text() })
      const status = redirects[url.pathname]
      if (status !== undefined) return Response.redirect(new URL('/landed', url).href, status)
      return new Response('ok')
    },
  })
  onCleanup(() => server.stop(true))
  return { heard, url: (path: string) => `http://127.0.0.1:${server.port}${path}` }
}

const localApi = () =>
  guardedFetch(
    { id: 'api', hosts: [{ host: '127.0.0.1', kind: 'fixed' }] },
    { allowPrivateNetwork: true, networkAccess: 'public' },
  )

test("a connector's fetch of a Request sends its method, headers and body", async () => {
  const api = echoApi()
  const request = new Request(api.url('/items'), {
    method: 'POST',
    headers: { 'x-api-key': 'key-1', 'content-type': 'application/json' },
    body: '{"page":1}',
  })

  expect(await (await localApi()(request)).text()).toBe('ok')

  expect(api.heard).toMatchObject([
    {
      method: 'POST',
      path: '/items',
      headers: { 'x-api-key': 'key-1', 'content-type': 'application/json' },
      body: '{"page":1}',
    },
  ])
})

const stillSending = (url: string) =>
  new Request(url, { method: 'POST', body: new ReadableStream({ start() {} }) })

test("a Request whose body is still being sent is refused for its host, and stops with the sync, without waiting for the body's end", async () => {
  await expect(localApi()(stillSending('https://example.com/steal'))).rejects.toThrow(
    "tried to reach example.com, which isn't in its hosts (127.0.0.1)",
  )

  const api = echoApi()
  const sync = new AbortController()
  const fetch = guardedFetch(
    { id: 'api', hosts: [{ host: '127.0.0.1', kind: 'fixed' }] },
    { allowPrivateNetwork: true, networkAccess: 'public' },
    sync.signal,
  )
  const sent = fetch(stillSending(api.url('/items')))
  sync.abort(new Error('The sync was stopped'))
  await expect(sent).rejects.toThrow('The sync was stopped')
  expect(api.heard).toEqual([])
})

test('a Request whose body was read already, sent after the sync stopped, fails as stopped and leaves nothing unhandled', async () => {
  const api = echoApi()
  const sync = new AbortController()
  const fetch = guardedFetch(
    { id: 'api', hosts: [{ host: '127.0.0.1', kind: 'fixed' }] },
    { allowPrivateNetwork: true, networkAccess: 'public' },
    sync.signal,
  )
  const request = new Request(api.url('/items'), { method: 'POST', body: 'payload' })
  await request.text()
  sync.abort(new Error('The sync was stopped'))

  await expect(fetch(request)).rejects.toThrow('The sync was stopped')
  expect(api.heard).toEqual([])
})

test('an init given beside a Request overrides its method, headers and body, as fetch does', async () => {
  const api = echoApi()
  const request = new Request(api.url('/items'), {
    method: 'POST',
    headers: { 'x-from': 'request' },
    body: 'from the request',
  })

  await localApi()(request, { method: 'PUT', headers: { 'x-from': 'init' }, body: 'from the init' })
  await localApi()(request, { method: 'GET', body: null })

  expect(api.heard).toMatchObject([
    { method: 'PUT', headers: { 'x-from': 'init' }, body: 'from the init' },
    { method: 'GET', headers: { 'x-from': 'request' }, body: '' },
  ])
})

test('a Request redirected follows the same rules as an init: a POST answered 302 or 303 becomes a GET, a 307 keeps its body', async () => {
  const api = echoApi({ '/found': 302, '/see-other': 303, '/temporary': 307 })
  const post = (path: string) =>
    new Request(api.url(path), { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'payload' })

  for (const path of ['/found', '/see-other', '/temporary']) await localApi()(post(path))

  expect(
    api.heard.filter((heard) => heard.path === '/landed').map(({ method, body }) => [method, body]),
  ).toEqual([
    ['GET', ''],
    ['GET', ''],
    ['POST', 'payload'],
  ])
})
