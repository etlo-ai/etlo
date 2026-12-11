import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { type LanguageModel, simulateReadableStream } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import type { Authenticator, Principal } from '../auth/principal.ts'
import type { EngineOptions } from '../engine.ts'
import { oneRowConnector } from '../testing/sync-reset.ts'
import { API_CALL_HEADER } from './server.ts'
import { openStaticSite } from './static.ts'
import {
  anyoneAs,
  cleanup,
  inProcess,
  member,
  metaOf,
  onCleanup,
  onceForAllTests,
  openTestAccounts,
  openTestEngine,
  owner,
  recordingLogger,
  serveTestEngine,
  serveTestWorkspaces,
  temporaryFolder,
  until,
  workspaceOf,
} from '../testing/harness.ts'

afterEach(cleanup)

const authorized = { headers: { authorization: 'Bearer t' } }
const jsonHeaders = { authorization: 'Bearer t', 'content-type': 'application/json' }

async function twoWorkspaces() {
  const a = await openTestEngine()
  const b = await openTestEngine()
  await b.saveModel(owner, 'only_b', 'select 1 as x')
  const server = serveTestWorkspaces({
    engines: new Map([
      ['a', a],
      ['b', b],
    ]),
    defaultId: 'a',
  })
  const base = `http://127.0.0.1:${server.port}`
  const schema = async (path: string) => {
    const response = await fetch(`${base}${path}`, authorized)
    return { status: response.status, tables: Object.keys((await response.json()) as object) }
  }
  return { a, b, base, schema }
}

const sharedEngine = onceForAllTests(() => openTestEngine())
const sharedWorkspaces = onceForAllTests(twoWorkspaces)

describe('several workspaces', () => {
  test('each answers under /w/<id>/, the default one at /api too', async () => {
    const { schema } = await sharedWorkspaces()
    expect((await schema('/api/schema')).tables).not.toContain('models.only_b')
    expect((await schema('/w/a/api/schema')).tables).not.toContain('models.only_b')
    expect((await schema('/w/b/api/schema')).tables).toContain('models.only_b')
  })

  test('an unknown or malformed workspace id is 404 and never reaches the authenticator', async () => {
    const { base } = await sharedWorkspaces()
    for (const path of ['/w/c/api/schema', '/w/Bad-Id/api/schema', '/w//api/schema', '/w/main/api/schema']) {
      const response = await fetch(`${base}${path}`)
      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({ error: 'Unknown workspace' })
    }
    expect((await fetch(`${base}/api/schema`)).status).toBe(401)
  })

  test('ids are decoded inside a workspace path too', async () => {
    const { base } = await sharedWorkspaces()
    const response = await fetch(`${base}/w/b/api/connectors/a%20b`, authorized)
    expect(response.status).toBe(400)
    expect(((await response.json()) as { error: string }).error).toContain('a b')
  })

  test('the default workspace must be one of the served ones', async () => {
    const a = await sharedEngine()
    expect(() => serveTestWorkspaces({ engines: new Map([['a', a]]), defaultId: 'b' })).toThrow(
      'default workspace "b"',
    )
  })
})

describe('POST /api/tick', () => {
  test('runs one scheduler pass and answers with the sources it started', async () => {
    const release = Promise.withResolvers<void>()
    const engine = await openTestEngine(inProcess([oneRowConnector('fast', 'items', release.promise)]))
    await workspaceOf(engine).saveSource({
      id: 'fast',
      name: 'Fast',
      connector: 'fast',
      config: {},
      schedule: { everyMinutes: 60 },
    })
    const server = serveTestEngine(engine)
    const tick = (prefix = '') =>
      fetch(`http://127.0.0.1:${server.port}${prefix}/api/tick`, { method: 'POST', ...authorized })

    const first = await tick()
    expect([first.status, await first.json()]).toEqual([200, { started: ['fast'] }])
    expect(engine.isSyncing(owner, 'fast')).toBe(true)
    const second = await tick('/w/local')
    expect(await second.json()).toEqual({ started: [] })
    release.resolve()
    expect((await engine.sync(owner, 'fast')).status).toBe('succeeded')
  })

  test('is admin work', async () => {
    const engine = await sharedEngine()
    const server = serveTestEngine(engine, 't', anyoneAs(member))
    const response = await fetch(`http://127.0.0.1:${server.port}/api/tick`, {
      method: 'POST',
      ...authorized,
    })
    expect(response.status).toBe(403)
    expect(engine.isSyncing(owner, 'demo')).toBe(false)
  })
})

describe('cross-origin calls', () => {
  test('are answered only under --dev, whatever the bind address', async () => {
    const engine = await sharedEngine()
    const preflight = async (port: number | undefined) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/overview`, {
        method: 'OPTIONS',
        headers: { origin: 'http://localhost:5173' },
      })
      return response.headers.get('access-control-allow-origin')
    }
    const workspaces = { engines: new Map([['local', engine]]), defaultId: 'local' }
    expect(await preflight(serveTestWorkspaces(workspaces).port)).toBeNull()
    expect(await preflight(serveTestWorkspaces(workspaces, { dev: true }).port)).toBe('http://localhost:5173')
    expect(await preflight(serveTestWorkspaces(workspaces, { host: '0.0.0.0' }).port)).toBeNull()
    expect(await preflight(serveTestWorkspaces(workspaces, { host: '0.0.0.0', dev: true }).port)).toBe(
      'http://localhost:5173',
    )
  })

  test("can carry the UI's own call header only from the dev server under --dev, so another site can't send it", async () => {
    const engine = await sharedEngine()
    const workspaces = { engines: new Map([['local', engine]]), defaultId: 'local' }
    const allowsCallHeader = async (port: number | undefined, origin: string) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/overview`, {
        method: 'OPTIONS',
        headers: {
          origin,
          'access-control-request-method': 'GET',
          'access-control-request-headers': API_CALL_HEADER,
        },
      })
      expect(response.status).toBe(204)
      return (response.headers.get('access-control-allow-headers') ?? '')
        .split(', ')
        .includes(API_CALL_HEADER)
    }
    const served = serveTestWorkspaces(workspaces).port
    const dev = serveTestWorkspaces(workspaces, { dev: true }).port
    for (const [port, origin, allowed] of [
      [served, 'http://localhost:5173', false],
      [served, 'https://elsewhere.example', false],
      [dev, 'https://elsewhere.example', false],
      [dev, 'http://elsewhere.example', false],
      [dev, 'https://localhost:5173', false],
      [dev, 'not-a-url', false],
      [dev, 'http://localhost:5173', true],
      [dev, 'http://127.0.0.1:5173', true],
    ] as const) {
      expect(await allowsCallHeader(port, origin)).toBe(allowed)
    }
  })
})

describe('the event stream', () => {
  async function eventsAt(port: number | undefined) {
    const response = await fetch(`http://127.0.0.1:${port}/api/events`, authorized)
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    onCleanup(() => reader.cancel())
    return async function heardUntil(text: string) {
      let heard = ''
      while (!heard.includes(text)) {
        const { done, value } = await reader.read()
        if (done) break
        heard += value
      }
      return heard
    }
  }

  test('says it connected before it names the agent turn already running', async () => {
    const engine = await openTestEngine()
    const server = serveTestEngine(engine)
    await engine.beginAgentTurn(owner, 'held')
    onCleanup(() => engine.endAgentTurn(owner, 'held', 'Held the lock'))

    const heardUntil = await eventsAt(server.port)
    const heard = await heardUntil('agent-turn')
    expect(heard).toStartWith(': connected\n\n')
    expect(heard).toContain('"type":"agent-turn","status":"started"')
  })

  test('stays open when the authenticator fails on a member-list change: a busy auth database says nothing about membership', async () => {
    const accounts = await openTestAccounts()
    let failing = false
    const busy: Authenticator = {
      async authenticate(request) {
        if (failing) throw new Error('database is locked')
        return request.headers.get('authorization') ? owner : null
      },
    }
    const engine = await sharedEngine()
    const server = serveTestWorkspaces(
      { engines: new Map([['local', engine]]), defaultId: 'local' },
      { authenticator: busy, accounts },
    )
    const heardUntil = await eventsAt(server.port)
    expect(await heardUntil(': connected')).toContain(': connected')

    failing = true
    accounts.members.announce()
    expect(await heardUntil('members-changed')).toContain('members-changed')
    accounts.members.announce()
    expect(await heardUntil('members-changed')).toContain('members-changed')
  })

  test('stays open when the authenticator fails on a ping', async () => {
    let failing = false
    const busy: Authenticator = {
      async authenticate(request) {
        if (failing) throw new Error('database is locked')
        return request.headers.get('authorization') ? owner : null
      },
    }
    const engine = await sharedEngine()
    const server = serveTestWorkspaces(
      { engines: new Map([['local', engine]]), defaultId: 'local' },
      { authenticator: busy, pingEveryMs: 20 },
    )
    const heardUntil = await eventsAt(server.port)
    expect(await heardUntil(': connected')).toContain(': connected')

    failing = true
    for (let ping = 0; ping < 3; ping++) expect(await heardUntil(': ping')).toContain(': ping')
  })
})

function okModel() {
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 1, text: 1, reasoning: undefined },
  }
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: 'stream-start' as const, warnings: [] },
          { type: 'text-start' as const, id: 't' },
          { type: 'text-delta' as const, id: 't', delta: 'ok' },
          { type: 'text-end' as const, id: 't' },
          { type: 'finish' as const, finishReason: { unified: 'stop' as const, raw: undefined }, usage },
        ],
      }),
    }),
  })
}

const unusableModel = {
  specificationVersion: 'v1',
  provider: 'test',
  modelId: 'old',
} as unknown as LanguageModel

async function chatServer(model: LanguageModel = okModel()) {
  const engine = await openTestEngine({ languageModel: async () => model })
  const server = serveTestEngine(engine)
  const chat = (body: unknown) =>
    fetch(`http://127.0.0.1:${server.port}/api/chat`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(body),
    })
  return { engine, server, chat }
}

const hello = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }

describe('the chat route', () => {
  test('a body that fails validation is a 400 that never took the turn lock, which commits hand edits', async () => {
    const { engine, chat } = await chatServer()
    await workspaceOf(engine).saveSource({ id: 'extra', name: 'Extra', connector: 'csv', config: {} })
    const bad = [
      { messages: 'nope' },
      { messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text' }] }] },
      { messages: [{ id: 'u1', role: 'user', parts: [{ type: 'bogus' }] }] },
      { messages: [hello, { id: 't1', role: 'tool', parts: [{ type: 'text', text: 'x' }] }] },
      {
        messages: [
          hello,
          {
            id: 'a1',
            role: 'assistant',
            parts: [
              {
                type: 'tool-run_query',
                toolCallId: 'c1',
                state: 'output-available',
                input: 'bogus',
                output: {},
              },
            ],
          },
        ],
      },
    ]
    for (const body of bad) {
      const response = await chat(body)
      expect(response.status).toBe(400)
      expect(((await response.json()) as { error: string }).error).toMatch(/messages/)
      expect(engine['turns'].current).toBeUndefined()
    }
    expect((await engine.historyEntries(owner)).map((entry) => entry.title)).toEqual(['Initial project'])

    const good = await chat({ messages: [hello] })
    expect(good.status).toBe(200)
    expect(await good.text()).toContain('ok')
    expect((await engine.historyEntries(owner)).map((entry) => entry.title)).toContain(
      'Changes outside the agent',
    )
  })

  test('a stream that rejects after the lock was taken releases it, and the turn stays on record', async () => {
    const { engine, chat } = await chatServer(unusableModel)
    const failed = await chat({ messages: [hello] })
    expect(failed.status).toBe(400)
    expect(((await failed.json()) as { error: string }).error).toMatch(/Unsupported model version v1/)
    expect(engine['turns'].current).toBeUndefined()
    expect(metaOf(engine).chat.turns(10)).toHaveLength(1)
  })

  test('is POST only: a GET is not found, not an unsupported media type', async () => {
    const engine = await sharedEngine()
    const server = serveTestEngine(engine)
    const response = await fetch(`http://127.0.0.1:${server.port}/api/chat`, authorized)
    expect(response.status).toBe(404)
    const form = await fetch(`http://127.0.0.1:${server.port}/api/chat`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'text/plain' },
      body: '{}',
    })
    expect(form.status).toBe(415)
  })
})

const ada: Principal = { subject: { id: 'ada', name: 'Ada' }, role: 'member' }
const bob: Principal = { subject: { id: 'bob', name: 'Bob' }, role: 'member' }
const vic: Principal = { subject: { id: 'vic', name: 'Vic' }, role: 'viewer' }

const byName: Authenticator = {
  async authenticate(request) {
    const users: Record<string, Principal> = { ada, bob, vic }
    const token = request.headers.get('authorization')?.slice('Bearer '.length) ?? ''
    return users[token] ?? null
  },
}

async function threadsServer(model: LanguageModel = okModel(), options: Partial<EngineOptions> = {}) {
  const engine = await openTestEngine({ languageModel: async () => model, ...options })
  const server = serveTestEngine(engine, 't', byName)
  const base = `http://127.0.0.1:${server.port}`
  const headers = (as: string) => ({ authorization: `Bearer ${as}`, 'content-type': 'application/json' })
  const chat = (as: string, body: unknown, signal?: AbortSignal) =>
    fetch(`${base}/api/chat`, { method: 'POST', headers: headers(as), body: JSON.stringify(body), signal })
  const api = (as: string, method: string, path: string) =>
    fetch(`${base}${path}`, { method, headers: headers(as) })
  return { engine, chat, api }
}

function threadIdIn(stream: string) {
  return /"threadId":"([^"]+)"/.exec(stream)?.[1]
}

function slowModel() {
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 3, text: 3, reasoning: undefined },
  }
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunkDelayInMs: 20,
        chunks: [
          { type: 'stream-start' as const, warnings: [] },
          { type: 'text-start' as const, id: 't' },
          { type: 'text-delta' as const, id: 't', delta: 'one ' },
          { type: 'text-delta' as const, id: 't', delta: 'two ' },
          { type: 'text-delta' as const, id: 't', delta: 'three' },
          { type: 'text-end' as const, id: 't' },
          { type: 'finish' as const, finishReason: { unified: 'stop' as const, raw: undefined }, usage },
        ],
      }),
    }),
  })
}

describe('chat threads', () => {
  test('a chat opens a thread that only its owner lists, reads, continues and deletes', async () => {
    const { engine, chat, api } = await threadsServer()

    const first = await chat('ada', { messages: [hello] })
    const stream = await first.text()
    const threadId = threadIdIn(stream)!
    expect(threadId).toBeDefined()
    expect(stream).toMatch(/"messageMetadata":\{"turnId":"[^"]+","threadId":"[^"]+"\}/)

    const list = await (await api('ada', 'GET', '/api/threads')).json()
    expect(list).toEqual([{ id: threadId, title: 'hi', updatedAt: expect.any(String) }])
    expect(await (await api('bob', 'GET', '/api/threads')).json()).toEqual([])
    expect(await (await api('vic', 'GET', '/api/threads')).json()).toEqual([])

    const stored = (await (await api('ada', 'GET', `/api/threads/${threadId}`)).json()) as {
      messages: { role: string; metadata?: { turnId?: string; threadId?: string } }[]
    }
    expect(stored.messages.map((message) => message.role)).toEqual(['user', 'assistant'])
    expect(stored.messages[1]!.metadata).toEqual({ turnId: expect.any(String), threadId })
    expect((await api('bob', 'GET', `/api/threads/${threadId}`)).status).toBe(404)
    expect((await api('ada', 'GET', '/api/threads/nope')).status).toBe(404)

    const intruder = await chat('bob', { messages: [hello], threadId })
    expect(intruder.status).toBe(404)
    expect(((await intruder.json()) as { error: string }).error).toMatch(/No chat thread/)
    expect(engine['turns'].current).toBeUndefined()
    expect(metaOf(engine).chat.turns(10)).toHaveLength(1)

    const second = await chat('ada', {
      threadId,
      messages: [
        ...stored.messages,
        { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'and again' }] },
      ],
    })
    expect(threadIdIn(await second.text())).toBe(threadId)
    const continued = await engine.thread(ada, threadId)
    expect(continued.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ])
    expect(continued.title).toBe('hi')
    expect(Date.parse(continued.updatedAt)).toBeGreaterThanOrEqual(Date.parse(continued.createdAt))
    expect(await engine.threads(ada)).toHaveLength(1)
    const turns = metaOf(engine).chat.turns(10)
    expect(turns.map((turn) => turn.threadId)).toEqual([threadId, threadId])
    expect(turns.map((turn) => turn.userId)).toEqual(['ada', 'ada'])

    expect((await api('bob', 'DELETE', `/api/threads/${threadId}`)).status).toBe(404)
    expect((await api('vic', 'DELETE', `/api/threads/${threadId}`)).status).toBe(403)
    expect((await api('ada', 'DELETE', `/api/threads/${threadId}`)).status).toBe(200)
    expect((await api('ada', 'GET', `/api/threads/${threadId}`)).status).toBe(404)
    expect(await engine.threads(ada)).toEqual([])
    expect(
      metaOf(engine)
        .chat.turns(10)
        .map((turn) => turn.threadId),
    ).toEqual([threadId, threadId])
  })

  test('a stopped turn saves the thread with the answer so far', async () => {
    const { engine, chat } = await threadsServer(slowModel())
    const stop = new AbortController()
    const response = await chat('ada', { messages: [hello] }, stop.signal)
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    let received = ''
    while (!threadIdIn(received)) received += (await reader.read()).value
    const threadId = threadIdIn(received)!
    stop.abort()
    await reader.read().catch(() => {})

    const saved = await until(
      async () => (await engine.threads(ada)).find((thread) => thread.id === threadId),
      (thread) => Boolean(thread?.title),
    )
    expect(saved).toMatchObject({ title: 'hi' })
    const thread = await engine.thread(ada, threadId)
    expect(thread.messages.map((message) => message.role)).toEqual(['user', 'assistant'])
    expect(
      metaOf(engine)
        .chat.turns(10)
        .map((turn) => turn.threadId),
    ).toEqual([threadId])
  })

  test('a stream that never starts leaves no new thread behind, and a continued one as it was', async () => {
    let model: LanguageModel = okModel()
    const { engine, chat } = await threadsServer(model, { languageModel: async () => model })
    const threadId = threadIdIn(await (await chat('ada', { messages: [hello] })).text())!
    model = unusableModel
    expect((await chat('ada', { messages: [hello] })).status).toBe(400)
    expect((await chat('ada', { messages: [hello], threadId })).status).toBe(400)
    expect((await engine.threads(ada)).map((thread) => thread.id)).toEqual([threadId])
    expect((await engine.thread(ada, threadId)).messages).toHaveLength(2)
    const turns = metaOf(engine).chat.turns(10)
    expect(turns.map((turn) => turn.threadId)).toEqual([threadId, expect.any(String), threadId])
    expect(turns[1]!.threadId).not.toBe(threadId)
  })

  test('a chat whose first save fails can still be continued by the id it was given', async () => {
    const { log, lines } = recordingLogger()
    const { engine, chat } = await threadsServer(okModel(), { log })
    const { chat: chatStore } = metaOf(engine)
    const saveThread = chatStore.saveThread.bind(chatStore)
    chatStore.saveThread = () => {
      throw new Error('database is locked')
    }
    const threadId = threadIdIn(await (await chat('ada', { messages: [hello] })).text())!
    expect(threadId).toBeDefined()
    expect(lines).toContainEqual({
      level: 'warn',
      message: expect.stringMatching(/chat thread .* was not saved: database is locked/),
    })
    expect((await engine.thread(ada, threadId)).messages).toEqual([])

    chatStore.saveThread = saveThread
    const second = await chat('ada', {
      threadId,
      messages: [hello, { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'again' }] }],
    })
    expect(second.status).toBe(200)
    expect(threadIdIn(await second.text())).toBe(threadId)
    const continued = await engine.thread(ada, threadId)
    expect(continued.messages.map((message) => message.role)).toEqual(['user', 'user', 'assistant'])
    expect(continued.title).toBe('hi')
  })

  test('a thread deleted during its turn stays deleted; the turn is still on record', async () => {
    const { log, lines } = recordingLogger()
    const { engine, chat, api } = await threadsServer(slowModel(), { log })
    const response = await chat('ada', { messages: [hello] })
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    let received = ''
    while (!threadIdIn(received)) received += (await reader.read()).value
    const threadId = threadIdIn(received)!
    expect((await api('ada', 'DELETE', `/api/threads/${threadId}`)).status).toBe(200)
    while (!(await reader.read()).done) continue

    await until(
      () =>
        metaOf(engine)
          .chat.turns(10)
          .find((turn) => turn.threadId === threadId),
      (turn) => turn !== undefined,
    )
    expect(await engine.threads(ada)).toEqual([])
    expect((await api('ada', 'GET', `/api/threads/${threadId}`)).status).toBe(404)
    expect(lines).toContainEqual({
      level: 'info',
      message: `chat thread ${threadId} was deleted during the turn; its transcript is not saved`,
    })
  })
})

async function builtUi() {
  const dir = await temporaryFolder('etlo-ui-')
  await mkdir(join(dir, 'assets'))
  await writeFile(join(dir, 'index.html'), '<!doctype html><title>Etlo</title><div id="root"></div>')
  await writeFile(join(dir, 'appearance-init.js'), 'document.documentElement.classList.add("dark")')
  await writeFile(join(dir, 'assets', 'index-0Q61m3mT.js'), 'console.log("app")')
  await writeFile(join(dir, 'assets', 'index-B_N7mn_N.css'), 'body{margin:0}')
  return dir
}

async function uiServer(dir?: string) {
  const root = dir ?? (await builtUi())
  const ui = await openStaticSite(root)
  const server = serveTestWorkspaces(
    { engines: new Map([['local', await sharedEngine()]]), defaultId: 'local' },
    { ui },
  )
  return { dir: root, base: `http://127.0.0.1:${server.port}` }
}

describe('the served renderer', () => {
  test('is only there with --ui', async () => {
    const server = serveTestEngine(await sharedEngine())
    expect((await fetch(`http://127.0.0.1:${server.port}/`)).status).toBe(404)
  })

  test('needs a built index.html', async () => {
    await expect(openStaticSite(await temporaryFolder('etlo-ui-'))).rejects.toThrow('No index.html')
  })

  test('serves the page and its assets without a credential, with the strict headers', async () => {
    const { base } = await uiServer()

    const page = await fetch(`${base}/`)
    expect(page.status).toBe(200)
    expect(page.headers.get('content-type')).toStartWith('text/html')
    expect(page.headers.get('content-security-policy')).toBe(
      "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    )
    expect(page.headers.get('x-content-type-options')).toBe('nosniff')
    expect(page.headers.get('referrer-policy')).toBe('no-referrer')
    expect(page.headers.get('cache-control')).toBe('no-cache')
    expect(await page.text()).toContain('id="root"')

    const script = await fetch(`${base}/assets/index-0Q61m3mT.js`)
    expect(script.headers.get('content-type')).toStartWith('text/javascript')
    expect(script.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(script.headers.get('x-content-type-options')).toBe('nosniff')
    const style = await fetch(`${base}/assets/index-B_N7mn_N.css`)
    expect(style.headers.get('content-type')).toStartWith('text/css')
    const bootScript = await fetch(`${base}/appearance-init.js`)
    expect(bootScript.headers.get('cache-control')).toBe('no-cache')

    expect((await fetch(`${base}/api/overview`)).status).toBe(401)
    expect((await fetch(`${base}/api/overview`, authorized)).status).toBe(200)
  })

  test('lives under each workspace too, with the page for in-app routes and 404 for missing assets', async () => {
    const { a, b } = await sharedWorkspaces()
    const ui = await openStaticSite(await builtUi())
    const server = serveTestWorkspaces(
      {
        engines: new Map([
          ['a', a],
          ['b', b],
        ]),
        defaultId: 'a',
      },
      { ui },
    )
    const base = `http://127.0.0.1:${server.port}`

    const bare = await fetch(`${base}/w/b`, { redirect: 'manual' })
    expect(bare.status).toBe(301)
    expect(bare.headers.get('location')).toBe('/w/b/')
    expect(await (await fetch(`${base}/w/b/`)).text()).toContain('id="root"')
    expect(await (await fetch(`${base}/w/b/dashboards/sales`)).text()).toContain('id="root"')
    expect((await fetch(`${base}/w/b/assets/index-0Q61m3mT.js`)).status).toBe(200)
    expect((await fetch(`${base}/w/b/assets/missing-0Q61m3mT.js`)).status).toBe(404)
    expect((await fetch(`${base}/w/c/`)).status).toBe(404)
  })

  test('shows a rebuild without a restart', async () => {
    const { dir, base } = await uiServer()
    expect(await (await fetch(`${base}/`)).text()).toContain('id="root"')

    await writeFile(join(dir, 'index.html'), '<!doctype html><title>Etlo</title><div id="rebuilt"></div>')
    await writeFile(join(dir, 'assets', 'index-Zx81m3mT.js'), 'console.log("rebuilt")')
    expect(await (await fetch(`${base}/`)).text()).toContain('id="rebuilt"')
    expect((await fetch(`${base}/assets/index-Zx81m3mT.js`)).status).toBe(200)
  })

  test('never leaves its folder', async () => {
    const { dir, base } = await uiServer()
    const outside = `outside-${crypto.randomUUID()}.txt`
    await writeFile(join(dir, '..', outside), 'secret')
    onCleanup(() => rm(join(dir, '..', outside), { force: true }))
    for (const path of [
      `/..%2f${outside}`,
      `/%2e%2e%2f${outside}`,
      `/assets/..%2f..%2f${outside}`,
      `/%2e%2e/%2e%2e/${outside}`,
      '/%00',
      '/%zz',
    ]) {
      const response = await fetch(`${base}${path}`)
      expect(response.status).toBe(404)
      expect(await response.text()).toBe('Not found')
    }
  })

  test('does not follow a symlink out of its folder', async () => {
    const dir = await builtUi()
    const outside = join(dir, '..', `outside-${crypto.randomUUID()}.txt`)
    await writeFile(outside, 'secret')
    onCleanup(() => rm(outside, { force: true }))
    await symlink(outside, join(dir, 'assets', 'link-0Q61m3mT.js'))
    const { base } = await uiServer(dir)
    const response = await fetch(`${base}/assets/link-0Q61m3mT.js`)
    expect(response.status).toBe(404)
    expect(await response.text()).toBe('Not found')
    await symlink(join(dir, 'appearance-init.js'), join(dir, 'assets', 'inside-0Q61m3mT.js'))
    expect((await fetch(`${base}/assets/inside-0Q61m3mT.js`)).status).toBe(200)
  })
})
