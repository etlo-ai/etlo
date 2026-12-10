import { afterEach, expect, test } from 'bun:test'
import { BUILT_IN_THEMES, STOCK_THEME } from '@etlo/theme'
import { MockLanguageModelV4 } from 'ai/test'
import { simulateReadableStream } from 'ai'
import { cleanup, demoEngine, metaOf, owner } from '../testing/harness.ts'
import { type AnthropicRequestBody, anthropicWire, cacheMarks, converse, user } from './agent-fixtures.ts'
import type { ThemesInUse } from './theme-tools.ts'

afterEach(cleanup)

const CLAY = BUILT_IN_THEMES.find((theme) => theme.id === 'clay')!
const THEMES: ThemesInUse = { appearance: 'dark', light: STOCK_THEME, dark: CLAY }

function withoutCacheControl(value: unknown) {
  return JSON.stringify(value, (key, held) => (key === 'cache_control' ? undefined : held))
}

function messageText(message: AnthropicRequestBody['messages'][number]) {
  if (typeof message.content === 'string') return message.content
  return message.content
    .map((part) => ('text' in part && typeof part.text === 'string' ? part.text : ''))
    .join('\n')
}

function expectSamePrefix(earlier: AnthropicRequestBody, later: AnthropicRequestBody) {
  expect(withoutCacheControl(later.tools)).toBe(withoutCacheControl(earlier.tools))
  expect(withoutCacheControl(later.system)).toBe(withoutCacheControl(earlier.system))
  const shared = later.messages.slice(0, earlier.messages.length)
  expect(shared.map(withoutCacheControl)).toEqual(earlier.messages.map(withoutCacheControl))
}

test('every request of a long turn carries at most four cache marks: one on the system prompt, one on its last message', async () => {
  const queries = Array.from({ length: 8 }, (_, index) => ({
    part: { tool: 'run_query', input: { sql: `select ${index} as n` } },
  }))
  const { model, bodies } = anthropicWire([...queries, { part: { text: 'Done.' } }])
  const engine = await demoEngine({ languageModel: async () => model })

  await converse(engine, { messages: [user('Look into my deals')] })

  expect(bodies).toHaveLength(9)
  for (const body of bodies) {
    const marks = cacheMarks(body)
    const last = body.messages.length - 1
    const lastContent = body.messages[last]!.content
    const lastPart = typeof lastContent === 'string' ? 0 : lastContent.length - 1
    expect(marks.length).toBeLessThanOrEqual(4)
    expect(marks).toContain(`message ${last}.${lastPart}`)
    expect(marks).toContain(`system ${body.system!.length - 1}`)
  }
})

test('a turn on the API-key Claude path stores the cache reads and writes Anthropic reported for its steps', async () => {
  const { model } = anthropicWire([
    {
      part: { tool: 'run_query', input: { sql: 'select 1 as n' } },
      usage: {
        input_tokens: 5,
        output_tokens: 1,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 20,
      },
    },
    {
      part: { text: 'Done.' },
      usage: {
        input_tokens: 3,
        output_tokens: 1,
        cache_read_input_tokens: 120,
        cache_creation_input_tokens: 4,
      },
    },
  ])
  const engine = await demoEngine({ languageModel: async () => model })

  const turn = await converse(engine, { messages: [user('How many deals?')] })

  const [stored] = metaOf(engine).chat.turns(1)
  expect(stored).toMatchObject({
    id: turn.turnId,
    inputTokens: 252,
    cacheReadTokens: 220,
    cacheWriteTokens: 24,
  })
})

test('a turn on the API-key OpenAI path stores its cache reads, and null for the writes OpenAI never reports', async () => {
  const usage = {
    inputTokens: { total: 50, noCache: 20, cacheRead: 30, cacheWrite: undefined },
    outputTokens: { total: 2, text: 2, reasoning: undefined },
  }
  const model = new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: 'stream-start' as const, warnings: [] },
          { type: 'text-start' as const, id: 't' },
          { type: 'text-delta' as const, id: 't', delta: 'Hi.' },
          { type: 'text-end' as const, id: 't' },
          { type: 'finish' as const, finishReason: { unified: 'stop' as const, raw: undefined }, usage },
        ],
      }),
    }),
  })
  const engine = await demoEngine({ languageModel: async () => model })

  const turn = await converse(engine, { messages: [user('Hi')] })

  const [stored] = metaOf(engine).chat.turns(1)
  expect(stored).toMatchObject({
    id: turn.turnId,
    inputTokens: 50,
    cacheReadTokens: 30,
    cacheWriteTokens: null,
  })
})

test('a second turn in a themed chat keeps the first turn messages byte for byte, even across a dashboard change', async () => {
  const { model, bodies } = anthropicWire([
    { part: { tool: 'run_query', input: { sql: 'select 1 as n' } } },
    { part: { text: 'First answer.' } },
    { part: { text: 'Second answer.' } },
  ])
  const engine = await demoEngine({ languageModel: async () => model })

  const first = await converse(engine, {
    dashboardId: 'sales',
    themes: THEMES,
    messages: [user('What is my win rate?')],
  })
  const threadId = first.messages.at(-1)!.metadata?.threadId
  await converse(engine, {
    themes: THEMES,
    threadId,
    messages: [...first.messages, user('And outside any dashboard?')],
  })

  expect(bodies).toHaveLength(3)
  expectSamePrefix(bodies[1]!, bodies[2]!)
})

test('later editor turns keep earlier messages byte for byte and only include the draft when it changed', async () => {
  const { model, bodies } = anthropicWire([
    { part: { tool: 'run_query', input: { sql: 'select 1 as n' } } },
    { part: { text: 'First.' } },
    { part: { text: 'Second.' } },
    { part: { text: 'Third.' } },
    { part: { text: 'Fourth.' } },
  ])
  const engine = await demoEngine({ languageModel: async () => model })

  const first = await converse(engine, {
    dashboardId: 'sales',
    editor: { selected: 'won_revenue' },
    themes: THEMES,
    messages: [user('First ask')],
  })
  const threadId = first.messages.at(-1)!.metadata?.threadId
  const second = await converse(engine, {
    dashboardId: 'sales',
    editor: { selected: 'stalled_deals' },
    themes: THEMES,
    threadId,
    messages: [...first.messages, user('Second ask without editing draft')],
  })
  await engine.editDashboardDraft(owner, 'sales', { kind: 'settings', title: 'Pipeline' })
  const third = await converse(engine, {
    dashboardId: 'sales',
    editor: { selected: 'stalled_deals' },
    themes: THEMES,
    threadId,
    messages: [...second.messages, user('Third ask after editing draft')],
  })
  await converse(engine, {
    dashboardId: 'sales',
    editor: {},
    themes: THEMES,
    threadId,
    messages: [...third.messages, user('Fourth ask without editing again')],
  })

  expect(bodies).toHaveLength(5)
  expectSamePrefix(bodies[1]!, bodies[2]!)
  expectSamePrefix(bodies[2]!, bodies[3]!)
  expectSamePrefix(bodies[3]!, bodies[4]!)
  expect(messageText(bodies[2]!.messages.at(-1)!)).not.toContain('The draft as this message was sent')
  expect(messageText(bodies[3]!.messages.at(-1)!)).toContain('"title":"Pipeline"')
  expect(messageText(bodies[4]!.messages.at(-1)!)).not.toContain('The draft as this message was sent')
})
