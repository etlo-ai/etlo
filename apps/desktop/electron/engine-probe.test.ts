import { afterEach, describe, expect, test } from 'bun:test'
import { probeEngine, probeRemoteEngine } from './engine-probe'

let server: ReturnType<typeof Bun.serve> | undefined

function serve(handler: (request: Request) => Response) {
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: handler })
  return `http://127.0.0.1:${server.port}`
}

afterEach(async () => {
  await server?.stop(true)
  server = undefined
})

describe('probeEngine', () => {
  test('returns the version document of an engine', async () => {
    const url = serve((request) => {
      if (new URL(request.url).pathname !== '/api/version') return new Response('no', { status: 404 })
      return Response.json({ version: '0.2.0', auth: 'session', setup: false })
    })
    expect(await probeEngine(url)).toEqual({ version: '0.2.0', auth: 'session', setup: false })
  })

  test('a workspace prefix in the address is kept', async () => {
    const url = serve((request) =>
      new URL(request.url).pathname === '/w/team/api/version'
        ? Response.json({ version: '0.2.0', auth: 'session', setup: false })
        : new Response('no', { status: 404 }),
    )
    expect((await probeEngine(`${url}/w/team`)).version).toBe('0.2.0')
  })

  test('a server that is not an engine is named as such', async () => {
    const url = serve(() => new Response('<html>hello</html>', { headers: { 'content-type': 'text/html' } }))
    await expect(probeEngine(url)).rejects.toThrow(`${url} is not a Etlo engine`)
    await server!.stop(true)
    const other = serve(() => new Response('gone', { status: 404 }))
    await expect(probeEngine(other)).rejects.toThrow('answered 404')
  })

  test('nothing listening says the address could not be reached', async () => {
    const url = serve(() => new Response('x'))
    await server!.stop(true)
    await expect(probeEngine(url)).rejects.toThrow(`Could not reach ${url}`)
  })
})

describe('probeRemoteEngine', () => {
  test('a token-only engine tells the user to ask the host for sharing', async () => {
    const url = serve(() => Response.json({ version: '0.2.0', auth: 'token', setup: false }))
    await expect(probeRemoteEngine(url)).rejects.toThrow('the host must turn on sharing')
  })

  test('an engine still in setup tells the user the host has to finish', async () => {
    const url = serve(() => Response.json({ version: '0.2.0', auth: 'session', setup: true }))
    await expect(probeRemoteEngine(url)).rejects.toThrow('no owner account yet')
  })

  test('a shared engine with an owner opens', async () => {
    const url = serve(() => Response.json({ version: '0.2.0', auth: 'session', setup: false }))
    expect((await probeRemoteEngine(url)).auth).toBe('session')
  })
})
