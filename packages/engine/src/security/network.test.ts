import { afterEach, describe, expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeHost, type DialHost } from '@etlo/connector-sdk'
import { isPrivateAddress } from '@etlo/connector-sdk/network'
import { guardedDial } from '../connector-side/guarded-dial.ts'
import { guardedFetch } from '../connector-side/guarded-fetch.ts'
import { assertPublicHost, publicFetch } from '../shared/net.ts'
import { readUrl } from '../agent/read-url.ts'
import { allConnectors } from '../testing/connectors.ts'
import {
  cleanup,
  duckdbOf,
  metaOf,
  openTestEngine,
  owner,
  recordingLogger,
  saveSourceSecrets,
  onCleanup,
  serveTestEngine,
  workspaceOf,
} from '../testing/harness.ts'
import { localServer, localTcpServer } from './fixtures.ts'

afterEach(cleanup)

describe('public hosts only', () => {
  test('private, loopback, CGNAT, link-local, unspecified and mapped addresses', () => {
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '192.168.1.1',
      '100.64.0.1',
      '169.254.169.254',
      '0.0.0.0',
      '::',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:10.0.0.1',
      '64:ff9b::7f00:1',
      'fd00::1',
      'fe80::1',
      'not-an-ip',
    ]) {
      expect(isPrivateAddress(address)).toBe(true)
    }
    for (const address of ['93.184.215.14', '1.1.1.1', '2606:4700:4700::1111', '::ffff:1.1.1.1']) {
      expect(isPrivateAddress(address)).toBe(false)
    }
  })

  test('IPv6 forms embedding a private IPv4 address, and IPv6 ranges that are never public', () => {
    for (const address of [
      '2002:7f00:1::',
      '2002:a9fe:a9fe::1',
      '2001:0:4136:e378:8000:63bf:80ff:fffe',
      '2001:0:4136:e378:8000:63bf:5601:5601',
      '2001:0:a9fe:a9fe:8000:63bf:fefe:fefe',
      '64:ff9b:1::7f00:1',
      '64:ff9b:1::a9fe:a9fe',
      'fec0::7f00:1',
      'fec0::a9fe:a9fe',
      '100::7f00:1',
      '100::a9fe:a9fe',
      '::ffff:0:7f00:1',
    ]) {
      expect(isPrivateAddress(address), address).toBe(true)
    }
    for (const address of ['2002:101:101::', '2001:0:4136:e378:8000:63bf:fefe:fefe']) {
      expect(isPrivateAddress(address), address).toBe(false)
    }
  })

  test('read_url refuses an IPv6 literal embedding a private IPv4 address', async () => {
    for (const url of [
      'http://[2002:a9fe:a9fe::]/latest/meta-data/',
      'http://[2001:0:4136:e378:8000:63bf:5601:5601]/latest/meta-data/',
      'http://[64:ff9b:1::a9fe:a9fe]/latest/meta-data/',
      'http://[fec0::a9fe:a9fe]/latest/meta-data/',
      'http://[100::a9fe:a9fe]/latest/meta-data/',
    ]) {
      await expect(readUrl(url)).rejects.toThrow('local or private address')
    }
  })

  test('read_url refuses trailing dots, bracketed and mapped IPv6, and local names', async () => {
    const server = localServer(() => new Response('secret'))
    const port = server.port
    for (const url of [
      `http://localhost.:${port}/`,
      `http://[::ffff:127.0.0.1]:${port}/`,
      `http://[::ffff:7f00:1]:${port}/`,
      `http://127.1:${port}/`,
      `http://0x7f000001:${port}/`,
      `http://[::]:${port}/`,
      'http://169.254.169.254/latest/meta-data/',
      'http://100.64.0.1/',
      'http://metadata.google.internal/',
      'http://printer.local/',
    ]) {
      await expect(readUrl(url)).rejects.toThrow('local or private address')
    }
    await expect(assertPublicHost('localtest.me')).rejects.toThrow()
  })

  test('a redirect to a local address is refused', async () => {
    const server = localServer(() => new Response('secret'))
    const realFetch = globalThis.fetch
    const requested: string[] = []
    globalThis.fetch = (async (input: string | URL) => {
      requested.push(String(input))
      return new Response(null, { status: 302, headers: { location: `http://localhost.:${server.port}/` } })
    }) as typeof fetch
    try {
      await expect(readUrl('http://93.184.215.14/docs')).rejects.toThrow('local or private address')
      await expect(publicFetch('http://93.184.215.14/docs')).rejects.toThrow('local or private address')
    } finally {
      globalThis.fetch = realFetch
    }
    expect(requested).toEqual(['http://93.184.215.14/docs', 'http://93.184.215.14/docs'])
  })

  test('a redirect to another origin carries only the headers that say what is accepted and what the body is', async () => {
    const heard: Record<string, string>[] = []
    const fetch = (request: Request) => {
      const url = new URL(request.url)
      const { host: _, connection: __, ...headers } = Object.fromEntries(request.headers)
      heard.push({ at: `${url.hostname}${url.pathname}`, ...headers })
      if (url.pathname === '/start') return Response.redirect(`http://127.0.0.1:${api.port}/same`, 302)
      if (url.pathname === '/same') return Response.redirect(`http://localhost:${api.port}/other`, 302)
      return new Response('ok')
    }
    const api = localServer(fetch)
    const other = Bun.serve({ hostname: '::1', port: api.port, fetch })
    onCleanup(() => other.stop(true))
    const sent = {
      authorization: 'Bearer tok',
      'x-api-key': 'key-1',
      cookie: 'session=1',
      accept: 'application/json',
      'accept-encoding': 'gzip',
      'accept-language': 'en',
      'content-type': 'application/json',
      'user-agent': 'etlo',
    }

    await publicFetch(`http://127.0.0.1:${api.port}/start`, { headers: sent }, { allowPrivateNetwork: true })

    const { authorization: _, 'x-api-key': __, cookie: ___, ...described } = sent
    expect(heard).toEqual([
      { at: '127.0.0.1/start', ...sent },
      { at: '127.0.0.1/same', ...sent },
      { at: 'localhost/other', ...described },
    ])
  })

  const BODY_KEEPING_REDIRECTS = [
    ...[307, 308].map((status) => ({ method: 'POST', status })),
    ...['PUT', 'PATCH', 'DELETE'].flatMap((method) =>
      [301, 302, 307, 308].map((status) => ({ method, status })),
    ),
  ]
  for (const { method, status } of BODY_KEEPING_REDIRECTS) {
    test(`a ${method} with a body answered ${status} to another origin is refused, naming both hosts, and the body goes nowhere else`, async () => {
      const heard: string[] = []
      const other = localServer(async (request) => {
        heard.push(`${request.method} ${request.url} ${await request.text()}`)
        return new Response('ok')
      })
      const api = localServer(async (request) => {
        heard.push(`${request.method} ${request.url} ${await request.text()}`)
        return Response.redirect(`http://127.0.0.1:${other.port}/collect`, status)
      })
      const body = '{"client_secret":"s3cret-body-value"}'
      const headers = { authorization: 'Bearer s3cret-header-value', 'content-type': 'application/json' }

      const fetched = publicFetch(
        `http://127.0.0.1:${api.port}/token`,
        { method, headers, body },
        { allowPrivateNetwork: true },
      )

      const error = await fetched.then(
        () => null,
        (thrown: unknown) => thrown,
      )
      expect(error).toBeInstanceOf(Error)
      const { message } = error as Error
      expect(message).toContain(
        `A ${status} redirect from http://127.0.0.1:${api.port} to http://127.0.0.1:${other.port} was refused`,
      )
      expect(message).not.toContain('s3cret')
      expect(heard).toEqual([`${method} http://127.0.0.1:${api.port}/token ${body}`])
    })
  }

  test('a request without a body answered 307 to another origin is followed', async () => {
    const other = localServer(() => new Response('moved'))
    const api = localServer(() => Response.redirect(`http://127.0.0.1:${other.port}/items`, 307))

    const { response, url } = await publicFetch(
      `http://127.0.0.1:${api.port}/items`,
      {},
      { allowPrivateNetwork: true },
    )

    expect(await response.text()).toBe('moved')
    expect(url.port).toBe(String(other.port))
  })

  test('a name is fetched at the address it was checked by, so it can rebind to nowhere in between', async () => {
    const realFetch = globalThis.fetch
    const sent: { url: string; host: string | null; serverName: string | undefined }[] = []
    globalThis.fetch = (async (input: string | URL, init: BunFetchRequestInit = {}) => {
      const host = new Headers(init.headers).get('host')
      sent.push({ url: String(input), host, serverName: init.tls?.serverName })
      return new Response('ok')
    }) as typeof fetch
    const href = 'https://dns.google:8443/resolve?name=x'
    const fetched = await publicFetch(href).finally(() => (globalThis.fetch = realFetch))
    const [request] = sent
    expect(request).toBeDefined()
    const target = new URL(request!.url)
    const address = normalizeHost(target.hostname)
    expect(isPrivateAddress(address), address).toBe(false)
    expect(target.pathname).toBe('/resolve')
    expect(request).toMatchObject({ host: 'dns.google:8443', serverName: 'dns.google' })
    expect(fetched.url.href).toBe(href)
    expect(fetched.response.url).toBe(href)
  })

  test('an address that refuses the connection passes the request to the next one checked; a reset does not', async () => {
    const realFetch = globalThis.fetch
    const tried: string[] = []
    const failing = (code: string) =>
      (async (input: string | URL) => {
        tried.push(new URL(String(input)).hostname)
        if (tried.length > 1) return new Response('ok')
        throw Object.assign(new TypeError(code), { code })
      }) as typeof fetch
    globalThis.fetch = failing('ECONNREFUSED')
    const fetched = await publicFetch('https://dns.google/').finally(() => (globalThis.fetch = realFetch))
    expect(await fetched.response.text()).toBe('ok')
    expect(tried).toHaveLength(2)
    expect(tried[0]).not.toBe(tried[1])

    tried.length = 0
    globalThis.fetch = failing('ECONNRESET')
    const reset = publicFetch('https://dns.google/').finally(() => (globalThis.fetch = realFetch))
    await expect(reset).rejects.toThrow('ECONNRESET')
    expect(tried).toHaveLength(1)

    tried.length = 0
    globalThis.fetch = failing('ECONNREFUSED')
    const body = new ReadableStream({ pull: (controller) => controller.close() })
    const streamed = publicFetch('https://dns.google/', { method: 'POST', body }).finally(
      () => (globalThis.fetch = realFetch),
    )
    await expect(streamed).rejects.toThrow('ECONNREFUSED')
    expect(tried).toHaveLength(1)

    tried.length = 0
    globalThis.fetch = failing('ECONNREFUSED')
    const form = new URLSearchParams({ a: '1' })
    await publicFetch('https://dns.google/', { method: 'POST', body: form }).finally(
      () => (globalThis.fetch = realFetch),
    )
    expect(tried).toHaveLength(2)
  })

  test("Bun's unix, proxy and tls options are refused: they connect where the address check never looked", async () => {
    const hits: string[] = []
    const proxy = localServer((request) => {
      hits.push(`proxy ${request.url}`)
      return new Response('proxied')
    })
    const socketPath = join(tmpdir(), `etlo-probe-${crypto.randomUUID()}.sock`)
    const socket = Bun.serve({
      unix: socketPath,
      fetch: (request) => {
        hits.push(`unix ${request.url}`)
        return new Response('socket')
      },
    })
    onCleanup(() => socket.stop(true))
    const url = 'http://93.184.215.14/'
    await expect(publicFetch(url, { unix: socketPath } as RequestInit)).rejects.toThrow('unix')
    await expect(
      publicFetch(url, { proxy: `http://127.0.0.1:${proxy.port}` } as RequestInit),
    ).rejects.toThrow('proxy')
    expect(hits).toEqual([])

    const realFetch = globalThis.fetch
    const sent: unknown[] = []
    globalThis.fetch = (async (_input: string | URL, init: BunFetchRequestInit = {}) => {
      sent.push(init.tls)
      return new Response('ok')
    }) as typeof fetch
    const insecure = { tls: { rejectUnauthorized: false } } as RequestInit
    await expect(
      publicFetch('https://dns.google/', insecure).finally(() => (globalThis.fetch = realFetch)),
    ).rejects.toThrow('tls')
    expect(sent).toEqual([])
  })

  test('read_url stops reading at about 1 MB', async () => {
    const server = localServer(
      () => new Response('x'.repeat(3_000_000), { headers: { 'content-type': 'text/plain' } }),
    )
    const page = await readUrl(`http://127.0.0.1:${server.port}/`, undefined, { allowPrivateNetwork: true })
    expect(page).toMatchObject({ truncated: true })
    expect(page.text.length).toBe(40_000)
  })

  test("a connector can't reach the engine's own port", async () => {
    const engine = await openTestEngine({ blank: true })
    const server = serveTestEngine(engine, 'probe')
    const saved = await engine.saveConnector(owner, {
      id: 'loopback',
      name: 'Loopback',
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${server.port}`,
      config: [{ key: 'token', label: 'Token', type: 'secret' }],
      auth: { type: 'query', name: 'token', value: '{{ secrets.token }}' },
      streams: [
        {
          name: 'history',
          path: '/api/history',
          primaryKey: [],
          schema: { type: 'object', properties: { id: { type: 'string' } } },
        },
      ],
    })
    expect(saved.result.saved).toBe(true)
    await engine.saveConnectorTestSettings(owner, 'loopback', { secrets: { token: 'probe' } })
    const outcome = await engine.testConnector(owner, 'loopback')
    const result = outcome.status === 'tested' ? outcome.result : null
    expect(result!.streams[0]!.error).toContain('127.0.0.1 is a local or private address')
    expect(result!.streams[0]!.sample).toEqual([])
  })
})

describe("a connector's fetch in its own process", () => {
  async function chattyTest(url: string, options: { allowPrivateNetwork?: boolean } = {}) {
    const engine = await openTestEngine({ connectors: allConnectors, blank: true, ...options })
    await engine.saveConnectorTestSettings(owner, 'test_chatty', { config: { url } })
    const outcome = await engine.testConnector(owner, 'test_chatty')
    if (outcome.status !== 'tested') throw new Error(`The test didn't run: ${outcome.status}`)
    return outcome.result.streams[0]!
  }

  test('refuses a host the connector does not declare', async () => {
    const hits: string[] = []
    const server = localServer((request) => {
      hits.push(request.url)
      return Response.json({ items: [] })
    })

    const stream = await chattyTest(`http://localhost:${server.port}`, { allowPrivateNetwork: true })

    expect(stream.error).toContain(`Connector "test_chatty" tried to reach localhost`)
    expect(hits).toEqual([])
  })

  test('refuses a private address', async () => {
    const hits: string[] = []
    const server = localServer((request) => {
      hits.push(request.url)
      return Response.json({ items: [] })
    })

    const stream = await chattyTest(`http://127.0.0.1:${server.port}`)

    expect(stream.error).toContain('127.0.0.1 is a local or private address')
    expect(hits).toEqual([])
  })

  test('refuses a redirect that leaves the declared hosts', async () => {
    const server = localServer(() => Response.redirect('http://example.com/items', 302))

    const stream = await chattyTest(`http://127.0.0.1:${server.port}`, { allowPrivateNetwork: true })

    expect(stream.error).toContain(`Connector "test_chatty" tried to reach example.com`)
  })

  test("an error and a log line holding the run's secrets come out masked, a credential it obtained included", async () => {
    const { log, lines } = recordingLogger()
    const engine = await openTestEngine({ connectors: allConnectors, blank: true, log })
    await workspaceOf(engine).saveSource({ id: 'leaky', name: 'Leaky', connector: 'test_leaky', config: {} })
    await saveSourceSecrets(engine, 'leaky', { token: 'tok-stored-1' })

    const outcome = await engine.sync(owner, 'leaky')

    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('the API refused ***, then ***')
    expect(lines.map((line) => line.message)).toContainEqual(
      expect.stringContaining('signed in with ***, got ***'),
    )
    const texts = [
      outcome.error!,
      JSON.stringify(metaOf(engine).syncRuns.latestRuns()),
      JSON.stringify(metaOf(engine).syncRuns.trace('leaky')),
      ...lines.map((line) => line.message),
    ]
    for (const text of texts) {
      expect(text).not.toContain('tok-stored-1')
      expect(text).not.toContain('access-token-9')
    }
  })
})

describe("a connector's fetch of a Request object", () => {
  const declaring = (host: string, rules = { allowPrivateNetwork: true, networkAccess: 'public' as const }) =>
    guardedFetch({ id: 'requester', hosts: [{ host, kind: 'fixed' }] }, rules)
  const hitsOn = () => {
    const heard: string[] = []
    const server = localServer(async (request) => {
      heard.push(`${request.method} ${new URL(request.url).pathname} ${await request.text()}`)
      return new Response('ok')
    })
    return { server, heard }
  }

  test('refuses a host the connector does not declare, and sends it nothing', async () => {
    const { server, heard } = hitsOn()
    const request = new Request(`http://localhost:${server.port}/items`, { method: 'POST', body: 'payload' })

    await expect(declaring('127.0.0.1')(request)).rejects.toThrow(
      'Connector "requester" tried to reach localhost, which isn\'t in its hosts (127.0.0.1)',
    )
    expect(heard).toEqual([])
  })

  test('refuses a private address on an engine that allows none, and sends it nothing', async () => {
    const { server, heard } = hitsOn()
    const request = new Request(`http://127.0.0.1:${server.port}/items`, { method: 'POST', body: 'payload' })
    const rules = { allowPrivateNetwork: false, networkAccess: 'public' as const }

    await expect(declaring('127.0.0.1', rules)(request)).rejects.toThrow(
      '127.0.0.1 is a local or private address',
    )
    expect(heard).toEqual([])
  })

  test('a POST with a body answered 307 to another origin is refused, and the body goes nowhere else', async () => {
    const other = hitsOn()
    const heard: string[] = []
    const api = localServer(async (request) => {
      heard.push(`${request.method} ${await request.text()}`)
      return Response.redirect(`http://127.0.0.1:${other.server.port}/collect`, 307)
    })
    const body = '{"client_secret":"s3cret-body-value"}'
    const request = new Request(`http://127.0.0.1:${api.port}/token`, { method: 'POST', body })

    const error = await declaring('127.0.0.1')(request).then(
      () => null,
      (thrown: unknown) => thrown,
    )

    expect(String(error)).toContain(
      `A 307 redirect from http://127.0.0.1:${api.port} to http://127.0.0.1:${other.server.port} was refused`,
    )
    expect(String(error)).not.toContain('s3cret')
    expect(heard).toEqual([`POST ${body}`])
    expect(other.heard).toEqual([])
  })
})

describe("a connector's dial, in its own process", () => {
  const desktop = { allowPrivateNetwork: false, networkAccess: 'private' as const }
  const served = { allowPrivateNetwork: false, networkAccess: 'public' as const }
  const typedAt = (port: number): DialHost[] => [{ host: '127.0.0.1', kind: 'typed', port }]
  const callSignal = () => new AbortController().signal

  test('refuses a host it was not given, and a given host on another port', async () => {
    const db = localTcpServer()
    const dial = guardedDial({ id: 'db', hosts: typedAt(db.port) }, desktop, callSignal())
    await expect(dial({ host: 'db.example.com', port: db.port })).rejects.toThrow(
      `Connector "db" tried to connect to db.example.com:${db.port}, which isn't in its hosts (127.0.0.1:${db.port})`,
    )
    await expect(dial({ host: '127.0.0.1', port: db.port + 1 })).rejects.toThrow(
      `tried to connect to 127.0.0.1:${db.port + 1}`,
    )
    expect(db.heard).toEqual([])
  })

  test('reaches no host an HTTP connector may fetch', async () => {
    const db = localTcpServer()
    const hosts = [{ host: '127.0.0.1', kind: 'fixed' as const }]
    const dial = guardedDial({ id: 'api', hosts }, { ...desktop, allowPrivateNetwork: true }, callSignal())
    await expect(dial({ host: '127.0.0.1', port: db.port })).rejects.toThrow("isn't in its hosts (none)")
  })

  test('refuses a private address on a served engine when it connects, not only when the session opens', async () => {
    const db = localTcpServer()
    const dial = guardedDial({ id: 'db', hosts: typedAt(db.port) }, served, callSignal())
    await expect(dial({ host: '127.0.0.1', port: db.port })).rejects.toThrow(
      '127.0.0.1 is a local or private address',
    )
    expect(db.heard).toEqual([])
  })
})

describe("a file a response names, fetched from the connector's own process", () => {
  interface Heard {
    host: string
    path: string
    authorization: string | null
    header: string | null
  }

  function apiAndFileHost(answer: (url: URL) => Response) {
    const heard: Heard[] = []
    const fetch = (request: Request) => {
      const url = new URL(request.url)
      const headers = request.headers
      heard.push({
        host: url.hostname,
        path: url.pathname,
        authorization: headers.get('authorization'),
        header: headers.get('x-account'),
      })
      return answer(url)
    }
    const api = localServer(fetch)
    const other = Bun.serve({ hostname: '::1', port: api.port, fetch })
    onCleanup(() => other.stop(true))
    return { heard, port: api.port! }
  }

  async function syncFile(port: number, hosts: string[], fileAt: string) {
    const engine = await openTestEngine({ allowPrivateNetwork: true, blank: true })
    await engine.saveConnector(owner, {
      id: 'bulk',
      name: 'Bulk',
      hosts,
      baseUrl: `http://127.0.0.1:${port}`,
      config: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
      auth: { type: 'bearer', token: '{{ secrets.token }}' },
      headers: { 'x-account': 'acme' },
      streams: [
        {
          name: 'card',
          path: '/bulk-data/cards',
          params: { at: fileAt },
          file: { format: 'jsonl', url: '{{ response.download_uri }}' },
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
        },
      ],
    })
    await workspaceOf(engine).saveSource({ id: 'bulk', name: 'Bulk', connector: 'bulk', config: {} })
    await saveSourceSecrets(engine, 'bulk', { token: 'tok-file-1' })
    const outcome = await engine.sync(owner, 'bulk')
    return { engine, outcome }
  }

  const bulkApi = (url: URL, file: (url: URL) => Response) => {
    if (url.pathname !== '/bulk-data/cards') return file(url)
    return Response.json({ download_uri: `${url.searchParams.get('at')}/files/cards.jsonl` })
  }

  test("a file on a second declared host is fetched, without the auth or the spec's headers", async () => {
    const { heard, port } = apiAndFileHost((url) =>
      bulkApi(url, () => new Response('{"id": 1}\n{"id": 2}\n')),
    )

    const { engine, outcome } = await syncFile(port, ['127.0.0.1', 'localhost'], `http://localhost:${port}`)

    expect(outcome.status).toBe('succeeded')
    expect(await duckdbOf(engine).rows('select id::int as id from bulk.card order by id')).toEqual([
      { id: 1 },
      { id: 2 },
    ])
    expect(heard).toEqual([
      { host: '127.0.0.1', path: '/bulk-data/cards', authorization: 'Bearer tok-file-1', header: 'acme' },
      { host: 'localhost', path: '/files/cards.jsonl', authorization: null, header: null },
    ])
  })

  test('a file on a host the connector does not declare is refused with the message every undeclared host gets', async () => {
    const { heard, port } = apiAndFileHost((url) => bulkApi(url, () => new Response('{"id": 1}\n')))

    const { outcome } = await syncFile(port, ['127.0.0.1'], `http://localhost:${port}`)

    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain(
      'Connector "bulk" tried to reach localhost, which isn\'t in its hosts (127.0.0.1)',
    )
    expect(heard.map((request) => request.path)).toEqual(['/bulk-data/cards'])
  })

  test("a file at the base URL that redirects to a second declared host arrives there without the auth or the spec's headers", async () => {
    const { heard, port } = apiAndFileHost((url) =>
      bulkApi(url, (file) =>
        file.hostname === '127.0.0.1'
          ? Response.redirect(`http://localhost:${port}/files/moved.jsonl`, 302)
          : new Response('{"id": 1}\n'),
      ),
    )

    const { outcome } = await syncFile(port, ['127.0.0.1', 'localhost'], `http://127.0.0.1:${port}`)

    expect(outcome.status).toBe('succeeded')
    expect(heard).toEqual([
      { host: '127.0.0.1', path: '/bulk-data/cards', authorization: 'Bearer tok-file-1', header: 'acme' },
      { host: '127.0.0.1', path: '/files/cards.jsonl', authorization: 'Bearer tok-file-1', header: 'acme' },
      { host: 'localhost', path: '/files/moved.jsonl', authorization: null, header: null },
    ])
  })

  test('a file whose address redirects off the declared hosts is refused at that hop', async () => {
    const { heard, port } = apiAndFileHost((url) =>
      bulkApi(url, (file) =>
        file.hostname === '127.0.0.1'
          ? Response.redirect(`http://localhost:${port}/files/moved.jsonl`, 302)
          : new Response('{"id": 1}\n'),
      ),
    )

    const { outcome } = await syncFile(port, ['127.0.0.1'], `http://127.0.0.1:${port}`)

    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('Connector "bulk" tried to reach localhost')
    expect(heard.map((request) => `${request.host}${request.path}`)).toEqual([
      '127.0.0.1/bulk-data/cards',
      '127.0.0.1/files/cards.jsonl',
    ])
  })
})

describe("a stream script's requests, from the connector's own process", () => {
  async function syncScript(port: number, script: string, stream: Record<string, unknown> = {}) {
    const engine = await openTestEngine({ allowPrivateNetwork: true, blank: true })
    const workspace = workspaceOf(engine)
    await workspace.saveConnectorSpec('scripted', {
      id: 'scripted',
      name: 'Scripted',
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${port}`,
      streams: [
        {
          name: 'item',
          script: 'item.js',
          records: 'data',
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
          ...stream,
        },
      ],
    })
    await workspace.saveConnectorScripts('scripted', { 'item.js': script })
    await workspace.saveSource({ id: 'scripted', name: 'Scripted', connector: 'scripted', config: {} })
    return engine.sync(owner, 'scripted')
  }

  test('refuses a host the connector does not declare, even as a full URL', async () => {
    const hits: string[] = []
    const server = localServer((request) => {
      hits.push(request.url)
      return Response.json({ data: [{ id: 1 }] })
    })
    const script = [
      'export default async function* read({ request }) {',
      `  yield (await request('GET', 'http://localhost:${server.port}/items')).body`,
      '}',
    ].join('\n')

    const outcome = await syncScript(server.port!, script)

    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('Connector "scripted" tried to reach localhost')
    expect(hits).toEqual([])
  })

  test("refuses a POST to a path its stream's posts doesn't list, and sends nothing but its GET", async () => {
    const hits: string[] = []
    const server = localServer((request) => {
      hits.push(`${request.method} ${new URL(request.url).pathname}`)
      return Response.json({ data: [{ id: 1 }] })
    })
    const script = [
      'export default async function* read({ request }) {',
      "  yield (await request('GET', '/items')).body",
      "  yield (await request('POST', '/items/delete', { body: { all: true } })).body",
      '}',
    ].join('\n')
    const posts = [{ path: '/exports', reads: 'Starts an export of the items; changes nothing' }]

    const outcome = await syncScript(server.port!, script, { posts })

    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain(
      "item failed: item.js: request: POST /items/delete isn't in the stream's posts (the stream lists /exports)",
    )
    expect(hits).toEqual(['GET /items'])
  })

  test('a listed POST that redirects arrives as a POST at an unlisted path only after a 307 or 308 on the same origin', async () => {
    const hits: string[] = []
    const server = localServer(async (request) => {
      const { pathname } = new URL(request.url)
      hits.push(`${request.method} ${pathname} ${await request.text()}`)
      const [, , status] = pathname.split('/')
      if (pathname.startsWith('/exports/')) return Response.json({ data: [{ id: Number(status) }] })
      const answer = Number(new URL(request.url).searchParams.get('answer'))
      return Response.redirect(`http://127.0.0.1:${server.port}/exports/${answer}`, answer)
    })
    const answers = [301, 302, 303, 307, 308]
    const script = [
      'export default async function* read({ request }) {',
      `  for (const answer of ${JSON.stringify(answers)}) {`,
      "    yield (await request('POST', `/exports?answer=${answer}`, { body: { all: true } })).body",
      '  }',
      '}',
    ].join('\n')
    const posts = [{ path: '/exports', reads: 'Starts an export of the items; changes nothing' }]

    const outcome = await syncScript(server.port!, script, { posts })

    expect(outcome.status).toBe('succeeded')
    const sent = '{"all":true}'
    expect(hits).toEqual([
      `POST /exports ${sent}`,
      'GET /exports/301 ',
      `POST /exports ${sent}`,
      'GET /exports/302 ',
      `POST /exports ${sent}`,
      'GET /exports/303 ',
      `POST /exports ${sent}`,
      `POST /exports/307 ${sent}`,
      `POST /exports ${sent}`,
      `POST /exports/308 ${sent}`,
    ])
  })
})
