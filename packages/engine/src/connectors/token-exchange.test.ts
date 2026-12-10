import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import {
  cleanup,
  metaOf,
  openTestEngine,
  owner,
  recordingLogger,
  saveSourceSecrets,
  until,
  workspaceOf,
} from '../testing/harness.ts'
import { type SecretStore } from '../workspace/secrets.ts'
import { memorySecrets } from '../testing/memory-secrets.ts'

let refreshToken = 'refresh-1'
let issued = 0
let onApiRequest: (() => Promise<void>) | undefined
let server: ReturnType<typeof Bun.serve>
beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/oauth/token') {
        const fields = new URLSearchParams(await request.text())
        if (fields.get('refresh_token') !== refreshToken) {
          return Response.json({ error: 'invalid_grant' }, { status: 400 })
        }
        issued++
        refreshToken = `refresh-${issued + 1}`
        return Response.json({
          access_token: `access-token-${issued}`,
          expires_in: 3600,
          refresh_token: refreshToken,
        })
      }
      await onApiRequest?.()
      const token = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? ''
      if (!token.startsWith('access-token-')) return new Response('no', { status: 401 })
      if (url.pathname === '/me') return Response.json({ id: 1, name: 'App owner' })
      if (url.searchParams.get('fail') === '1') {
        return new Response(`token ${token} lacks a scope`, { status: 403 })
      }
      return Response.json([{ id: 1 }])
    },
  })
})
afterAll(() => server.stop(true))
afterEach(async () => {
  refreshToken = 'refresh-1'
  issued = 0
  onApiRequest = undefined
  await cleanup()
})

const spec = (params: Record<string, string> = {}) => ({
  id: 'rotating',
  name: 'Rotating',
  hosts: ['127.0.0.1'],
  baseUrl: `http://127.0.0.1:${server.port}`,
  config: [
    { key: 'client_id', label: 'Client id', type: 'string' },
    { key: 'client_secret', label: 'Client secret', type: 'secret' },
    { key: 'refresh_token', label: 'Refresh token', type: 'secret' },
  ],
  auth: {
    type: 'token_exchange',
    url: `http://127.0.0.1:${server.port}/oauth/token`,
    credentials: {
      type: 'refresh_token',
      clientId: '{{ config.client_id }}',
      clientSecret: '{{ secrets.client_secret }}',
      refreshToken: 'refresh_token',
    },
  },
  account: { stream: 'me', id: '{{ record.id }}', label: '{{ record.name }}' },
  streams: [
    {
      name: 'items',
      path: '/items',
      params,
      primaryKey: ['id'],
      schema: { type: 'object', properties: { id: { type: 'integer' } } },
    },
    {
      name: 'me',
      hidden: true,
      single: true,
      path: '/me',
      schema: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' } } },
    },
  ],
})

async function rotatingSource(params: Record<string, string> = {}, secrets = memorySecrets()) {
  const { log, lines } = recordingLogger()
  const engine = await openTestEngine({
    allowPrivateNetwork: true,
    blank: true,
    secrets,
    log,
    subprocess: true,
  })
  await engine.saveConnector(owner, spec(params))
  await workspaceOf(engine).saveSource({
    id: 'rotating',
    name: 'Rotating',
    connector: 'rotating',
    config: { client_id: 'app-1' },
  })
  await saveSourceSecrets(engine, 'rotating', {
    client_secret: 'client-secret-1',
    refresh_token: 'refresh-1',
  })
  return { engine, secrets, lines }
}

test('a refresh token the provider rotates is saved for the source, so the next sync can refresh with it', async () => {
  const { engine, secrets } = await rotatingSource()

  expect((await engine.sync(owner, 'rotating')).status).toBe('succeeded')
  expect(await secrets.get('rotating', 'refresh_token')).toBe('refresh-2')

  expect((await engine.sync(owner, 'rotating')).status).toBe('succeeded')
  expect(await secrets.get('rotating', 'refresh_token')).toBe('refresh-3')
})

test("a refresh token rotated while the source's settings form reads its account is the one the next sync sends", async () => {
  const { engine, secrets } = await rotatingSource()

  const read = await engine.sourceAccount(owner, { connector: 'rotating', source: 'rotating', config: {} })

  expect(read).toMatchObject({ status: 'loaded', account: { label: 'App owner' } })
  expect(await secrets.get('rotating', 'refresh_token')).toBe('refresh-2')
  expect((await engine.sync(owner, 'rotating')).status).toBe('succeeded')
})

test("a rotation of a refresh token typed into a saved source's form leaves the saved one as it was", async () => {
  const { engine, secrets } = await rotatingSource()
  refreshToken = 'typed-1'

  const draft = { connector: 'rotating', source: 'rotating', config: { refresh_token: 'typed-1' } }
  const read = await engine.sourceAccount(owner, draft)

  expect(read).toMatchObject({ status: 'loaded' })
  expect(refreshToken).toBe('refresh-2')
  expect(await secrets.get('rotating', 'refresh_token')).toBe('refresh-1')
})

test('a rotated refresh token is saved before the read goes on to the API', async () => {
  const memory = memorySecrets()
  const slow: SecretStore = {
    ...memory,
    set: async (scope, key, value) => {
      // oxlint-disable-next-line etlo/no-sleep-in-tests -- a store slow to save, as a keychain can be: a read that went on without waiting would get there first
      await Bun.sleep(100)
      await memory.set(scope, key, value)
    },
  }
  const { engine, secrets } = await rotatingSource({}, slow)
  const savedAtRead: (string | null)[] = []
  onApiRequest = async () => {
    savedAtRead.push(await secrets.get('rotating', 'refresh_token'))
  }

  expect((await engine.sync(owner, 'rotating')).status).toBe('succeeded')

  expect(savedAtRead).toEqual(['refresh-2'])
})

test("a rotated refresh token stays saved when the run's connector is killed right after rotating it", async () => {
  const memory = memorySecrets()
  const killing: SecretStore = {
    ...memory,
    set: async (scope, key, value) => {
      if (value === 'refresh-2') {
        const pids = connectorProcesses()
        for (const pid of pids) process.kill(pid, 'SIGKILL')
        await until(() => connectorProcesses().every((pid) => !pids.includes(pid)), Boolean)
      }
      await memory.set(scope, key, value)
    },
  }
  const { engine, secrets } = await rotatingSource({}, killing)

  const first = await engine.sync(owner, 'rotating')

  expect(first.status).toBe('failed')
  expect(first.error).toContain('The connector process exited unexpectedly (signal SIGKILL)')
  expect(await secrets.get('rotating', 'refresh_token')).toBe('refresh-2')
  const next = await engine.sync(owner, 'rotating')
  expect(next.status).toBe('succeeded')
})

function connectorProcesses() {
  const listed = Bun.spawnSync(['pgrep', '-P', String(process.pid)]).stdout.toString()
  return listed
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map(Number)
}

test('an access token the API quotes back is masked in the error, the run and the log', async () => {
  const { engine, lines } = await rotatingSource({ fail: '1' })

  const outcome = await engine.sync(owner, 'rotating')

  expect(outcome.status).toBe('failed')
  expect(outcome.error).toContain('token *** lacks a scope')
  const stored = metaOf(engine).syncRuns.latestRuns()
  const trace = metaOf(engine).syncRuns.trace('rotating')
  for (const text of [
    outcome.error!,
    JSON.stringify(stored),
    JSON.stringify(trace),
    ...lines.map((l) => l.message),
  ]) {
    expect(text).not.toContain('access-token-1')
  }
})
