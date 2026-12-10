import { afterEach, expect, test } from 'bun:test'
import { MockLanguageModelV4 } from 'ai/test'
import { cleanup, onCleanup, owner } from '../testing/harness.ts'
import { communityEngine, converse, scriptedModel, spacexEngine, step, user } from './agent-fixtures.ts'

afterEach(cleanup)

test('test_connector shows its progress in the chat and reports a down API to the model within seconds', async () => {
  const api = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () =>
      new Response(
        '<!DOCTYPE html><html><head><title>example.com | 522: Connection timed out</title></head></html>',
        {
          status: 522,
          headers: { 'content-type': 'text/html', 'retry-after': '120' },
        },
      ),
  })
  onCleanup(() => api.stop(true))

  const script = [
    step({ tool: 'test_connector', input: { id: 'spacex' } }),
    step({ text: 'The API is down.' }),
  ]
  const prompts: unknown[] = []
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      return script[prompts.length - 1]!
    },
  })
  const engine = await spacexEngine(api.url, model)

  const started = performance.now()
  const turn = await converse(engine, { messages: [user('Test the SpaceX connector')] })
  expect(performance.now() - started).toBeLessThan(5_000)

  expect(turn.answer).toContain('"preliminary":true')
  expect(turn.answer).toContain('{"status":"running","progress":["Reading launches"]}')
  expect(turn.answer).toContain('The API is down.')
  const messages = prompts[1] as { content: { type: string; output?: { value: unknown } }[] }[]
  const result = messages.at(-1)!.content.find((part) => part.type === 'tool-result')!.output!.value as {
    status: string
    ok: boolean
    streams: { stream: string; error: string | null }[]
    elapsed: string
  }
  expect(result.status).toBe('tested')
  expect(result.elapsed).toMatch(/^\d+ (ms|s)$/)
  expect(result.ok).toBe(false)
  expect(result.streams[0]!.error).toBe(
    `HTTP 522 from http://127.0.0.1:${api.port}/v4/launches (Cloudflare: the origin server timed out): ` +
      'the server asked to wait 2 min before retrying, longer than the 10 s a connector test waits. ' +
      'The API looks down; try again later.',
  )
  expect(result.streams[1]!.error).toStartWith('Not tested: the API was down while testing launches')
})

test('stopping the chat while test_connector waits on a hung API cancels the request and ends the turn', async () => {
  let requests = 0
  const apiGotRequest = Promise.withResolvers<void>()
  const apiSawAbort = Promise.withResolvers<void>()
  const api = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) => {
      requests++
      apiGotRequest.resolve()
      request.signal.addEventListener('abort', () => apiSawAbort.resolve(), { once: true })
      return new Promise<Response>(() => {})
    },
  })
  onCleanup(() => api.stop(true))
  const prompts: unknown[] = []
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      return step({ tool: 'test_connector', input: { id: 'spacex' } })
    },
  })
  const engine = await spacexEngine(api.url, model)

  const stop = new AbortController()
  const turn = await engine.streamAgentTurn(owner, {
    messages: [user('Test the SpaceX connector')],
    signal: stop.signal,
  })
  const reader = turn.stream.getReader()
  let answer = ''
  while (!answer.includes('Reading launches')) {
    const chunk = await reader.read()
    if (chunk.done) break
    answer += JSON.stringify(chunk.value)
  }
  expect(answer).toContain('{"status":"running","progress":["Reading launches"]}')
  await apiGotRequest.promise
  stop.abort()
  while (!(await reader.read()).done) continue

  await apiSawAbort.promise
  await turn.ended
  expect(requests).toBe(1)
  expect(prompts).toHaveLength(1)
  expect(engine['turns'].current).toBeUndefined()
})

test('asked to connect a tool, the agent finds its connector in the community, tests it and adds a source from it', async () => {
  const { model, prompts } = scriptedModel([
    step({ tool: 'search_community', input: { query: 'tracker' } }),
    step({ tool: 'test_connector', input: { id: '@etlo/tracker' } }),
    step({ tool: 'add_source', input: { connector: '@etlo/tracker', name: 'Issues', scheduleMinutes: 60 } }),
    step({ text: 'Added Tracker from the community.' }),
  ])
  const engine = await communityEngine(model)
  await engine.saveConnectorTestSettings(owner, '@etlo/tracker', { secrets: { api_key: 'k3y' } })

  const turn = await converse(engine, { messages: [user('Connect my Tracker issues')] })

  const searched = JSON.stringify(prompts[1])
  expect(searched).toContain('"id":"@etlo/tracker"')
  expect(searched).not.toContain('"id":"@etlo/invoicer"')
  expect(JSON.stringify(prompts[2])).toContain('"status":"tested"')
  expect(turn.answer).toContain('"firstSync":{"status":"succeeded","records":2')
  expect(await engine.source(owner, 'issues')).toMatchObject({ connector: 'tracker' })
  expect(await engine.connectorDetail(owner, 'tracker')).toMatchObject({
    origin: 'project',
    addedFrom: { connector: '@etlo/tracker', version: '1.0.0' },
    sources: ['issues'],
  })
  const [entry] = await engine.historyEntries(owner)
  expect(entry).toMatchObject({ turnId: turn.turnId })
  const changed = (await engine.historyDiff(owner, entry!.id)).map((file) => file.path).sort()
  expect(changed).toEqual([
    'connectors/tracker/added-from.json',
    'connectors/tracker/connector.json',
    'sources/issues.json',
  ])

  await engine.undo(owner, { turnId: turn.turnId })

  expect((await engine.connectorList(owner)).map((c) => c.id)).not.toContain('tracker')
  await expect(engine.source(owner, 'issues')).rejects.toThrow('Unknown source "issues"')
})
