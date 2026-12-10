import { afterEach, describe, expect, jest, mock, test } from 'bun:test'
import { createUIMessageStream, simulateReadableStream } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import type { AgentUIMessage } from '../../src/agent/agent.ts'
import { step, user } from '../../src/agent/agent-fixtures.ts'
import { cleanup, demoEngine, openTestEngine, owner } from '../../src/testing/harness.ts'
import type { AgentModel } from './agent-model.ts'
import { draftOf } from './outcome-state.ts'
import { finishedTurn, turnRequestFor } from './run-scenario.ts'
import { defineScenario } from './scenario.ts'

afterEach(() => {
  mock.restore()
  jest.useRealTimers()
})
afterEach(cleanup)

const MINUTE_MS = 60_000
const API_KEY = 'sk-ant-test-key-12345678'
const onKey: AgentModel = { kind: 'api-key', provider: 'anthropic', apiKey: API_KEY }
const aMinute = { deadlineMs: MINUTE_MS, model: onKey }

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 10, text: 10, reasoning: undefined },
}

function textEndingIn(unified: 'length' | 'content-filter') {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'stream-start' as const, warnings: [] },
        { type: 'text-start' as const, id: 't' },
        { type: 'text-delta' as const, id: 't', delta: 'I saved the connector and its' },
        { type: 'text-end' as const, id: 't' },
        { type: 'finish' as const, finishReason: { unified, raw: undefined }, usage },
      ],
    }),
  }
}

describe('a turn of a scenario', () => {
  test('ends failed with the error a turn ended in, keeping what it did before', async () => {
    let calls = 0
    const model = new MockLanguageModelV4({
      doStream: async () => {
        calls++
        if (calls === 1) return step({ tool: 'get_project', input: {} })
        throw new Error("You've hit your usage limit")
      },
    })
    const engine = await openTestEngine({ languageModel: async () => model })

    const turn = await finishedTurn(engine, { messages: [user('Build it')] }, aMinute)

    expect(turn.ending).toEqual({ kind: 'failed', error: expect.stringContaining('usage limit') })
    expect(JSON.stringify(turn.messages)).toContain('tool-get_project')
  })

  test('ends answered when the turn ended without an error', async () => {
    const model = new MockLanguageModelV4({ doStream: async () => step({ text: 'Done.' }) })
    const engine = await openTestEngine({ languageModel: async () => model })

    const turn = await finishedTurn(engine, { messages: [user('Build it')] }, aMinute)

    expect(turn.ending).toEqual({ kind: 'answered' })
  })

  test('ends failed when the model ran out of output', async () => {
    const model = new MockLanguageModelV4({ doStream: async () => textEndingIn('length') })
    const engine = await openTestEngine({ languageModel: async () => model })

    const turn = await finishedTurn(engine, { messages: [user('Build it')] }, aMinute)

    expect(turn.ending).toEqual({
      kind: 'failed',
      error: 'the turn was cut off: the model ran out of output (finish reason length)',
    })
  })

  test('ends failed when the turn stopped at its step limit with a tool call pending', async () => {
    const model = new MockLanguageModelV4({ doStream: async () => step({ tool: 'get_project', input: {} }) })
    const engine = await openTestEngine({ languageModel: async () => model })

    const turn = await finishedTurn(engine, { messages: [user('Build it')] }, aMinute)

    expect(turn.ending).toEqual({
      kind: 'failed',
      error:
        'the turn was cut off: it stopped at its step limit after a tool call (finish reason tool-calls)',
    })
  })

  test('ends failed when the turn was stopped from outside', async () => {
    const stopping = new AbortController()
    const model = new MockLanguageModelV4({
      doStream: async () => {
        stopping.abort('the engine is closing')
        return { stream: new ReadableStream() }
      },
    })
    const engine = await openTestEngine({ languageModel: async () => model })

    const request = { messages: [user('Build it')], signal: stopping.signal }
    const turn = await finishedTurn(engine, request, aMinute)

    expect(turn.ending).toEqual({
      kind: 'failed',
      error: 'the turn was stopped before it ended: the engine is closing',
    })
  })

  test('masks the API key in the error a turn ended in', async () => {
    const model = new MockLanguageModelV4({
      doStream: async () => {
        throw new Error(`invalid x-api-key: ${API_KEY}`)
      },
    })
    const engine = await openTestEngine({ languageModel: async () => model })

    const turn = await finishedTurn(engine, { messages: [user('Build it')] }, aMinute)

    expect(turn.ending).toEqual({
      kind: 'failed',
      error: 'the turn ended in an error: invalid x-api-key: ***',
    })
  })

  test("a plan's usage limit says to wait for its window or to run on an API key", async () => {
    const usageLimitEngine = (message: string) =>
      openTestEngine({
        agentRuntime: async () => ({
          answer: async (turn) =>
            createUIMessageStream<AgentUIMessage>({
              originalMessages: turn.messages,
              execute: ({ writer }) => {
                writer.write({ type: 'start', messageMetadata: turn.metadata })
                writer.write({ type: 'message-metadata', messageMetadata: { failure: 'usage_limit' } })
                throw new Error(message)
              },
              onError: (error) => String(error instanceof Error ? error.message : error),
              onEnd: ({ messages }) => turn.end(messages),
            }),
        }),
      })

    const claudeEngine = await usageLimitEngine("You've reached your Claude plan's usage limit.")
    const onClaude: AgentModel = { kind: 'cli-sign-in', runsOn: 'claude', cliDir: '/nowhere' }
    const claudeTurn = await finishedTurn(
      claudeEngine,
      { messages: [user('Build it')] },
      { deadlineMs: MINUTE_MS, model: onClaude },
    )
    expect(claudeTurn.ending).toEqual({
      kind: 'failed',
      error:
        "the turn ended in an error: You've reached your Claude plan's usage limit. Wait until the plan's usage " +
        'window resets and run this again, or set ANTHROPIC_API_KEY to run on an API key.',
    })

    const codexEngine = await usageLimitEngine("You've reached your ChatGPT plan's usage limit.")
    const onChatgpt: AgentModel = { kind: 'cli-sign-in', runsOn: 'chatgpt', cliDir: '/nowhere' }
    const codexTurn = await finishedTurn(
      codexEngine,
      { messages: [user('Build it')] },
      { deadlineMs: MINUTE_MS, model: onChatgpt },
    )
    expect(codexTurn.ending).toEqual({
      kind: 'failed',
      error:
        "the turn ended in an error: You've reached your ChatGPT plan's usage limit. Wait until the plan's usage " +
        'window resets and run this again, or set OPENAI_API_KEY to run on an API key.',
    })
  })

  test('stops the model when the turn takes longer than its deadline', async () => {
    const called = Promise.withResolvers<AbortSignal | undefined>()
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        called.resolve(options.abortSignal)
        return { stream: new ReadableStream() }
      },
    })
    const engine = await openTestEngine({ languageModel: async () => model })
    jest.useFakeTimers()

    const turn = finishedTurn(engine, { messages: [user('Build it')] }, { deadlineMs: 50, model: onKey })
    const signal = await called.promise
    jest.advanceTimersByTime(49)
    expect(signal?.aborted).toBe(false)
    jest.advanceTimersByTime(1)

    expect(turn).rejects.toThrow('took longer than')
    await turn.catch(() => undefined)
    expect(signal?.aborted).toBe(true)
  })
})

describe('editor-mode scenario wiring', () => {
  test('turnRequestFor includes dashboardId and editor scope when scenario.editor is set', () => {
    const edited = defineScenario({
      name: 'edited',
      about: 'Edits a draft.',
      api: () => ({ fetch: () => new Response('') }),
      editor: { dashboardId: 'sales', selected: 'monthly_revenue', filterValues: { period: 'last_30_days' } },
      prompt: () => 'Switch to bars',
      checks: [],
    })
    const plain = defineScenario({
      name: 'plain',
      about: 'Normal turn.',
      api: () => ({ fetch: () => new Response('') }),
      prompt: () => 'Hi',
      checks: [],
    })

    const editorReq = turnRequestFor(edited, { threadId: 't1', messages: [] }, 'Switch to bars')
    expect(editorReq.dashboardId).toBe('sales')
    expect(editorReq.editor).toEqual({
      selected: 'monthly_revenue',
      filterValues: { period: 'last_30_days' },
    })

    const plainReq = turnRequestFor(plain, { threadId: undefined, messages: [] }, 'Hi')
    expect(plainReq.dashboardId).toBeUndefined()
    expect(plainReq.editor).toBeUndefined()
  })

  test('editor turn modifies the draft captured by draftOf without overwriting the saved dashboard', async () => {
    let calls = 0
    const model = new MockLanguageModelV4({
      doStream: async () => {
        calls++
        if (calls === 1) {
          return step({ tool: 'update_block', input: { id: 'monthly_revenue', set: { type: 'bar' } } })
        }
        return step({ text: 'Updated to a bar chart.' })
      },
    })
    const engine = await demoEngine({ languageModel: async () => model })
    const scenario = defineScenario({
      name: 'editor-test',
      about: 'Edits a draft.',
      api: () => ({ fetch: () => new Response('') }),
      editor: { dashboardId: 'sales', selected: 'monthly_revenue' },
      prompt: () => 'Show as bars',
      checks: [],
    })

    const request = turnRequestFor(scenario, { threadId: undefined, messages: [] }, 'Show as bars')
    const turn = await finishedTurn(engine, request, aMinute)

    expect(turn.ending).toEqual({ kind: 'answered' })
    const draft = await draftOf(engine, 'sales')
    expect(draft?.blocks.find((block) => block.id === 'monthly_revenue')?.type).toBe('bar')
    expect(draft?.widgetErrors).toEqual({})
    const saved = await engine.dashboard(owner, 'sales')
    expect(saved.dashboard.blocks.find((block) => block.id === 'monthly_revenue')?.type).toBe('area')
  })
})
