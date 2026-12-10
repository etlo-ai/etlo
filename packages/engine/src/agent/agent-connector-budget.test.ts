import { afterEach, describe, expect, test } from 'bun:test'
import { MockLanguageModelV4 } from 'ai/test'
import { TOOL_RESULT_BUDGET } from './sign-ins/answer.ts'
import { cleanup, openTestEngine, serveTestEngine } from '../testing/harness.ts'
import { connectBrowserHost, fixtureSite, TestBrowserHost } from '../testing/browser-host.ts'
import { testLargeConnectorWithinBudget } from './agent-connector-budget-fixtures.ts'
import { converse, step, toolOutput, toolResults, user } from './agent-fixtures.ts'

afterEach(cleanup)

describe('every connector tool result stays under the budget a sign-in hands the model whole', () => {
  testLargeConnectorWithinBudget()

  test('the connector format, as the index with the core and as each topic', async () => {
    const prompts: unknown[] = []
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt)
        if (prompts.length === 1) return step({ tool: 'connector_reference', input: {} })
        const index = toolResults(options.prompt)[0]!.output.value as { topics: { topic: string }[] }
        const next = index.topics[prompts.length - 2]
        if (next) return step({ tool: 'connector_reference', input: { topic: next.topic } })
        return step({ text: 'Read the whole format.' })
      },
    })
    const engine = await openTestEngine({ languageModel: async () => model })

    await converse(engine, { messages: [user('Read the connector format')] })

    const results = toolResults(prompts.at(-1))
    const index = results[0]!.output.value as { format: string; core: string; topics: unknown[] }
    expect(index.core).toStartWith('ConnectorSpec: ')
    expect(results).toHaveLength(index.topics.length + 1)
    const sizes = results.map(({ output }) => ({
      part: (output.value as { topic?: string }).topic ?? 'index',
      type: output.type,
      size: JSON.stringify(output.value).length,
    }))
    expect(sizes.filter(({ type, size }) => type !== 'json' || size >= TOOL_RESULT_BUDGET)).toEqual([])
    const formats = new Set(results.map(({ output }) => (output.value as { format: string }).format))
    expect([...formats]).toEqual([index.format])
  })

  test('every site tool, on a page larger than any result may be', async () => {
    const site = fixtureSite()
    const prompts: unknown[] = []
    const calls = [
      { tool: 'open_site', input: { connector: 'big', url: `${site.origin}/big` } },
      { tool: 'wait_for_sign_in', input: {} },
      { tool: 'list_requests', input: {} },
      { tool: 'read_response', input: {} },
      { tool: 'read_page', input: {} },
      { tool: 'scroll_page', input: {} },
      { tool: 'click_on_page', input: { selector: '#more' } },
      { tool: 'go_to_page', input: { url: `${site.origin}/big` } },
    ]
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt)
        const next = calls[prompts.length - 1]
        if (!next) return step({ text: 'Looked at every part.' })
        if (next.tool !== 'read_response') return step(next)
        const listed = toolOutput(options.prompt, 'list_requests').value as {
          requests: { url: string; id: string }[]
        }
        const big = listed.requests.find((request) => request.url.includes('/api/big'))
        return step({ tool: 'read_response', input: { request: big?.id } })
      },
    })
    const engine = await openTestEngine({ allowPrivateNetwork: true, languageModel: async () => model })
    const server = serveTestEngine(engine, 'launch-token')
    await connectBrowserHost(`http://127.0.0.1:${server.port}`, 'launch-token', new TestBrowserHost())

    await converse(engine, { messages: [user('Look at the big page')] })

    const results = toolResults(prompts.at(-1))
    const sizes = results.map(({ toolName, output }) => ({
      toolName,
      type: output.type,
      size: JSON.stringify(output.value).length,
    }))
    expect(sizes.map(({ toolName }) => toolName)).toEqual(calls.map(({ tool }) => tool))
    expect(sizes.filter(({ type, size }) => type !== 'json' || size >= TOOL_RESULT_BUDGET)).toEqual([])
    const listed = toolOutput(prompts.at(-1), 'list_requests').value as { notListed: number }
    expect(listed.notListed).toBeGreaterThan(0)
  })
})
