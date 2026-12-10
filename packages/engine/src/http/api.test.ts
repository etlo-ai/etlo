import { afterEach, describe, expect, test } from 'bun:test'
import { matchRoute, type RouteInput, type RouteOutput, type RouteParams, routes } from './api.ts'
import { route } from './route-table.ts'
import { cleanup, openTestEngine, owner, serveTestEngine, onceForAllTests } from '../testing/harness.ts'

afterEach(cleanup)

const sharedServedEngine = onceForAllTests(servedEngine)

async function servedEngine() {
  const engine = await openTestEngine({ blank: false })
  const server = serveTestEngine(engine, 'probe')
  const base = `http://127.0.0.1:${server.port}`
  function request(method: string, path: string, body?: unknown) {
    return fetch(`${base}${path}`, {
      method,
      headers: { authorization: 'Bearer probe', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  }
  return { engine, request }
}

async function failure(response: Response) {
  const body = (await response.json()) as { error?: string }
  return { status: response.status, error: body.error ?? '' }
}

describe('route matching', () => {
  test('a literal key wins over the :id shape', async () => {
    const { request } = await sharedServedEngine()
    const models = await request('GET', '/api/settings/models?provider=anthropic')
    expect(models.status).toBe(200)
    expect(await models.json()).toMatchObject({ provider: 'anthropic' })
  })

  test('an unknown route is 404', async () => {
    const { request } = await sharedServedEngine()
    for (const path of [
      '/api/nope',
      '/api/settings/other',
      '/api/dashboards/x/nope',
      '/api/dashboards/x/sql/y/z',
      '/api/dashboards/x/blocks/y/more',
    ]) {
      expect((await request('GET', path)).status).toBe(404)
    }
    expect((await request('PATCH', '/api/overview')).status).toBe(404)
  })

  test('ids are decoded from the path', async () => {
    const { request } = await sharedServedEngine()
    const missing = await failure(await request('GET', '/api/connectors/a%20b%2Fc'))
    expect(missing.status).toBe(400)
    expect(missing.error).toContain('a b/c')
  })
})

describe('input validation', () => {
  test('a body that fails the schema is a 400 naming the field', async () => {
    const { request } = await sharedServedEngine()
    const source = await failure(await request('POST', '/api/sources', { connector: 'csv', config: {} }))
    expect(source.status).toBe(400)
    expect(source.error).toContain('Invalid request body')
    expect(source.error).toContain('name')

    const text = await failure(await request('PUT', '/api/dashboards/sales/blocks/intro', { markdown: 5 }))
    expect(text.status).toBe(400)
    expect(text.error).toContain('markdown')

    const rows = await failure(
      await request('POST', '/api/tables/demo.deal/rows', { filters: [{ column: 'x', op: 'nope' }] }),
    )
    expect(rows.status).toBe(400)
    expect(rows.error).toContain('filters.0.op')
  })

  test('a body that is not JSON is a 400', async () => {
    const { request } = await sharedServedEngine()
    const response = await fetch(`${new URL((await request('GET', '/api/overview')).url).origin}/api/undo`, {
      method: 'POST',
      headers: { authorization: 'Bearer probe', 'content-type': 'application/json' },
      body: 'not json',
    })
    expect(response.status).toBe(400)
    expect(((await response.json()) as { error: string }).error).toContain('must be JSON')
  })

  test('a body that does not say it is JSON is a 415, and routes without a body need no content type', async () => {
    const { request } = await sharedServedEngine()
    const origin = new URL((await request('GET', '/api/overview')).url).origin
    const undo = (type?: string) =>
      fetch(`${origin}/api/undo`, {
        method: 'POST',
        headers: { authorization: 'Bearer probe', ...(type ? { 'content-type': type } : {}) },
        body: JSON.stringify({ turnId: 'never-ran' }),
      })
    for (const type of [undefined, 'text/plain', 'application/x-www-form-urlencoded']) {
      const refused = await failure(await undo(type))
      expect(refused.status).toBe(415)
      expect(refused.error).toContain('application/json')
    }
    expect((await undo('application/json; charset=utf-8')).status).toBe(400)
    const chat = await fetch(`${origin}/api/chat`, {
      method: 'POST',
      headers: { authorization: 'Bearer probe' },
      body: JSON.stringify({ messages: [] }),
    })
    expect(chat.status).toBe(415)
    const stop = await fetch(`${origin}/api/sources/demo/stop`, {
      method: 'POST',
      headers: { authorization: 'Bearer probe' },
    })
    expect(stop.status).toBe(202)
  })

  test('GET input comes from the query string, JSON values parsed', async () => {
    const { engine, request } = await sharedServedEngine()
    const id = (await engine.overview(owner)).dashboards[0]!.id
    const filters = encodeURIComponent(JSON.stringify({ period: 'last_7_days' }))
    const ok = await request('GET', `/api/dashboards/${id}?filters=${filters}`)
    expect(ok.status).toBe(200)
    expect(await ok.json()).toMatchObject({ dashboard: { id } })

    const bad = await failure(await request('GET', `/api/dashboards/${id}?filters=not-json`))
    expect(bad.status).toBe(400)
    expect(bad.error).toContain('Invalid query parameters')
    expect(bad.error).toContain('filters')

    const noWidget = await failure(await request('GET', `/api/dashboards/${id}/sql`))
    expect(noWidget.status).toBe(400)
    expect(noWidget.error).toContain('Add ?widget=<id>')
  })
})

describe('responses', () => {
  test('a route with a status answers with it', async () => {
    const { request } = await sharedServedEngine()
    const stop = await request('POST', '/api/sources/demo/stop')
    expect(stop.status).toBe(202)
    expect(await stop.json()).toEqual({ stopping: false })
  })

  test('an engine error is a 400 with its message', async () => {
    const { request } = await sharedServedEngine()
    const undo = await failure(await request('POST', '/api/undo', { turnId: 'never-ran' }))
    expect(undo.status).toBe(400)
    expect(undo.error).toBe('That turn made no changes')
  })
})

describe('the table', () => {
  test('every key matches itself once its ids are filled in', () => {
    for (const key of Object.keys(routes)) {
      const space = key.indexOf(' ')
      const method = key.slice(0, space)
      const path = key.slice(space + 1).replaceAll(':id', 'some-id')
      const matched = matchRoute(method, path)
      expect(matched?.route).toBe(routes[key as keyof typeof routes])
      expect(matched?.params).toEqual(Array.from(key.matchAll(/:id/g), () => 'some-id'))
    }
  })

  test('a key fixes the ids, the input and the output', () => {
    // @ts-expect-error one :id in the key means exactly one id
    const params: RouteParams<'GET /api/dashboards/:id'> = []
    // @ts-expect-error a route without a schema takes no input
    const input: RouteInput<'GET /api/overview'> = {}
    // @ts-expect-error a schema's output is the input, never undefined
    const title: RouteInput<'PUT /api/dashboards/:id/title'> = undefined
    // @ts-expect-error a key that isn't in the table has no output
    type _Missing = RouteOutput<'GET /api/nope'>
    // @ts-expect-error without a schema the handler's input is undefined and has nothing to read
    const probe = route('GET /api/probe', { handle: async (_engine, _params, input) => input.a })
    expect([params, input, title, probe]).toBeDefined()
  })
})
