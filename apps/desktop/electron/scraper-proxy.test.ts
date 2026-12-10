import { afterEach, describe, expect, test } from 'bun:test'
import type { BrowserRules } from '@etlo/connector-sdk/network'
import { connect } from 'node:net'
import { ScraperProxy } from './scraper-proxy'

const ANSWER_WITHIN_MS = 3_000

const stops: (() => unknown)[] = []
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
})

const LOOPBACK_BIND_ATTEMPTS = 20

function site() {
  const hits: string[] = []
  const fetch = (request: Request) => {
    const url = new URL(request.url)
    hits.push(url.pathname)
    return new Response(`${request.headers.get('host')} ${url.pathname}`)
  }
  for (let attempt = 0; attempt < LOOPBACK_BIND_ATTEMPTS; attempt++) {
    // macOS: a listener on '::' leaves 127.0.0.1 on its port to any process that binds that address and port, so localhost's two loopbacks are each held by the site.
    const ipv4 = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch })
    try {
      const ipv6 = Bun.serve({ hostname: '::1', port: ipv4.port, fetch })
      stops.push(() => Promise.all([ipv4.stop(true), ipv6.stop(true)]))
      return { port: ipv4.port, hits }
    } catch (error) {
      void ipv4.stop(true)
      if (!(error instanceof Error && 'code' in error && error.code === 'EADDRINUSE')) throw error
    }
  }
  throw new Error(
    `No port was free on both 127.0.0.1 and ::1 in ${LOOPBACK_BIND_ATTEMPTS} tries: stop the servers holding loopback ports and run the test again`,
  )
}

async function proxyFor(rules: BrowserRules) {
  const reasons: string[] = []
  const proxy = await ScraperProxy.start(
    () => rules,
    (reason) => reasons.push(reason),
  )
  stops.push(() => proxy.close())
  return { proxy, reasons }
}

const loopback = (
  kind: 'fixed' | 'typed',
  networkAccess: 'private' | 'public',
  allowPrivateNetwork = false,
): BrowserRules => ({
  hosts: [{ kind, host: '127.0.0.1' }],
  allowPrivateNetwork,
  networkAccess,
  scriptHosts: [],
  posts: [],
})

function throughTunnel(proxyPort: number, target: string) {
  return new Promise<string>((resolve) => {
    let answer = ''
    const socket = connect(proxyPort, '127.0.0.1', () => {
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`)
    })
    socket.on('data', (chunk) => {
      answer += chunk.toString()
      if (answer.startsWith('HTTP/1.1 200') && !answer.includes('\r\n\r\nHTTP')) {
        socket.write(`GET /tunnelled HTTP/1.1\r\nHost: ${target}\r\nConnection: close\r\n\r\n`)
      }
    })
    socket.on('close', () => resolve(answer))
    socket.on('error', () => resolve(answer))
  })
}

describe('the scraper proxy', () => {
  test("passes a plain request to one of the connector's hosts on to the address it checked", async () => {
    const { port, hits } = site()
    const { proxy } = await proxyFor(loopback('fixed', 'private', true))
    const answered = fetch(`http://127.0.0.1:${port}/page`, {
      proxy: `http://127.0.0.1:${proxy.port}`,
      signal: AbortSignal.timeout(ANSWER_WITHIN_MS),
    }).then((response) => response.text())
    const text = await answered.catch((error: unknown) => {
      throw new Error(`No answer through the proxy; the site saw ${JSON.stringify(hits)}`, { cause: error })
    })
    expect(text).toBe(`127.0.0.1:${port} /page`)
    expect(hits).toEqual(['/page'])
  })

  test("drops a plain request to a host not among the connector's, and says why", async () => {
    const { port, hits } = site()
    const { proxy, reasons } = await proxyFor(loopback('fixed', 'private', true))
    const sent = fetch(`http://localhost:${port}/page`, { proxy: `http://127.0.0.1:${proxy.port}` })
    await expect(sent).rejects.toThrow()
    expect(hits).toEqual([])
    expect(reasons).toEqual(["localhost isn't among the connector's hosts (127.0.0.1)"])
  })

  test('refuses a private address unless the rules allow it, as a fetch does', async () => {
    const { port, hits } = site()
    const { proxy, reasons } = await proxyFor(loopback('fixed', 'private'))
    const sent = fetch(`http://127.0.0.1:${port}/page`, { proxy: `http://127.0.0.1:${proxy.port}` })
    await expect(sent).rejects.toThrow()
    expect(hits).toEqual([])
    expect(reasons).toEqual(['127.0.0.1 is a local or private address; only public hosts can be reached'])

    const typed = await proxyFor(loopback('typed', 'private'))
    const allowed = await fetch(`http://127.0.0.1:${port}/typed`, {
      proxy: `http://127.0.0.1:${typed.proxy.port}`,
    })
    expect(allowed.status).toBe(200)
  })

  test('tunnels to an allowed host, and answers a refused one with 403 and no tunnel', async () => {
    const { port, hits } = site()
    const allowed = await proxyFor(loopback('fixed', 'private', true))
    expect(await throughTunnel(allowed.proxy.port, `127.0.0.1:${port}`)).toContain(
      `127.0.0.1:${port} /tunnelled`,
    )

    const refused = await proxyFor(loopback('fixed', 'public'))
    expect(await throughTunnel(refused.proxy.port, `127.0.0.1:${port}`)).toStartWith('HTTP/1.1 403')
    expect(await throughTunnel(refused.proxy.port, `169.254.169.254:80`)).toStartWith('HTTP/1.1 403')
    expect(hits).toEqual(['/tunnelled'])
    expect(refused.reasons).toEqual([
      '127.0.0.1 is a local or private address; only public hosts can be reached',
      "169.254.169.254 isn't among the connector's hosts (127.0.0.1)",
    ])
  })

  test('passes a plain POST on only to a path the user approved, and nothing but reads elsewhere', async () => {
    const { port, hits } = site()
    const rules = { ...loopback('fixed', 'private', true), posts: ['/search'] }
    const { proxy, reasons } = await proxyFor(rules)
    const send = (method: string, path: string) =>
      fetch(`http://127.0.0.1:${port}${path}`, { method, proxy: `http://127.0.0.1:${proxy.port}` })

    expect((await send('POST', '/search')).status).toBe(200)
    await expect(send('POST', '/invoices')).rejects.toThrow()
    await expect(send('DELETE', '/search')).rejects.toThrow()
    expect(hits).toEqual(['/search'])
    expect(reasons).toEqual([
      expect.stringContaining('POST http://127.0.0.1:' + port + '/invoices was refused'),
      expect.stringContaining('DELETE'),
    ])
  })

  test('takes a confirmed script host for scripts only, and tunnels to it', async () => {
    const { port, hits } = site()
    const rules = { ...loopback('fixed', 'private', true), scriptHosts: ['localhost'] }
    const { proxy, reasons } = await proxyFor(rules)
    const load = (destination: string) =>
      fetch(`http://localhost:${port}/lib.js`, {
        headers: { 'sec-fetch-dest': destination },
        proxy: `http://127.0.0.1:${proxy.port}`,
      })

    expect((await load('script')).status).toBe(200)
    await expect(load('image')).rejects.toThrow()
    expect(hits).toEqual(['/lib.js'])
    // Bun: fetch may send a dropped request again, so the same reason can come more than once.
    expect([...new Set(reasons)]).toEqual([expect.stringContaining('serves scripts only')])
    expect(await throughTunnel(proxy.port, `localhost:${port}`)).toContain('/tunnelled')
  })
})
