import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cleanup,
  onCleanup,
  openTestEngine,
  owner,
  serveTestEngine,
  workspaceOf,
} from '../testing/harness.ts'
import { noSignInTurns } from './sign-ins/fakes.ts'
import { memorySecrets } from '../testing/memory-secrets.ts'
import { generateText } from 'ai'
import { AgentModelCatalog, languageModel, openaiModelLabel } from './providers.ts'

afterEach(() => {
  setSystemTime()
  return cleanup()
})

beforeEach(() => {
  for (const name of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']) {
    const saved = process.env[name]
    delete process.env[name]
    onCleanup(() => {
      if (saved !== undefined) process.env[name] = saved
    })
  }
})

interface Recorded {
  url: URL
  headers: Headers
}

function fakeProviders(respond: (url: URL) => Response | Promise<Response>) {
  const real = globalThis.fetch
  const requests: Recorded[] = []
  globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.hostname === '127.0.0.1') return real(input, init)
    requests.push({ url, headers: new Headers(init?.headers) })
    return respond(url)
  }) as typeof fetch
  onCleanup(() => (globalThis.fetch = real))
  return requests
}

const openaiList = {
  object: 'list',
  data: [
    { id: 'gpt-6-luna', object: 'model', created: 1_780_000_000, owned_by: 'system' },
    { id: 'text-embedding-3-large', object: 'model', created: 1_790_000_000, owned_by: 'system' },
    { id: 'gpt-6.1-sol', object: 'model', created: 1_790_000_000, owned_by: 'system' },
    { id: 'gpt-6.1-sol-2026-09-01', object: 'model', created: 1_790_000_001, owned_by: 'system' },
    { id: 'tts-1-hd', object: 'model', created: 1_700_000_000, owned_by: 'system' },
    { id: 'whisper-1', object: 'model', created: 1_700_000_000, owned_by: 'system' },
    { id: 'dall-e-3', object: 'model', created: 1_700_000_000, owned_by: 'system' },
    { id: 'gpt-image-2', object: 'model', created: 1_785_000_000, owned_by: 'system' },
    { id: 'omni-moderation-latest', object: 'model', created: 1_700_000_000, owned_by: 'system' },
    { id: 'gpt-realtime', object: 'model', created: 1_786_000_000, owned_by: 'system' },
    { id: 'gpt-4o-audio-preview', object: 'model', created: 1_720_000_000, owned_by: 'system' },
    { id: 'gpt-4o-mini-transcribe', object: 'model', created: 1_740_000_000, owned_by: 'system' },
    { id: 'gpt-3.5-turbo', object: 'model', created: 1_680_000_000, owned_by: 'system' },
    { id: 'gpt-4-turbo', object: 'model', created: 1_710_000_000, owned_by: 'system' },
    { id: 'babbage-002', object: 'model', created: 1_690_000_000, owned_by: 'system' },
    { id: 'o3', object: 'model', created: 1_744_000_000, owned_by: 'system' },
    { id: 'gpt-5.4-mini-2026-03-17', object: 'model', created: 1_773_000_000, owned_by: 'system' },
    { id: 'gpt-4.1', object: 'model', created: 1_744_000_000, owned_by: 'system' },
  ],
}

test('lists OpenAI models the agent can use, newest first', async () => {
  const engine = await openTestEngine()
  await engine.updateAgentSettings(owner, { provider: 'openai', apiKey: 'sk-test' })
  const requests = fakeProviders(() => Response.json(openaiList))

  const list = await engine.agentModels(owner)
  expect(list.provider).toBe('openai')
  expect(list.source).toBe('provider')
  expect(list.error).toBeUndefined()
  expect(list.models.map((m) => m.id)).toEqual([
    'gpt-6.1-sol',
    'gpt-6-luna',
    'gpt-5.4-mini-2026-03-17',
    'o3',
    'gpt-4.1',
  ])
  expect(list.models[0]).toEqual({
    id: 'gpt-6.1-sol',
    label: 'GPT-6.1 Sol',
    createdAt: new Date(1_790_000_000_000).toISOString(),
  })

  expect(requests).toHaveLength(1)
  expect(requests[0]!.url.href).toBe('https://api.openai.com/v1/models')
  expect(requests[0]!.headers.get('authorization')).toBe('Bearer sk-test')
})

test('OpenAI model ids get the names ChatGPT shows', () => {
  expect(openaiModelLabel('gpt-6.1-sol')).toBe('GPT-6.1 Sol')
  expect(openaiModelLabel('gpt-4.1')).toBe('GPT-4.1')
  expect(openaiModelLabel('gpt-5.4-mini-2026-03-17')).toBe('GPT-5.4 Mini (2026-03-17)')
  expect(openaiModelLabel('o3')).toBe('o3')
  expect(openaiModelLabel('o4-mini')).toBe('o4 Mini')
})

test('lists Anthropic models with their names, across pages', async () => {
  const engine = await openTestEngine()
  await engine.updateAgentSettings(owner, { apiKey: 'sk-ant-test' })
  const requests = fakeProviders((url) =>
    url.searchParams.get('after_id')
      ? Response.json({
          data: [
            {
              type: 'model',
              id: 'claude-haiku-5-5',
              display_name: 'Claude Haiku 5.5',
              created_at: '2026-08-01T00:00:00Z',
            },
          ],
          has_more: false,
          first_id: 'claude-haiku-5-5',
          last_id: 'claude-haiku-5-5',
        })
      : Response.json({
          data: [
            {
              type: 'model',
              id: 'claude-opus-5-5',
              display_name: 'Claude Opus 5.5',
              created_at: '2026-09-01T00:00:00Z',
            },
            {
              type: 'model',
              id: 'claude-fable-5-1',
              display_name: 'Claude Fable 5.1',
              created_at: '2026-09-15T00:00:00Z',
            },
          ],
          has_more: true,
          first_id: 'claude-opus-5-5',
          last_id: 'claude-fable-5-1',
        }),
  )

  const list = await engine.agentModels(owner, 'anthropic')
  expect(list.source).toBe('provider')
  expect(list.models).toEqual([
    { id: 'claude-fable-5-1', label: 'Claude Fable 5.1', createdAt: '2026-09-15T00:00:00Z' },
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', createdAt: '2026-09-01T00:00:00Z' },
    { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', createdAt: '2026-08-01T00:00:00Z' },
  ])

  expect(requests.map((r) => r.url.search)).toEqual(['?limit=1000', '?limit=1000&after_id=claude-fable-5-1'])
  expect(requests[0]!.headers.get('x-api-key')).toBe('sk-ant-test')
  expect(requests[0]!.headers.get('anthropic-version')).toBe('2023-06-01')
})

test('without a key, the built-in list is used and nothing is fetched', async () => {
  const engine = await openTestEngine()
  const requests = fakeProviders(() => Response.json({ data: [] }))

  const anthropic = await engine.agentModels(owner)
  expect(anthropic).toEqual({
    provider: 'anthropic',
    source: 'default',
    models: [
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
      { id: 'claude-fable-5-1', label: 'Claude Fable 5.1' },
    ],
  })
  const openai = await engine.agentModels(owner, 'openai')
  expect(openai.source).toBe('default')
  expect(openai.models[0]!.id).toBe('gpt-6.1-sol')
  expect(requests).toHaveLength(0)

  await expect(engine.agentModels(owner, 'mystery')).rejects.toThrow('Unknown provider')
})

test('a failed request falls back to the built-in list, and is tried again next time', async () => {
  const engine = await openTestEngine()
  await engine.updateAgentSettings(owner, { provider: 'openai', apiKey: 'sk-bad' })
  let fail = true
  const requests = fakeProviders(() =>
    fail
      ? Response.json(
          { error: { message: 'Incorrect API key provided', type: 'invalid_request_error' } },
          { status: 401 },
        )
      : Response.json(openaiList),
  )

  const failed = await engine.agentModels(owner)
  expect(failed).toMatchObject({ provider: 'openai', source: 'default', error: 'Incorrect API key provided' })
  expect(failed.models.map((m) => m.id)).toEqual(['gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-astra', 'gpt-6-luna'])

  fail = false
  const recovered = await engine.agentModels(owner)
  expect(recovered.source).toBe('provider')
  expect(requests).toHaveLength(2)
})

test('a network error or an empty list also falls back', async () => {
  const engine = await openTestEngine()
  await engine.updateAgentSettings(owner, { apiKey: 'sk-ant-test' })
  let mode: 'offline' | 'empty' = 'offline'
  fakeProviders(() => {
    if (mode === 'offline') throw new TypeError('Unable to connect')
    return Response.json({ data: [], has_more: false })
  })

  expect(await engine.agentModels(owner)).toMatchObject({ source: 'default', error: 'Unable to connect' })
  mode = 'empty'
  expect(await engine.agentModels(owner)).toMatchObject({
    source: 'default',
    error: 'The provider listed no models',
  })
})

test('lists are cached per provider and key for a few minutes', async () => {
  const engine = await openTestEngine()
  await engine.updateAgentSettings(owner, { provider: 'openai', apiKey: 'sk-one' })
  const requests = fakeProviders(() => Response.json(openaiList))
  const start = new Date('2026-10-01T12:00:00Z')
  setSystemTime(start)

  await engine.agentModels(owner)
  await engine.agentModels(owner, 'openai')
  expect(requests).toHaveLength(1)

  await engine.updateAgentSettings(owner, { apiKey: 'sk-two' })
  await engine.agentModels(owner)
  expect(requests.map((r) => r.headers.get('authorization'))).toEqual(['Bearer sk-one', 'Bearer sk-two'])

  setSystemTime(new Date(start.getTime() + 4 * 60_000))
  await engine.agentModels(owner)
  expect(requests).toHaveLength(2)

  setSystemTime(new Date(start.getTime() + 6 * 60_000))
  await engine.agentModels(owner)
  expect(requests).toHaveLength(3)
})

test('a cached list is kept under a hash of the API key, never the key itself', async () => {
  fakeProviders(() => Response.json(openaiList))
  const catalog = new AgentModelCatalog()

  await catalog.list('openai', { type: 'apiKey', apiKey: 'sk-kept-out' })

  const keys = [...catalog['cache'].keys()]
  expect(keys).toHaveLength(1)
  expect(keys[0]).not.toContain('sk-kept-out')
})

test('GET /api/settings/models returns the list for a provider', async () => {
  const engine = await openTestEngine()
  await engine.updateAgentSettings(owner, { provider: 'openai', apiKey: 'sk-test' })
  fakeProviders(() => Response.json(openaiList))
  const server = serveTestEngine(engine)
  const get = (path: string) =>
    fetch(`http://127.0.0.1:${server.port}${path}`, { headers: { authorization: 'Bearer t' } })

  let response = await get('/api/settings/models?provider=openai')
  expect(response.status).toBe(200)
  expect(((await response.json()) as { models: { id: string }[] }).models[0]!.id).toBe('gpt-6.1-sol')

  response = await get('/api/settings/models?provider=anthropic')
  expect(await response.json()).toMatchObject({ provider: 'anthropic', source: 'default' })

  response = await get('/api/settings/other')
  expect(response.status).toBe(404)
})

async function localEngine() {
  const dir = await mkdtemp(join(tmpdir(), 'etlo-cli-'))
  onCleanup(() => rm(dir, { recursive: true, force: true }))
  return openTestEngine({ cli: { dir, manifest: {}, codexHome: join(dir, 'codex'), ...noSignInTurns(dir) } })
}

test('agent settings from before sign-ins read as an API key', async () => {
  const engine = await localEngine()
  await writeFile(
    join(workspaceOf(engine).root, 'settings.json'),
    JSON.stringify({ agentProvider: 'openai', agentModel: 'gpt-6-luna' }),
  )

  expect(await engine.agentSettings(owner)).toMatchObject({
    runsOn: 'apiKey',
    provider: 'openai',
    model: 'gpt-6-luna',
  })
})

test('switching to a sign-in and back keeps the saved API key and its provider', async () => {
  const engine = await localEngine()
  await engine.updateAgentSettings(owner, { provider: 'openai', apiKey: 'sk-saved' })

  const onClaude = await engine.updateAgentSettings(owner, { runsOn: 'claude' })
  expect(onClaude).toMatchObject({ runsOn: 'claude', provider: 'anthropic', model: 'claude-opus-5-5' })

  const back = await engine.updateAgentSettings(owner, { runsOn: 'apiKey' })
  expect(back).toMatchObject({ runsOn: 'apiKey', provider: 'openai', model: 'gpt-6.1-sol', hasApiKey: true })
})

test('a served engine reads a saved sign-in as an API key and refuses to switch to one', async () => {
  const engine = await openTestEngine()
  await writeFile(join(workspaceOf(engine).root, 'settings.json'), JSON.stringify({ agentSignIn: 'claude' }))

  expect((await engine.agentSettings(owner)).runsOn).toBe('apiKey')
  await expect(engine.updateAgentSettings(owner, { runsOn: 'chatgpt' })).rejects.toThrow(
    'use an API key here',
  )
})

test("a turn's language model is the saved provider's model on its key, the built-in default when none is saved", async () => {
  const secrets = memorySecrets()
  await secrets.set('_app', 'openaiApiKey', 'sk-saved')

  const saved = await languageModel(secrets, { provider: 'openai', model: 'gpt-6-luna' })
  const unsaved = await languageModel(secrets, { provider: 'openai' })

  expect(saved).toMatchObject({ modelId: 'gpt-6-luna' })
  expect(unsaved).toMatchObject({ modelId: 'gpt-6.1-sol' })
  await expect(languageModel(secrets, { provider: 'anthropic' })).rejects.toThrow(
    'Add an Anthropic API key to use the agent',
  )
})

test('a model call whose connection fails is sent again instead of ending the turn', async () => {
  const secrets = memorySecrets()
  await secrets.set('_app', 'anthropicApiKey', 'sk-saved')
  let calls = 0
  fakeProviders(() => {
    if (++calls === 1) {
      const handshake = 'EPROTO: The TLS handshake failed. Does the server speak TLS on this port?'
      throw Object.assign(new TypeError(handshake), { code: 'EPROTO' })
    }
    return Response.json({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5-5',
      content: [{ type: 'text', text: 'Hello' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    })
  })

  const model = await languageModel(secrets, { provider: 'anthropic' })
  const realSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, _ms?: number, ...args: unknown[]) =>
    realSetTimeout(fn, 0, ...args)) as unknown as typeof setTimeout
  try {
    const { text } = await generateText({ model, prompt: 'Hi' })
    expect(text).toBe('Hello')
    expect(calls).toBe(2)
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
})
