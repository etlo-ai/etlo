import { afterEach, describe, expect, test } from 'bun:test'
import { localServer } from '../security/fixtures.ts'
import { cleanup } from '../testing/harness.ts'
import { publicFetch } from './net.ts'

afterEach(cleanup)

interface Heard {
  method: string
  path: string
  body: string
  contentType: string | null
  contentLanguage: string | null
  authorization: string | null
}

function redirectingApi(status: number) {
  const heard: Heard[] = []
  const server = localServer(async (request) => {
    const url = new URL(request.url)
    heard.push({
      method: request.method,
      path: url.pathname,
      body: await request.text(),
      contentType: request.headers.get('content-type'),
      contentLanguage: request.headers.get('content-language'),
      authorization: request.headers.get('authorization'),
    })
    if (url.pathname === '/start') return Response.redirect(`http://127.0.0.1:${server.port}/next`, status)
    return new Response('ok')
  })
  return { server, heard }
}

const POSTED = {
  method: 'POST',
  headers: {
    authorization: 'Bearer tok',
    'content-type': 'application/json',
    'content-language': 'en',
  },
  body: '{"query":"items"}',
}

describe('a redirected request', () => {
  for (const status of [301, 302, 303]) {
    test(`a POST answered ${status} is followed by a GET with no body and none of the headers that describe one`, async () => {
      const { server, heard } = redirectingApi(status)

      const { response } = await publicFetch(`http://127.0.0.1:${server.port}/start`, POSTED, {
        allowPrivateNetwork: true,
      })

      expect(await response.text()).toBe('ok')
      expect(heard).toEqual([
        {
          method: 'POST',
          path: '/start',
          body: POSTED.body,
          contentType: 'application/json',
          contentLanguage: 'en',
          authorization: 'Bearer tok',
        },
        {
          method: 'GET',
          path: '/next',
          body: '',
          contentType: null,
          contentLanguage: null,
          authorization: 'Bearer tok',
        },
      ])
    })
  }

  test('a PUT answered 303 is followed by a GET with no body; answered 302 it is sent again as a PUT', async () => {
    const seeOther = redirectingApi(303)
    const put = { ...POSTED, method: 'PUT' }
    await publicFetch(`http://127.0.0.1:${seeOther.server.port}/start`, put, { allowPrivateNetwork: true })
    expect(seeOther.heard.map(({ method, body }) => ({ method, body }))).toEqual([
      { method: 'PUT', body: POSTED.body },
      { method: 'GET', body: '' },
    ])

    const found = redirectingApi(302)
    await publicFetch(`http://127.0.0.1:${found.server.port}/start`, put, { allowPrivateNetwork: true })
    expect(found.heard.map(({ method, body }) => ({ method, body }))).toEqual([
      { method: 'PUT', body: POSTED.body },
      { method: 'PUT', body: POSTED.body },
    ])
  })

  for (const method of ['PUT', 'PATCH', 'DELETE']) {
    for (const status of [301, 302]) {
      test(`a ${method} answered ${status} on the same origin is sent again with its method and its body`, async () => {
        const { server, heard } = redirectingApi(status)

        await publicFetch(
          `http://127.0.0.1:${server.port}/start`,
          { ...POSTED, method },
          { allowPrivateNetwork: true },
        )

        expect(heard.map(({ method: sent, path, body }) => ({ sent, path, body }))).toEqual([
          { sent: method, path: '/start', body: POSTED.body },
          { sent: method, path: '/next', body: POSTED.body },
        ])
      })
    }
  }

  for (const status of [307, 308]) {
    test(`a POST answered ${status} on the same origin is sent again with its body and its headers`, async () => {
      const { server, heard } = redirectingApi(status)

      await publicFetch(`http://127.0.0.1:${server.port}/start`, POSTED, { allowPrivateNetwork: true })

      const resent = {
        method: 'POST',
        body: POSTED.body,
        contentType: 'application/json',
        contentLanguage: 'en',
        authorization: 'Bearer tok',
      }
      expect(heard).toEqual([
        { path: '/start', ...resent },
        { path: '/next', ...resent },
      ])
    })
  }

  test('a body that can be read only once is refused at a 307, which would have to send it again', async () => {
    const { server, heard } = redirectingApi(307)
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(POSTED.body))
        controller.close()
      },
    })

    const fetched = publicFetch(
      `http://127.0.0.1:${server.port}/start`,
      { ...POSTED, body },
      { allowPrivateNetwork: true },
    )

    await expect(fetched).rejects.toThrow(
      `A 307 redirect from http://127.0.0.1:${server.port} to http://127.0.0.1:${server.port} was refused`,
    )
    expect(heard.map(({ path }) => path)).toEqual(['/start'])
  })

  test('a 3xx that is not a redirect is answered as it is, even with a location', async () => {
    const heard: string[] = []
    const server = localServer((request) => {
      heard.push(`${request.method} ${new URL(request.url).pathname}`)
      return new Response(null, { status: 300, headers: { location: '/elsewhere' } })
    })

    const { response } = await publicFetch(`http://127.0.0.1:${server.port}/start`, POSTED, {
      allowPrivateNetwork: true,
    })

    expect(response.status).toBe(300)
    expect(heard).toEqual(['POST /start'])
  })
})
