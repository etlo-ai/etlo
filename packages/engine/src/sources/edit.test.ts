import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { ALL_OPTIONS } from '@etlo/connector-sdk'
import { cleanup, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'

const TOKEN = 'ghp-SECRET-TOKEN-1'
const RENEWED = 'ghp-RENEWED-TOKEN-2'
const OTHER = 'ghp-OTHER-TOKEN-3'

const accounts: Record<string, { id: number; login: string }> = {
  [TOKEN]: { id: 583231, login: 'acme' },
  [RENEWED]: { id: 583231, login: 'acme' },
  [OTHER]: { id: 99, login: 'globex' },
}

let api: ReturnType<typeof Bun.serve>
const tokensSeen: string[] = []
const expired = new Set<string>()
let accessible: string[] = ['acme/api', 'acme/web']
let listing: 'ok' | 'gone' = 'ok'
beforeAll(() => {
  api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      const token = request.headers.get('authorization')?.replace('Bearer ', '') ?? ''
      tokensSeen.push(token)
      const account = expired.has(token) ? undefined : accounts[token]
      if (!account) return new Response(`bad credentials: ${token}`, { status: 401 })
      if (url.pathname === '/user') return Response.json(account)
      if (url.pathname === '/user/repos') {
        if (listing === 'gone') return new Response(`no listing for Bearer ${token}`, { status: 404 })
        return Response.json(accessible.map((full_name, i) => ({ id: i + 1, full_name })))
      }
      if (url.pathname.endsWith('/issues')) return Response.json([{ number: 1 }])
      return new Response('not found', { status: 404 })
    },
  })
})
afterAll(() => api.stop(true))
afterEach(() => {
  tokensSeen.length = 0
  expired.clear()
  return cleanup()
})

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
      schema: { type: 'object', properties: { full_name: { type: 'string' } } },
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

async function codeSource() {
  const engine = await openTestEngine({ allowPrivateNetwork: true, blank: true })
  await engine.saveConnector(owner, spec())
  const input = { name: 'Code', connector: 'code', config: { token: TOKEN, repositories: ALL_OPTIONS } }
  await engine.createSource(owner, input)
  await engine.sync(owner, 'code')
  tokensSeen.length = 0
  return engine
}

test("a source's settings say which secrets are saved, never their values", async () => {
  const engine = await codeSource()
  const settings = await engine.sourceSettings(owner, 'code')
  expect(settings).toEqual({
    config: { repositories: ALL_OPTIONS },
    credentials: { token: true },
    streams: expect.any(Array),
    toApprove: { scriptHosts: [], posts: [] },
  })
})

test("a source's selection can be changed, and its token is kept and never returned", async () => {
  const engine = await codeSource()
  const edited = await engine.editSource(owner, 'code', { config: { repositories: ['acme/api'] } })
  expect(edited.result.config).toEqual({ repositories: ['acme/api'] })
  expect(JSON.stringify(edited)).not.toContain(TOKEN)
  expect((await workspaceOf(engine).source('code'))?.config).toEqual({ repositories: ['acme/api'] })
  expect((await engine.sync(owner, 'code')).status).toBe('succeeded')
  expect(tokensSeen.every((token) => token === TOKEN)).toBe(true)
})

test('a selection is narrowed while the token has expired, with nothing sent to check it', async () => {
  const engine = await codeSource()
  expired.add(TOKEN)
  const edited = await engine.editSource(owner, 'code', { config: { repositories: ['acme/api'] } })
  expect(edited.result.config).toEqual({ repositories: ['acme/api'] })
  expect(edited.result.account).toEqual({ id: '583231', label: 'acme' })
  expect(tokensSeen).toEqual([])
})

test("a saved source's options and account load with its stored token, which the answers don't hold", async () => {
  const engine = await codeSource()
  const draft = { connector: 'code', config: {}, source: 'code' }
  const options = await engine.fieldOptions(owner, { ...draft, field: 'repositories' })
  expect(options).toEqual({
    status: 'loaded',
    options: [
      { value: 'acme/api', label: 'acme/api' },
      { value: 'acme/web', label: 'acme/web' },
    ],
    complete: true,
  })
  const account = await engine.sourceAccount(owner, { ...draft, config: { token: OTHER } })
  expect(account).toEqual({ status: 'loaded', account: { id: '99', label: 'globex' } })
  expect(JSON.stringify([options, account])).not.toContain(TOKEN)
  expect(tokensSeen).toEqual([TOKEN, OTHER])
})

test('a token for another account is refused, and the source keeps its token', async () => {
  const engine = await codeSource()
  const refused = engine.editSource(owner, 'code', { config: { token: OTHER } })
  await expect(refused).rejects.toThrow('This token belongs to a different account (globex)')
  tokensSeen.length = 0
  expect((await engine.sync(owner, 'code')).status).toBe('succeeded')
  expect(tokensSeen.every((token) => token === TOKEN)).toBe(true)
})

test("a renewed token for the source's account replaces the saved one", async () => {
  const engine = await codeSource()
  const edited = await engine.editSource(owner, 'code', { config: { token: RENEWED } })
  expect(edited.result.account).toEqual({ id: '583231', label: 'acme' })
  expect(JSON.stringify(edited)).not.toContain(RENEWED)
  tokensSeen.length = 0
  expect((await engine.sync(owner, 'code')).status).toBe('succeeded')
  expect(tokensSeen.length).toBeGreaterThan(0)
  expect(tokensSeen.every((token) => token === RENEWED)).toBe(true)
})

describe('source account discovery', () => {
  const accountSpec = (withAccount = true) => ({
    id: 'code',
    name: 'Code',
    hosts: ['127.0.0.1'],
    baseUrl: `http://127.0.0.1:${api.port}`,
    config: [
      { key: 'token', label: 'Token', type: 'secret', required: true },
      { key: 'repositories', label: 'Repositories', type: 'list', required: true },
    ],
    auth: { type: 'bearer', token: '{{ secrets.token }}' },
    ...(withAccount
      ? { account: { stream: 'viewer', id: '{{ record.id }}', label: '{{ record.login }}' } }
      : {}),
    streams: [
      ...(withAccount
        ? [
            {
              name: 'viewer',
              hidden: true,
              single: true,
              path: '/user',
              schema: { type: 'object', properties: { id: { type: 'integer' }, login: { type: 'string' } } },
            },
          ]
        : []),
      {
        name: 'issue',
        path: '/repos/{{ partition.repository }}/issues',
        partition: { type: 'list', name: 'repository', config: 'repositories' },
        primaryKey: ['number'],
        schema: { type: 'object', properties: { number: { type: 'integer' } } },
      },
    ],
  })

  async function accountEngine(connector = accountSpec()) {
    const engine = await openTestEngine({ allowPrivateNetwork: true, blank: true })
    const saved = await engine.saveConnector(owner, connector)
    expect(saved.result).toMatchObject({ saved: true })
    const read = (token: string) => engine.sourceAccount(owner, { connector: 'code', config: { token } })
    return { engine, read }
  }

  const sourceInput = (token: string) => ({
    name: 'Code',
    connector: 'code',
    config: { token, repositories: ['acme/api'] },
  })

  test("a draft's account is read from the API, and the answer holds no secret", async () => {
    const { read } = await accountEngine()
    const loaded = await read(TOKEN)
    expect(loaded).toEqual({ status: 'loaded', account: { id: '583231', label: 'acme' } })
    expect(JSON.stringify(loaded)).not.toContain(TOKEN)
  })

  test('a refused credential is a credential error, without the token the API echoed', async () => {
    const { read } = await accountEngine()
    const wrong = 'ghp-WRONG-TOKEN-2'
    const loaded = await read(wrong)
    expect(loaded).toMatchObject({ status: 'refused' })
    if (loaded.status !== 'refused') return
    expect(loaded.message).toContain('401')
    expect(loaded.message).not.toContain(wrong)
  })

  test("a new source's check reads the account, and the source stores its id and label", async () => {
    const { engine } = await accountEngine()
    await engine.createSource(owner, sourceInput(TOKEN))
    const source = await workspaceOf(engine).source('code')
    expect(source?.account).toEqual({ id: '583231', label: 'acme' })
    expect(JSON.stringify(source)).not.toContain(TOKEN)
  })

  test('a credential the account read refuses adds no source', async () => {
    const { engine } = await accountEngine()
    const wrong = 'ghp-WRONG-TOKEN-2'
    await expect(engine.createSource(owner, sourceInput(wrong))).rejects.toThrow('401')
    expect(await workspaceOf(engine).source('code')).toBeUndefined()
  })

  test('a connector without an account adds a source without one, and has no account to read', async () => {
    const { engine, read } = await accountEngine(accountSpec(false))
    await engine.createSource(owner, sourceInput(TOKEN))
    const source = await workspaceOf(engine).source('code')
    expect(source).toBeDefined()
    expect(source).not.toHaveProperty('account')
    await expect(read(TOKEN)).rejects.toThrow('declares no account')
  })
})

describe('source field options', () => {
  beforeEach(() => {
    accessible = ['acme/api', 'acme/web']
    listing = 'ok'
  })

  const withStatic = {
    values: [{ value: 'acme/handbook', label: 'The handbook' }],
    stream: 'accessible_repository',
    value: '{{ record.full_name }}',
  }

  const optionsSpec = (options: object = withStatic) => ({
    id: 'code',
    name: 'Code',
    hosts: ['127.0.0.1'],
    baseUrl: `http://127.0.0.1:${api.port}`,
    config: [
      { key: 'token', label: 'Token', type: 'secret', required: true },
      { key: 'repositories', label: 'Repositories', type: 'list', required: true, options },
    ],
    auth: { type: 'bearer', token: '{{ secrets.token }}' },
    streams: [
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

  async function optionsEngine(connector = optionsSpec()) {
    const engine = await openTestEngine({ allowPrivateNetwork: true, blank: true })
    const saved = await engine.saveConnector(owner, connector)
    expect(saved.result).toMatchObject({ saved: true })
    const load = (token: string) =>
      engine.fieldOptions(owner, { connector: 'code', config: { token }, field: 'repositories' })
    return { engine, load }
  }

  test("a draft's options are the static values, then the option stream's, and the answer holds no secret", async () => {
    const { load } = await optionsEngine()
    const loaded = await load(TOKEN)
    expect(loaded).toEqual({
      status: 'loaded',
      options: [
        { value: 'acme/handbook', label: 'The handbook' },
        { value: 'acme/api', label: 'acme/api' },
        { value: 'acme/web', label: 'acme/web' },
      ],
      complete: true,
    })
    expect(JSON.stringify(loaded)).not.toContain(TOKEN)
  })

  test("a connector's test settings load options with the saved token when the form has no new one", async () => {
    const { engine } = await optionsEngine()
    await engine.saveConnectorTestSettings(owner, 'code', { secrets: { token: TOKEN } })
    const loaded = await engine.fieldOptions(owner, { connector: 'code', config: {}, field: 'repositories' })
    expect(loaded).toMatchObject({ status: 'loaded', complete: true })
    expect(JSON.stringify(loaded)).not.toContain(TOKEN)
  })

  test('a single option comes back as the only one', async () => {
    const { load } = await optionsEngine(
      optionsSpec({ stream: 'accessible_repository', value: '{{ record.full_name }}' }),
    )
    accessible = ['acme/api']
    const loaded = await load(TOKEN)
    expect(loaded).toEqual({
      status: 'loaded',
      options: [{ value: 'acme/api', label: 'acme/api' }],
      complete: true,
    })
  })

  test('the list is cut at about 1,000 options and says so', async () => {
    const { load } = await optionsEngine()
    accessible = Array.from({ length: 1_500 }, (_, i) => `acme/repo-${i}`)
    const loaded = await load(TOKEN)
    expect(loaded.status).toBe('loaded')
    if (loaded.status !== 'loaded') return
    expect(loaded.options).toHaveLength(1_000)
    expect(loaded.complete).toBe(false)
  })

  test('a refused credential is a credential error with the HTTP status, without the token the API echoed', async () => {
    const { load } = await optionsEngine()
    const wrong = 'ghp-WRONG-TOKEN-2'
    const loaded = await load(wrong)
    expect(loaded).toMatchObject({ status: 'refused', httpStatus: 401 })
    if (loaded.status !== 'refused') return
    expect(loaded.message).toContain('401')
    expect(loaded.message).not.toContain(wrong)
  })

  test('any other failure is a load error, without the token', async () => {
    const { load } = await optionsEngine()
    listing = 'gone'
    const loaded = await load(TOKEN)
    expect(loaded).toMatchObject({ status: 'failed' })
    if (loaded.status !== 'failed') return
    expect(loaded.message).toContain('404')
    expect(loaded.message).not.toContain(TOKEN)
  })
})
