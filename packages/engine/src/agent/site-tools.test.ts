import { afterEach, expect, test } from 'bun:test'
import { MockLanguageModelV4 } from 'ai/test'
import type { Engine } from '../engine.ts'
import { step } from '../security/fixtures.ts'
import { connectBrowserHost, fixtureSite, TestBrowserHost } from '../testing/browser-host.ts'
import { cleanup, member, openTestEngine, owner, serveTestEngine, workspaceOf } from '../testing/harness.ts'
import { connectorFormatValue } from './connector-reference.ts'

afterEach(cleanup)

type ScriptStep = ReturnType<typeof step> | ((lastResult: unknown) => ReturnType<typeof step>)

function lastToolResult(prompt: unknown) {
  const messages = prompt as { role: string; content: { type: string; output?: { value?: unknown } }[] }[]
  const tool = messages.findLast((message) => message.role === 'tool')
  return tool?.content.findLast((part) => part.type === 'tool-result')?.output?.value
}

function scriptedModel(script: ScriptStep[]) {
  const prompts: unknown[] = []
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      const next = script[prompts.length - 1]!
      return typeof next === 'function' ? next(lastToolResult(options.prompt)) : next
    },
  })
  return { model, prompts }
}

async function converse(engine: Engine, text: string) {
  const message = { id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text }] }
  const turn = await engine.streamAgentTurn(owner, { messages: [message] })
  const chunks = await Array.fromAsync(turn.stream)
  await turn.ended
  return JSON.stringify(chunks)
}

function membersScraper(origin: string) {
  return {
    id: 'invoices',
    name: 'Invoices',
    transport: 'browser',
    browser: {
      startPage: `${origin}/members`,
      delayMs: 250,
      signedIn: { page: `${origin}/members`, loginPath: '/login' },
    },
    hosts: ['127.0.0.1'],
    baseUrl: origin,
    streams: [
      {
        name: 'invoice',
        path: '/api/members/invoices',
        records: 'invoices',
        primaryKey: ['id'],
        schema: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            number: { type: 'string' },
            total: { type: 'number' },
            updated_at: { type: 'string', format: 'date-time' },
          },
        },
        pagination: { type: 'page', param: 'page', size: 2 },
      },
    ],
  }
}

async function scraperEngine(model: MockLanguageModelV4, site: ReturnType<typeof fixtureSite>) {
  const engine = await openTestEngine({ allowPrivateNetwork: true, languageModel: async () => model })
  const server = serveTestEngine(engine, 'launch-token')
  const host = new TestBrowserHost({ user: site.user })
  await connectBrowserHost(`http://127.0.0.1:${server.port}`, 'launch-token', host)
  return { engine, host }
}

function requestTo(result: unknown, path: string) {
  const { requests } = result as { requests: { id: string; url: string }[] }
  const found = requests.find((request) => new URL(request.url).pathname === path)
  if (!found) throw new Error(`No request to ${path} in ${JSON.stringify(result)}`)
  return found.id
}

test('the agent builds a scraper with the user watching, from their sign-in to a syncing source', async () => {
  const site = fixtureSite()
  const { model, prompts } = scriptedModel([
    step({ tool: 'connector_reference', input: { topic: 'browser' } }),
    step({ tool: 'open_site', input: { connector: 'invoices', url: `${site.origin}/members` } }),
    step({ tool: 'wait_for_sign_in', input: {} }),
    step({ tool: 'list_requests', input: {} }),
    (listed) =>
      step({ tool: 'read_response', input: { request: requestTo(listed, '/api/members/invoices') } }),
    step({ tool: 'read_page', input: { selector: 'ul#invoices' } }),
    step({
      tool: 'save_connector',
      input: { spec: membersScraper(site.origin), format: connectorFormatValue() },
    }),
    step({ tool: 'test_connector', input: { id: 'invoices' } }),
    step({ tool: 'add_source', input: { connector: 'invoices', name: 'Invoices' } }),
    step({ text: 'Your invoices sync from the members page.' }),
  ])
  const { engine, host } = await scraperEngine(model, site)

  const answer = await converse(engine, 'Get my invoices from the supplier portal')
  // Bun: toMatchObject writes its asymmetric matchers into the value it checks.
  const seen = JSON.stringify(prompts)

  expect(host.inspectionsShown).toEqual(['test:invoices'])
  expect(host.signInsShown).toEqual(['test:invoices'])
  const results = prompts.slice(2).map(lastToolResult)
  expect(results[0]).toMatchObject({ page: expect.stringContaining('/login') })
  expect(results[1]).toMatchObject({ page: expect.stringContaining('/members'), status: 200 })
  expect(results[2]).toMatchObject({
    requests: expect.arrayContaining([
      expect.objectContaining({ url: `${site.origin}/api/members/invoices`, kind: 'fetch', status: 200 }),
    ]),
  })
  expect(JSON.parse((results[3] as { body: string }).body)).toEqual({
    invoices: [expect.objectContaining({ number: 'INV-1' }), expect.objectContaining({ number: 'INV-2' })],
  })
  expect(results[4]).toMatchObject({ matched: 1, text: expect.stringContaining('<ul id="invoices">') })
  expect(results[6]).toMatchObject({
    status: 'tested',
    streams: [
      expect.objectContaining({
        stream: 'invoice',
        records: 3,
        sample: expect.any(Array),
        inferredSchema: expect.anything(),
      }),
    ],
  })
  expect(answer).toContain('"firstSync":{"status":"succeeded","records":3')
  const [cookie] = site.sessions
  expect(cookie).toBeDefined()
  expect(seen).not.toContain(cookie!)
  expect(answer).not.toContain(cookie!)
})

function publicScraper(origin: string) {
  const scraper = membersScraper(origin)
  const [stream] = scraper.streams
  return {
    ...scraper,
    browser: { startPage: `${origin}/`, delayMs: 250 },
    streams: [{ ...stream, path: '/api/invoices', required: ['total'] }],
  }
}

test('Fix with agent opens a chat holding the failed sync, its trace and what changed; nothing starts before', async () => {
  const site = fixtureSite()
  const { model, prompts } = scriptedModel([step({ text: 'The list now calls the total amount.' })])
  const { engine } = await scraperEngine(model, site)
  await engine.saveConnector(owner, publicScraper(site.origin))
  await workspaceOf(engine).saveSource({
    id: 'invoices',
    name: 'Invoices',
    connector: 'invoices',
    config: {},
  })
  expect(await engine.sync(owner, 'invoices')).toMatchObject({ status: 'succeeded' })
  site.redesign('renamed')
  expect(await engine.sync(owner, 'invoices')).toMatchObject({ status: 'failed' })

  expect(prompts).toEqual([])
  expect(await engine.threads(owner)).toEqual([])

  const { message } = await engine.repairRequest(owner, 'invoices', 'invoice')
  await converse(engine, message)
  const seen = JSON.stringify(prompts[0])
  expect(seen).toContain('Invoices (invoices)')
  expect(seen).toContain('streams.invoice needs repair')
  expect(seen).toContain('no value for total, a column the stream marks required')
  expect(seen).toContain(`page ${site.origin}/ 200`)
  expect(seen).toContain(`GET ${site.origin}/api/invoices 200`)
  expect(await engine.threads(owner)).toHaveLength(1)
})

test('a source whose last sync needs no repair has none to ask for, and only an admin may ask', async () => {
  const site = fixtureSite()
  const { model } = scriptedModel([])
  const { engine } = await scraperEngine(model, site)
  await engine.saveConnector(owner, publicScraper(site.origin))
  await workspaceOf(engine).saveSource({
    id: 'invoices',
    name: 'Invoices',
    connector: 'invoices',
    config: {},
  })
  await engine.sync(owner, 'invoices')
  await expect(engine.repairRequest(owner, 'invoices', 'invoice')).rejects.toThrow(
    'nothing in stream "invoice" for the agent to fix',
  )
  await expect(engine.repairRequest(member, 'invoices', 'invoice')).rejects.toThrow()
})
