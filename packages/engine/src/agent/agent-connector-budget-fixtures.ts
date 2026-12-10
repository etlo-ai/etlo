import { expect, test } from 'bun:test'
import { MockLanguageModelV4 } from 'ai/test'
import { TOOL_RESULT_BUDGET } from './sign-ins/answer.ts'
import { onCleanup, openTestEngine, owner } from '../testing/harness.ts'
import {
  type CommunitySpec,
  converse,
  type FakedStream,
  githubFixtureConnector,
  step,
  toolOutput,
  toolResults,
  user,
} from './agent-fixtures.ts'

function fakeValue(key: string, { type, format }: { type?: string | string[]; format?: string }) {
  const types = [type ?? 'string'].flat()
  if (format === 'date-time') return '2026-01-01T00:00:00Z'
  if (types.includes('integer') || types.includes('number')) return 7
  if (types.includes('boolean')) return true
  if (types.includes('array')) return []
  if (types.includes('object')) return {}
  return `${key}-1`
}

function fakePage(stream: FakedStream) {
  const properties = Object.entries(stream.schema?.properties ?? {})
  const record = Object.fromEntries(properties.map(([key, property]) => [key, fakeValue(key, property)]))
  let page: unknown = stream.single ? record : [record, { ...record, id: 'second', number: 8 }]
  for (const key of (stream.records ?? '').split('.').filter(Boolean).reverse()) page = { [key]: page }
  return page
}

const literalPathsFirst = (a: { templates: number }, b: { templates: number }) => a.templates - b.templates

function fakeApiWithoutRateLimits(spec: CommunitySpec) {
  const basePath = new URL(spec.baseUrl).pathname.replace(/\/$/, '')
  const routes = spec.streams
    .map((stream) => ({
      stream,
      pattern: new RegExp(
        `^${basePath}${stream.path.replace(/\{\{[^}]*\}\}/g, '[^/]+').replace(/\/$/, '')}/?$`,
      ),
      templates: stream.path.split('{{').length,
    }))
    .toSorted(literalPathsFirst)
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const { pathname } = new URL(request.url)
      const query =
        request.method === 'POST' ? ((await request.json()) as { query?: unknown }).query : undefined
      const route = routes.find(
        ({ stream, pattern }) =>
          pattern.test(pathname) &&
          (stream.method ?? 'GET') === request.method &&
          (stream.body?.query === undefined || stream.body.query === query),
      )
      return route ? Response.json(fakePage(route.stream)) : new Response('Not Found', { status: 404 })
    },
  })
  onCleanup(() => server.stop())
  const baseUrl = `http://127.0.0.1:${server.port}${basePath}`
  const streams = spec.streams.map((stream) => ({ ...stream, rateLimit: undefined }))
  return { ...spec, hosts: ['127.0.0.1'], baseUrl, rateLimit: undefined, streams }
}

export function testLargeConnectorWithinBudget() {
  test('a 25-stream connector, tested twice, as an outline and a stream at a time', async () => {
    const spec = githubFixtureConnector()
    const { id } = spec
    const prompts: unknown[] = []
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt)
        if (prompts.length === 1) return step({ tool: 'get_connector', input: { id } })
        const outline = toolOutput(options.prompt, 'get_connector').value as { streams: { name: string }[] }
        const next = outline.streams[prompts.length - 2]
        if (next) return step({ tool: 'get_stream', input: { connector: id, stream: next.name } })
        return step({ text: 'Read every stream.' })
      },
    })
    const engine = await openTestEngine({ allowPrivateNetwork: true, languageModel: async () => model })
    await engine.saveConnector(owner, fakeApiWithoutRateLimits(spec))
    const secrets = (spec.config ?? [])
      .filter((field) => field.type === 'secret')
      .map((field) => [field.key, 'k3y'])
    await engine.saveConnectorTestSettings(owner, id, { secrets: Object.fromEntries(secrets) })
    for (const run of [1, 2]) {
      expect({ run, ...(await engine.testConnector(owner, id)) }).toMatchObject({ run, status: 'tested' })
    }

    await converse(engine, { messages: [user(`Read every stream of ${id}`)] })

    const results = toolResults(prompts.at(-1))
    expect(results).toHaveLength(spec.streams.length + 1)
    const sizes = results.map(({ toolName, output }) => ({
      result:
        toolName === 'get_stream' ? (output.value as { stream: { name: string } }).stream.name : toolName,
      type: output.type,
      size: JSON.stringify(output.value).length,
    }))
    const over = sizes.filter(({ type, size }) => type !== 'json' || size >= TOOL_RESULT_BUDGET)
    expect(over).toEqual([])
    const findings = results
      .filter(({ toolName }) => toolName === 'get_stream')
      .map(({ output }) => (output.value as { test: unknown }).test)
    expect(findings.filter((test) => test !== null).length).toBeGreaterThan(0)
    expect(JSON.stringify(findings)).not.toMatch(/"sample"|"inferredSchema"/)
    const outline = toolOutput(prompts.at(-1), 'get_connector').value
    expect(outline).toMatchObject({
      lastTest: { ok: expect.any(Boolean) },
      previousTest: { ok: expect.any(Boolean) },
    })
  }, 60_000)
}
