import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { cleanup, openTestEngine, owner } from '../testing/harness.ts'

const TOKEN = 'ghp-SECRET-TOKEN-1'

let failing: 'none' | 'user' | 'repos' = 'none'

let api: ReturnType<typeof Bun.serve>
beforeAll(() => {
  api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      const auth = request.headers.get('authorization')
      if (auth !== `Bearer ${TOKEN}`) return new Response(`bad credentials: ${auth}`, { status: 401 })
      if (url.pathname === '/user' && failing === 'user') {
        return new Response(`token ${auth} expired`, { status: 401 })
      }
      if (url.pathname === '/user/repos' && failing === 'repos') {
        return new Response(`token ${auth} lacks repo scope`, { status: 403 })
      }
      if (url.pathname === '/user') return Response.json({ id: 583231, login: 'acme' })
      if (url.pathname === '/user/repos') {
        const names = ['acme/api', 'acme/web', 'acme/docs', 'acme/infra', 'acme/site']
        return Response.json(names.map((full_name, i) => ({ id: i + 1, full_name })))
      }
      if (url.pathname.endsWith('/issues')) return Response.json([{ number: 1 }])
      return new Response('not found', { status: 404 })
    },
  })
})
afterAll(() => api.stop(true))
beforeEach(() => {
  failing = 'none'
})
afterEach(cleanup)

const spec = () => ({
  id: 'code',
  name: 'Code',
  hosts: ['127.0.0.1'],
  baseUrl: `http://127.0.0.1:${api.port}`,
  config: [
    { key: 'token', label: 'Token', type: 'secret', required: true },
    {
      key: 'repositories',
      label: 'Repositories',
      type: 'list',
      required: true,
      options: { stream: 'accessible_repository', value: '{{ record.full_name }}' },
    },
  ],
  auth: { type: 'bearer', token: '{{ secrets.token }}' },
  account: { stream: 'viewer', id: '{{ record.id }}', label: '{{ record.login }}' },
  streams: [
    {
      name: 'viewer',
      hidden: true,
      single: true,
      path: '/user',
      schema: { type: 'object', properties: { id: { type: 'integer' }, login: { type: 'string' } } },
    },
    {
      name: 'accessible_repository',
      hidden: true,
      path: '/user/repos',
      schema: { type: 'object', properties: { id: { type: 'integer' }, full_name: { type: 'string' } } },
    },
    {
      name: 'issue',
      path: '/repos/{{ partition.repository }}/issues',
      partition: { type: 'list', name: 'repository', config: 'repositories' },
      primaryKey: ['number'],
      schema: { type: 'object', properties: { number: { type: 'integer' } } },
    },
  ],
})

async function testCode() {
  const engine = await openTestEngine({ allowPrivateNetwork: true })
  const saved = await engine.saveConnector(owner, spec())
  expect(saved.result).toMatchObject({ saved: true })
  await engine.saveConnectorTestSettings(owner, 'code', { secrets: { token: TOKEN } })
  const outcome = await engine.testConnector(owner, 'code')
  expect(outcome.status).toBe('tested')
  if (outcome.status !== 'tested') throw new Error('not tested')
  return outcome.result
}

test("a test reports the account's label and each picker's first options, and reads All by default", async () => {
  const result = await testCode()
  expect(result.ok).toBe(true)
  expect(result.account).toEqual({ label: 'acme', error: null })
  expect(result.pickers).toEqual([
    {
      field: 'repositories',
      options: [
        { value: 'acme/api', label: 'acme/api' },
        { value: 'acme/web', label: 'acme/web' },
        { value: 'acme/docs', label: 'acme/docs' },
      ],
      error: null,
    },
  ])
  const issues = result.streams.find((s) => s.stream === 'issue')
  expect(issues?.records).toBeGreaterThan(0)
})

test('an option load that fails fails the test, without the token the API quoted', async () => {
  failing = 'repos'
  const result = await testCode()
  expect(result.ok).toBe(false)
  const [picker] = result.pickers
  expect(picker?.options).toEqual([])
  expect(picker?.error).toContain('403')
  expect(picker?.error).not.toContain(TOKEN)
})

test('an account read that fails fails the test, without the token the API quoted', async () => {
  failing = 'user'
  const result = await testCode()
  expect(result.ok).toBe(false)
  expect(result.account?.label).toBeNull()
  expect(result.account?.error).toContain('401')
  expect(result.account?.error).not.toContain(TOKEN)
})
