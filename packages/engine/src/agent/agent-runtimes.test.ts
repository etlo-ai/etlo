import { afterEach, expect, onTestFinished, spyOn, test } from 'bun:test'
import { simulateReadableStream, type UIMessageChunk } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import type { Engine } from '../engine.ts'
import { cleanup, openTestEngine, owner, recordingLogger, workspaceOf } from '../testing/harness.ts'
import type { AgentTurnRequest } from './agent-turn.ts'
import type { ClaudeQuery } from './sign-ins/claude/cli.ts'
import { claudePlan, claudeStage, fakeClaude, scriptedClaude } from './sign-ins/claude/fake.ts'
import type { SavedModel } from './providers.ts'
import { engineWithClis, untilSetup } from './sign-ins/fakes.ts'

afterEach(cleanup)

const user = (text: string) => ({ id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text }] })

const claudeModels = [
  { value: 'default', displayName: 'Default (recommended)', description: 'Opus for complex work' },
  { value: 'sonnet', displayName: 'Sonnet', description: 'For everyday tasks' },
]

async function runTurn(engine: Engine, request: AgentTurnRequest) {
  const turn = await engine.streamAgentTurn(owner, request)
  const chunks: UIMessageChunk[] = await Array.fromAsync(turn.stream)
  const ending = await turn.ended
  return { turnId: turn.turnId, threadId: turn.threadId, chunks, ending }
}

const textOf = (ending: { messages: { parts: { type: string; text?: string }[] }[] }) =>
  ending.messages
    .at(-1)!
    .parts.flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('')

function answer(text: string) {
  const usage = {
    inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 2, text: 2, reasoning: undefined },
  }
  return [
    { type: 'stream-start' as const, warnings: [] },
    { type: 'text-start' as const, id: 't' },
    { type: 'text-delta' as const, id: 't', delta: text },
    { type: 'text-end' as const, id: 't' },
    { type: 'finish' as const, finishReason: { unified: 'stop' as const, raw: undefined }, usage },
  ]
}

test('switched to an API key, the next turn in the thread runs on its language model', async () => {
  const languageModel = new MockLanguageModelV4({
    doStream: async () => ({ stream: simulateReadableStream({ chunks: answer('The API key answers.') }) }),
  })
  const { query, calls } = scriptedClaude([[{ text: 'Claude answers.' }]], { models: claudeModels })
  const stage = await claudeStage(claudePlan)
  const { engine } = await engineWithClis(
    { claude: fakeClaude(stage) },
    { languageModel: async () => languageModel, scripted: { claudeQuery: query } },
  )
  await engine.signIn(owner, 'claude')
  await untilSetup(engine, 'claude', 'signed_in')

  const first = await runTurn(engine, { messages: [user('hi')] })
  await engine.updateAgentSettings(owner, { runsOn: 'apiKey' })
  const messages = [...first.ending.messages, user('and now?')]
  const second = await runTurn(engine, { messages, threadId: first.threadId })

  expect(textOf(first.ending)).toBe('Claude answers.')
  expect(textOf(second.ending)).toBe('The API key answers.')
  expect(calls.map((call) => call.prompts.length)).toEqual([1])
})

async function onClaude(query: ClaudeQuery) {
  const stage = await claudeStage(claudePlan)
  const { engine } = await engineWithClis({ claude: fakeClaude(stage) }, { scripted: { claudeQuery: query } })
  await engine.signIn(owner, 'claude')
  await untilSetup(engine, 'claude', 'signed_in')
  return engine
}

test('on a sign-in with no saved model, the turn starts the CLI on its own default without listing its models', async () => {
  const { query, calls } = scriptedClaude([[{ text: 'Claude answers.' }]], { models: claudeModels })
  const engine = await onClaude(query)

  const { ending } = await runTurn(engine, { messages: [user('hi')] })

  expect(textOf(ending)).toBe('Claude answers.')
  expect(calls.map((call) => call.prompts.length)).toEqual([1])
  expect(calls[0]!.options.model).toBeUndefined()
})

test('on a sign-in with a saved model, the turn starts the CLI on that model', async () => {
  const { query, calls } = scriptedClaude([[{ text: 'Sonnet answers.' }]], { models: claudeModels })
  const engine = await onClaude(query)
  await engine.updateAgentSettings(owner, { model: 'sonnet' })

  const { ending } = await runTurn(engine, { messages: [user('hi')] })

  expect(textOf(ending)).toBe('Sonnet answers.')
  const turn = calls.find((call) => call.prompts.length > 0)
  expect(turn?.options.model).toBe('sonnet')
})

test('on an API key, the turn reads the saved settings once and hands the saved provider and model to the model source', async () => {
  const model = new MockLanguageModelV4({
    doStream: async () => ({ stream: simulateReadableStream({ chunks: answer('The key answers.') }) }),
  })
  const asked: SavedModel[] = []
  const engine = await openTestEngine({
    languageModel: async (saved) => {
      asked.push(saved)
      return model
    },
  })
  await engine.updateAgentSettings(owner, { provider: 'openai', model: 'gpt-6-luna', apiKey: 'sk-saved' })
  const workspace = workspaceOf(engine)
  const settings = workspace.settings.bind(workspace)
  let reads = 0
  workspace.settings = () => {
    reads++
    return settings()
  }

  const { ending } = await runTurn(engine, { messages: [user('hi')] })

  expect(textOf(ending)).toBe('The key answers.')
  expect(asked).toEqual([{ provider: 'openai', model: 'gpt-6-luna' }])
  expect(reads).toBe(1)
})

test('a turn whose model throws with the API key in its message prints nothing and logs and streams it masked', async () => {
  const apiKey = 'sk-ant-saved-key-87654321'
  const printed = spyOn(console, 'error').mockImplementation(() => {})
  onTestFinished(() => printed.mockRestore())
  const model = new MockLanguageModelV4({
    doStream: async () => {
      throw new Error(`invalid x-api-key: ${apiKey}`)
    },
  })
  const { log, lines } = recordingLogger()
  const engine = await openTestEngine({ languageModel: async () => model, log })
  await engine.updateAgentSettings(owner, { apiKey })

  const { chunks } = await runTurn(engine, { messages: [user('hi')] })

  const logged = lines.map((line) => line.message)
  const streamed = chunks.flatMap((chunk) => (chunk.type === 'error' ? [chunk.errorText] : []))
  const quotesTheKey = (text: string) => text.includes(apiKey)
  expect(printed.mock.calls.length).toBe(0)
  expect(logged.some(quotesTheKey)).toBe(false)
  expect(streamed.some(quotesTheKey)).toBe(false)
  expect(logged.some((message) => message.endsWith('failed: invalid x-api-key: ***'))).toBe(true)
  expect(streamed).toEqual(['invalid x-api-key: ***'])
})

test('an API key replaced as a turn starts is still masked when that turn fails', async () => {
  const originalKey = 'sk-ant-original-key-11111111'
  const rotatedKey = 'sk-ant-rotated-key-22222222'
  const printed = spyOn(console, 'error').mockImplementation(() => {})
  onTestFinished(() => printed.mockRestore())
  const { log, lines } = recordingLogger()
  let engine!: Engine
  engine = await openTestEngine({
    log,
    languageModel: async () => {
      await engine.updateAgentSettings(owner, { apiKey: rotatedKey })
      return new MockLanguageModelV4({
        doStream: async () => {
          throw new Error(`invalid x-api-key: ${originalKey}`)
        },
      })
    },
  })
  await engine.updateAgentSettings(owner, { apiKey: originalKey })

  const { chunks } = await runTurn(engine, { messages: [user('hi')] })

  const logged = lines.map((line) => line.message)
  const streamed = chunks.flatMap((chunk) => (chunk.type === 'error' ? [chunk.errorText] : []))
  expect(logged.some((text) => text.includes(originalKey))).toBe(false)
  expect(streamed.some((text) => text.includes(originalKey))).toBe(false)
  expect(streamed).toEqual(['invalid x-api-key: ***'])
})

test('on an API key with no saved model, the model source is told so', async () => {
  const model = new MockLanguageModelV4({
    doStream: async () => ({ stream: simulateReadableStream({ chunks: answer('ok') }) }),
  })
  const asked: SavedModel[] = []
  const engine = await openTestEngine({
    languageModel: async (saved) => {
      asked.push(saved)
      return model
    },
  })

  await runTurn(engine, { messages: [user('hi')] })

  expect(asked).toEqual([{ provider: 'anthropic', model: undefined }])
})
