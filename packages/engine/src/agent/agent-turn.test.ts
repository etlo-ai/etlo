import { afterEach, expect, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { createUIMessageStream, type LanguageModel, simulateReadableStream, type UIMessageChunk } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import type { Engine } from '../engine.ts'
import {
  cleanup,
  demoEngine,
  member,
  metaOf,
  openTestEngine,
  owner,
  workspaceOf,
} from '../testing/harness.ts'
import { closeInterruptedToolCalls, type AgentUIMessage } from './agent.ts'
import { converse, step as fixtureStep } from './agent-fixtures.ts'
import type { AgentRuntime, RuntimeTurn } from './agent-turn.ts'
import { ThreadNotFound } from './turns.ts'

afterEach(cleanup)

const usage = {
  inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 2, text: 2, reasoning: undefined },
}

function step(part: { tool: string; input: unknown } | { text: string }) {
  const chunks =
    'tool' in part
      ? [
          {
            type: 'tool-call' as const,
            toolCallId: crypto.randomUUID(),
            toolName: part.tool,
            input: JSON.stringify(part.input),
          },
        ]
      : [
          { type: 'text-start' as const, id: 't' },
          { type: 'text-delta' as const, id: 't', delta: part.text },
          { type: 'text-end' as const, id: 't' },
        ]
  const unified = 'tool' in part ? ('tool-calls' as const) : ('stop' as const)
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'stream-start' as const, warnings: [] },
        ...chunks,
        { type: 'finish' as const, finishReason: { unified, raw: undefined }, usage },
      ],
    }),
  }
}

function scripted(script: ReturnType<typeof step>[]) {
  let calls = 0
  return new MockLanguageModelV4({ doStream: async () => script[calls++]! })
}

const user = (text: string) => ({ id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text }] })

test('a turn runs to its commit on a scripted model, without a server', async () => {
  const model = scripted([
    step({
      tool: 'save_model',
      input: { name: 'won_deals', sql: 'select * from models.deals where is_won' },
    }),
    step({ text: 'Saved won deals.' }),
  ])
  const engine = await demoEngine({ languageModel: async () => model })

  const result = await engine.runAgentTurn(owner, { messages: [user('Save won deals as a model')] })

  expect(result.messages.map((message) => message.role)).toEqual(['user', 'assistant'])
  expect(JSON.stringify(result.messages.at(-1))).toContain('Saved won deals.')
  expect(result.usage).toEqual({
    model: 'mock-model-id',
    inputTokens: 6,
    outputTokens: 4,
    cacheReadTokens: null,
    cacheWriteTokens: null,
  })
  const [latest] = await engine.historyEntries(owner)
  expect(latest).toMatchObject({ turnId: result.turnId, title: 'Agent: Save won deals as a model' })
  const thread = await engine.thread(owner, result.threadId)
  expect(thread.messages).toEqual(result.messages)
})

test('a model the stream cannot start on ends the turn, recorded with no model and 0 tokens, so the next one runs', async () => {
  const unusable = {
    specificationVersion: 'v1',
    provider: 'test',
    modelId: 'old',
  } as unknown as LanguageModel
  let model: LanguageModel = unusable
  const engine = await demoEngine({ languageModel: async () => model })

  const failed = engine.runAgentTurn(owner, { messages: [user('hi')] })
  await expect(failed).rejects.toThrow(/Unsupported model version v1/)
  expect(await engine.threads(owner)).toEqual([])
  expect(metaOf(engine).chat.turns(10)).toEqual([
    expect.objectContaining({ model: null, inputTokens: 0, outputTokens: 0 }),
  ])

  model = scripted([step({ text: 'ok' })])
  const result = await engine.runAgentTurn(owner, { messages: [user('hi')] })
  expect(JSON.stringify(result.messages)).toContain('ok')
  expect(await engine.threads(owner)).toEqual([expect.objectContaining({ id: result.threadId })])
})

function scriptedRuntime(engine: () => Engine): AgentRuntime {
  return {
    answer: async (turn) =>
      createUIMessageStream<AgentUIMessage>({
        originalMessages: turn.messages,
        execute: async ({ writer }) => {
          writer.write({ type: 'start', messageMetadata: turn.metadata })
          const sql = 'select * from models.deals where is_won'
          await engine().saveModel(turn.principal, 'won_deals', sql, { changes: engine().turnChanges })
          turn.countUsage({ model: 'scripted-cli', inputTokens: 5, outputTokens: 1 })
          writer.write({ type: 'text-start', id: 't' })
          writer.write({ type: 'text-delta', id: 't', delta: 'Saved won deals.' })
          writer.write({ type: 'text-end', id: 't' })
          turn.countUsage({ model: 'scripted-cli', inputTokens: 7, outputTokens: 3 })
          writer.write({ type: 'finish' })
        },
        onEnd: ({ messages }) => turn.end(messages),
      }),
  }
}

test('a turn on a runtime without a language model streams, sums its usage and commits', async () => {
  const engine: Engine = await demoEngine({ agentRuntime: async () => scriptedRuntime(() => engine) })

  const turn = await engine.streamAgentTurn(owner, { messages: [user('Save won deals as a model')] })
  const chunks = await Array.fromAsync(turn.stream)
  const ending = await turn.ended

  expect(chunks[0]).toMatchObject({
    type: 'start',
    messageMetadata: { turnId: turn.turnId, threadId: turn.threadId },
  })
  expect(JSON.stringify(ending.messages.at(-1))).toContain('Saved won deals.')
  expect(ending.usage).toEqual({
    model: 'scripted-cli',
    inputTokens: 12,
    outputTokens: 4,
    cacheReadTokens: null,
    cacheWriteTokens: null,
  })
  const [latest] = await engine.historyEntries(owner)
  expect(latest).toMatchObject({ turnId: turn.turnId, title: 'Agent: Save won deals as a model' })
  const thread = await engine.thread(owner, turn.threadId)
  expect(thread.messages).toEqual(ending.messages)
})

test('a turn whose stream is cancelled ends, and the next one runs', async () => {
  const model = scripted([step({ text: 'never read' }), step({ text: 'ok' })])
  const engine = await demoEngine({ languageModel: async () => model })

  const cancelled = await engine.streamAgentTurn(owner, { messages: [user('hi')] })
  await cancelled.stream.cancel()
  await cancelled.ended
  expect(engine['turns'].current).toBeUndefined()

  const next = await engine.runAgentTurn(owner, { messages: [user('hi')] })
  expect(JSON.stringify(next.messages)).toContain('ok')
})

test('an invalid conversation, or a thread of another user, is refused before the lock: no hand edit is committed', async () => {
  const engine = await demoEngine({ languageModel: async () => scripted([step({ text: 'ok' })]) })
  const theirs = await engine.runAgentTurn(member, { messages: [user('mine')] })
  const before = await engine.historyEntries(owner)
  const root = workspaceOf(engine).root
  await mkdir(join(root, 'models'), { recursive: true })
  await writeFile(join(root, 'models', 'by_hand.sql'), 'select 1 as x\n')

  const invalid = { id: 'u1', role: 'user', parts: [{ type: 'no-such-part' }] }
  await expect(engine.runAgentTurn(owner, { messages: [invalid] })).rejects.toThrow('Invalid chat messages')
  expect(engine['turns'].current).toBeUndefined()
  const continued = engine.runAgentTurn(owner, { messages: [user('hi')], threadId: theirs.threadId })
  await expect(continued).rejects.toBeInstanceOf(ThreadNotFound)
  expect(engine['turns'].current).toBeUndefined()
  expect(await engine.historyEntries(owner)).toEqual(before)
})

function endedByHand(answered: RuntimeTurn[]): AgentRuntime {
  return {
    answer: async (turn) => {
      answered.push(turn)
      return new ReadableStream<UIMessageChunk>({
        start: (controller) => {
          controller.enqueue({ type: 'start', messageMetadata: turn.metadata })
          controller.close()
        },
      })
    },
  }
}

test('a runtime that ends its turn a second time is refused, and the next turn keeps the lock', async () => {
  const answered: RuntimeTurn[] = []
  const engine = await demoEngine({ agentRuntime: async () => endedByHand(answered) })

  const first = await engine.streamAgentTurn(owner, { messages: [user('first')] })
  await answered[0]!.end(answered[0]!.messages)
  await first.ended
  const second = await engine.streamAgentTurn(owner, { messages: [user('second')] })

  await expect(answered[0]!.end(answered[0]!.messages)).rejects.toThrow('has already ended')
  expect(engine['turns'].current?.id).toBe(owner.subject.id)
  let thirdStarted = false
  const third = engine.streamAgentTurn(owner, { messages: [user('third')] }).then((turn) => {
    thirdStarted = true
    return turn
  })
  await setImmediate()
  expect(thirdStarted).toBe(false)

  await answered[1]!.end(answered[1]!.messages)
  await second.ended
  await third
  await answered[2]!.end(answered[2]!.messages)
})

test("a turn stopped after its first step records that step's tokens in its turn row", async () => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const model = scripted([
    step({ tool: 'list_tables', input: {} }),
    step({
      tool: 'save_model',
      input: { name: 'won_deals', sql: 'select * from models.deals where is_won' },
    }),
  ])
  const engine = await demoEngine({ languageModel: async () => model })
  const saveModel = engine.saveModel.bind(engine)
  engine.saveModel = async (principal, name, sql, options) => {
    started.resolve()
    await release.promise
    return saveModel(principal, name, sql, options)
  }

  const stop = new AbortController()
  const turn = await engine.streamAgentTurn(owner, {
    messages: [user('Save won deals')],
    signal: stop.signal,
  })
  const reading = Array.fromAsync(turn.stream)
  await started.promise
  stop.abort()
  release.resolve()
  await reading
  await turn.ended

  expect(metaOf(engine).chat.turns(1)).toEqual([
    expect.objectContaining({ id: turn.turnId, model: 'mock-model-id', inputTokens: 3, outputTokens: 2 }),
  ])
})

test('settings switch providers and keep a key per provider', async () => {
  const engine = await openTestEngine()
  const saved = { anthropic: process.env.ANTHROPIC_API_KEY, openai: process.env.OPENAI_API_KEY }
  delete process.env.ANTHROPIC_API_KEY
  delete process.env.OPENAI_API_KEY
  try {
    const chat = () => engine.runAgentTurn(owner, { messages: [user('hi')] })

    await expect(chat()).rejects.toThrow('Add an Anthropic API key to use the agent')

    let settings = await engine.updateAgentSettings(owner, { provider: 'openai', apiKey: 'sk-test' })
    expect(settings).toMatchObject({ provider: 'openai', model: 'gpt-6.1-sol', hasApiKey: true })
    expect(settings.providers.map((p) => [p.id, p.hasApiKey])).toEqual([
      ['anthropic', false],
      ['openai', true],
    ])

    settings = await engine.updateAgentSettings(owner, { model: 'gpt-6-luna' })
    expect(settings).toMatchObject({ provider: 'openai', model: 'gpt-6-luna' })

    settings = await engine.updateAgentSettings(owner, { provider: 'anthropic' })
    expect(settings).toMatchObject({ provider: 'anthropic', model: 'claude-opus-5-5', hasApiKey: false })
    await expect(chat()).rejects.toThrow('Add an Anthropic API key to use the agent')

    await expect(engine.updateAgentSettings(owner, { provider: 'mystery' })).rejects.toThrow(
      'Unknown provider',
    )
  } finally {
    if (saved.anthropic !== undefined) process.env.ANTHROPIC_API_KEY = saved.anthropic
    if (saved.openai !== undefined) process.env.OPENAI_API_KEY = saved.openai
  }
})

test('a turn stopped mid tool call commits its late result, and the next prompt tells the model the call was stopped', async () => {
  const engine = await demoEngine({ languageModel: async () => model })

  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const saveModel = engine.saveModel.bind(engine)
  engine.saveModel = async (principal, name, sql, options) => {
    started.resolve()
    await release.promise
    return saveModel(principal, name, sql, options)
  }
  const input = { name: 'won_deals', sql: 'select * from models.deals where is_won' }
  const prompts: unknown[] = []
  let firstSignal: AbortSignal | undefined
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      if (prompts.length > 1) return fixtureStep({ text: 'Done.' })
      firstSignal = options.abortSignal
      return fixtureStep({ tool: 'save_model', input, id: 'call_stopped' })
    },
  })

  const ask = user('Save won deals as a model')
  const stop = new AbortController()
  const first = await engine.streamAgentTurn(owner, { messages: [ask], signal: stop.signal })
  const reading = Array.fromAsync(first.stream)
  await started.promise
  stop.abort()
  expect(firstSignal?.aborted).toBe(true)
  release.resolve()
  await reading

  await first.ended
  const entry = (await engine.historyEntries(owner)).find((e) => e.turnId === first.turnId)
  expect(entry?.title).toBe('Agent: Save won deals as a model')

  // AI SDK: useChat leaves a tool call a stop cut off as it last saw it: input-available, with no output.
  const stopped = {
    id: 'a1',
    role: 'assistant',
    parts: [
      { type: 'step-start' },
      { type: 'tool-save_model', toolCallId: 'call_stopped', state: 'input-available', input },
    ],
  }
  const second = await converse(engine, { messages: [ask, stopped, user('Are you there?')] })
  expect(second.answer).not.toContain('"type":"error"')
  expect(second.answer).toContain('Done.')
  expect(prompts).toHaveLength(2)
  expect(JSON.stringify(prompts[1])).toContain(
    '"type":"tool-result","toolCallId":"call_stopped","toolName":"save_model","output":{"type":"error-text","value":"The user pressed stop',
  )
})

test('a stopped tool call that had only sent progress is closed for the model', () => {
  const [message] = closeInterruptedToolCalls([
    {
      role: 'assistant',
      parts: [
        {
          type: 'tool-test_connector',
          state: 'output-available',
          preliminary: true,
          output: { status: 'running', progress: ['Reading launches'] },
        },
      ],
    },
  ])
  expect(message!.parts[0]).toMatchObject({
    state: 'output-error',
    output: undefined,
    preliminary: undefined,
  })
  expect((message!.parts[0] as { errorText?: string }).errorText).toStartWith('The user pressed stop')
})
