import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { ALL_OPTIONS } from '@etlo/connector-sdk'
import type { Engine } from '../engine.ts'
import { cleanup, duckdbOf, openTestEngine, owner } from '../testing/harness.ts'

let accessible: string[] = []
let requests: string[] = []
let listingDown = false

let api: ReturnType<typeof Bun.serve>
beforeAll(() => {
  api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      requests.push(url.pathname)
      if (url.pathname === '/user/repos') {
        if (listingDown) return new Response('busy', { status: 409 })
        return Response.json(accessible.map((full_name, i) => ({ id: i + 1, full_name })))
      }
      const issues = /^\/repos\/([^/]+\/[^/]+)\/issues$/.exec(url.pathname)
      if (issues) return Response.json([{ number: 1, title: `${issues[1]} #1` }])
      return new Response('not found', { status: 404 })
    },
  })
})
afterAll(() => api.stop(true))
beforeEach(() => {
  accessible = ['acme/api', 'acme/handbook', 'acme/web']
  requests = []
  listingDown = false
})
afterEach(cleanup)

const spec = () => ({
  id: 'code',
  name: 'Code',
  hosts: ['127.0.0.1'],
  baseUrl: `http://127.0.0.1:${api.port}`,
  config: [
    {
      key: 'repositories',
      label: 'Repositories',
      type: 'list',
      required: true,
      options: {
        values: [{ value: 'acme/handbook' }],
        stream: 'accessible_repository',
        value: '{{ record.full_name }}',
      },
    },
  ],
  streams: [
    {
      name: 'accessible_repository',
      hidden: true,
      path: '/user/repos',
      responseRules: [{ status: [409], action: 'skip', message: 'the listing is busy' }],
      schema: { type: 'object', properties: { id: { type: 'integer' }, full_name: { type: 'string' } } },
    },
    {
      name: 'issue',
      path: '/repos/{{ partition.repository }}/issues',
      partition: { type: 'list', name: 'repository', config: 'repositories' },
      primaryKey: ['number'],
      schema: { type: 'object', properties: { number: { type: 'integer' }, title: { type: 'string' } } },
    },
  ],
})

async function sourceWith(repositories: unknown) {
  const engine = await openTestEngine({ allowPrivateNetwork: true })
  const saved = await engine.saveConnector(owner, spec())
  expect(saved.result).toMatchObject({ saved: true })
  const { result: source } = await engine.createSource(owner, {
    name: 'Code',
    connector: 'code',
    config: { repositories },
  })
  requests = []
  return { engine, id: source.id }
}

async function issueRepositories(engine: Engine) {
  const rows = await duckdbOf(engine).rows<{ repository: string }>(
    'select repository from code.issue order by repository',
  )
  return rows.map((row) => row.repository)
}

test('with All, a sync reads every option, and picks up one the API starts listing', async () => {
  const { engine, id } = await sourceWith(ALL_OPTIONS)
  expect((await engine.source(owner, id)).config).toEqual({ repositories: ALL_OPTIONS })

  expect(await engine.sync(owner, id)).toMatchObject({ status: 'succeeded' })
  expect(requests).toEqual([
    '/user/repos',
    '/repos/acme/handbook/issues',
    '/repos/acme/api/issues',
    '/repos/acme/web/issues',
  ])
  expect(await issueRepositories(engine)).toEqual(['acme/api', 'acme/handbook', 'acme/web'])

  accessible = [...accessible, 'acme/docs']
  expect(await engine.sync(owner, id)).toMatchObject({ status: 'succeeded' })
  expect(await issueRepositories(engine)).toEqual(['acme/api', 'acme/docs', 'acme/handbook', 'acme/web'])
})

test('a selection syncs as stored, without listing the options, so a value the API never listed syncs', async () => {
  const { engine, id } = await sourceWith(['acme/api', 'acme/private'])
  expect(await engine.sync(owner, id)).toMatchObject({ status: 'succeeded' })
  expect(requests).toEqual(['/repos/acme/api/issues', '/repos/acme/private/issues'])
  expect(await issueRepositories(engine)).toEqual(['acme/api', 'acme/private'])
})

test('with All, a repository the API stops listing has its rows marked deleted, unless the listing was skipped', async () => {
  const { engine, id } = await sourceWith(ALL_OPTIONS)
  expect(await engine.sync(owner, id)).toMatchObject({ status: 'succeeded' })

  listingDown = true
  expect(await engine.sync(owner, id)).toMatchObject({ status: 'succeeded' })
  expect(await issueRepositories(engine)).toEqual(['acme/api', 'acme/handbook', 'acme/web'])

  listingDown = false
  accessible = ['acme/api']
  expect(await engine.sync(owner, id)).toMatchObject({ status: 'succeeded' })
  expect(await issueRepositories(engine)).toEqual(['acme/api', 'acme/handbook'])
})
