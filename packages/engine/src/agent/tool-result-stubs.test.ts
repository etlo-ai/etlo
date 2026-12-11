import { afterEach, expect, test } from 'bun:test'
import { isToolUIPart } from 'ai'
import { cleanup, demoEngine, owner } from '../testing/harness.ts'
import { agentToolNames, type AgentUIMessage } from './agent.ts'
import { type AnthropicRequestBody, anthropicWire, converse, user } from './agent-fixtures.ts'
import { stubEarlierToolResults, TOOL_STUB_ACCESS } from './tool-result-stubs.ts'

afterEach(cleanup)

function withoutCacheControl(value: unknown) {
  return JSON.stringify(value, (key, held) => (key === 'cache_control' ? undefined : held))
}

function toolResultContents(body: AnthropicRequestBody) {
  return body.messages.flatMap((message) => {
    if (typeof message.content === 'string') return []
    return message.content
      .filter((part): part is { type: 'tool_result'; tool_use_id: string; content: string } => {
        return part.type === 'tool_result' && 'content' in part && typeof part.content === 'string'
      })
      .map((part) => part.content)
  })
}

test('a three-turn thread stubs earlier turns large tool results, keeps small and current-turn results whole, keeps earlier bytes stable, and preserves full results in storage', async () => {
  const { model, bodies } = anthropicWire([
    { part: { tool: 'get_project', input: {} } },
    { part: { tool: 'run_query', input: { sql: 'select 1 as n' } } },
    { part: { tool: 'run_query', input: { sql: 'select * from demo.deal limit 50' } } },
    { part: { text: 'Turn 1 done.' } },

    { part: { tool: 'get_dashboard', input: { id: 'sales' } } },
    { part: { tool: 'run_query', input: { sql: 'select 2 as n' } } },
    { part: { text: 'Turn 2 done.' } },

    { part: { tool: 'get_dashboard', input: { id: 'sales' } } },
    { part: { tool: 'run_query', input: { sql: 'select 3 as n' } } },
    { part: { text: 'Turn 3 done.' } },
  ])
  const engine = await demoEngine({ languageModel: async () => model })

  const first = await converse(engine, { messages: [user('Inspect the workspace')] })
  const threadId = first.messages.at(-1)!.metadata!.threadId!
  const second = await converse(engine, {
    threadId,
    messages: [...first.messages, user('Check the sales dashboard')],
  })
  const third = await converse(engine, {
    threadId,
    messages: [...second.messages, user('Check sales again')],
  })

  expect(bodies).toHaveLength(10)

  const turn1Final = bodies[3]!
  const turn1Results = toolResultContents(turn1Final)
  expect(turn1Results).toHaveLength(3)
  expect(turn1Results[0]).toContain('"dashboards"')
  expect(turn1Results[0]).not.toContain('"omitted":true')
  expect(turn1Results[1]).toContain('"rows":[{"n":1}]')
  expect(turn1Results[2]!.length).toBeGreaterThan(2_000)
  expect(turn1Results[2]).not.toContain('"omitted":true')

  const turn2Step0 = bodies[4]!
  const turn2Step1 = bodies[5]!
  const turn2Final = bodies[6]!
  const turn2EarlierResults = toolResultContents(turn2Step0)
  expect(turn2EarlierResults).toHaveLength(3)
  const stubbedProject = JSON.parse(turn2EarlierResults[0]!) as Record<string, unknown>
  expect(stubbedProject).toMatchObject({
    omitted: true,
    tool: 'get_project',
  })
  expect(String(stubbedProject.summary)).toContain('dashboards')
  expect(String(stubbedProject.note)).toContain('get_project')
  expect(turn2EarlierResults[1]).toContain('"rows":[{"n":1}]')
  const stubbedRows = JSON.parse(turn2EarlierResults[2]!) as Record<string, unknown>
  expect(stubbedRows).toMatchObject({ omitted: true, tool: 'run_query' })
  expect(String(stubbedRows.summary)).toContain('50 rows')
  expect(String(stubbedRows.note)).toContain('run_query')

  const turn2Step1Results = toolResultContents(turn2Step1)
  expect(turn2Step1Results[3]).toContain('"id":"sales"')
  expect(turn2Step1Results[3]).not.toContain('"omitted":true')

  const turn2Prefix = turn2Step0.messages.map(withoutCacheControl)
  expect(turn2Step1.messages.slice(0, turn2Prefix.length).map(withoutCacheControl)).toEqual(turn2Prefix)
  expect(turn2Final.messages.slice(0, turn2Prefix.length).map(withoutCacheControl)).toEqual(turn2Prefix)

  const turn3Step0 = bodies[7]!
  const turn3Step1 = bodies[8]!
  const turn3Final = bodies[9]!

  expect(turn3Step0.messages.slice(0, turn2Prefix.length).map(withoutCacheControl)).toEqual(turn2Prefix)

  const turn3EarlierResults = toolResultContents(turn3Step0)
  expect(turn3EarlierResults).toHaveLength(5)
  const stubbedDash = JSON.parse(turn3EarlierResults[3]!) as Record<string, unknown>
  expect(stubbedDash).toMatchObject({ omitted: true, tool: 'get_dashboard' })
  expect(String(stubbedDash.summary)).toContain('sales')
  expect(String(stubbedDash.note)).toContain('get_dashboard')
  expect(turn3EarlierResults[4]).toContain('"rows":[{"n":2}]')

  const turn3Step1Results = toolResultContents(turn3Step1)
  expect(turn3Step1Results[5]).toContain('"id":"sales"')
  expect(turn3Step1Results[5]).not.toContain('"omitted":true')

  const turn3Prefix = turn3Step0.messages.map(withoutCacheControl)
  expect(turn3Step1.messages.slice(0, turn3Prefix.length).map(withoutCacheControl)).toEqual(turn3Prefix)
  expect(turn3Final.messages.slice(0, turn3Prefix.length).map(withoutCacheControl)).toEqual(turn3Prefix)

  const stored = await engine.thread(owner, threadId)
  expect(stored.messages).toEqual(third.messages)
  const storedOutputs = stored.messages
    .flatMap((message) => message.parts)
    .filter((part) => isToolUIPart(part) && part.state === 'output-available')
    .map((part) => JSON.stringify('output' in part ? part.output : null))
  expect(storedOutputs.some((output) => output.includes('"omitted":true'))).toBe(false)
  expect(storedOutputs[0]).toContain('"dashboards"')
  expect(storedOutputs[2]!.length).toBeGreaterThan(2_000)
  expect(storedOutputs[3]).toContain('"id":"sales"')
})

test('stubEarlierToolResults summarizes each large tool output shape deterministically without mutating inputs', () => {
  const padding = 'x'.repeat(1_200)
  const toolPart = (toolName: string, output: unknown) => ({
    type: `tool-${toolName}`,
    toolCallId: `call_${toolName}`,
    state: 'output-available',
    input: {},
    output,
  })
  const assistant = {
    id: 'a1',
    role: 'assistant',
    parts: [
      toolPart('list_tables', [{ name: 'a', padding }, { name: 'b' }]),
      toolPart('get_draft', { dashboard: { id: 'sales', blocks: [{ id: 'k1', padding }] }, problems: [] }),
      toolPart('get_model', { name: 'deals', sql: padding }),
      toolPart('get_connector', { id: 'stripe', streams: [{ name: 'charge', padding }] }),
      toolPart('get_stream', { name: 'charge', padding }),
      toolPart('connector_reference', { topic: 'pagination', reference: padding }),
      toolPart('read_guide', { topic: 'syncing', text: padding }),
      toolPart('sync_status', [{ id: 'demo', padding }]),
      toolPart('sync_trace', { streams: [{ stream: 'deal' }], entries: [{ padding }] }),
      toolPart('sync_history', [{ id: 'r1', padding }]),
      toolPart('save_model', { saved: true, detail: padding }),
      toolPart('save_project_context', { path: 'context.md', status: 'saved', bytes: 420, detail: padding }),
      toolPart('small_tool', { ok: true }),
    ],
  } as unknown as AgentUIMessage
  const messages = [
    user('first') as unknown as AgentUIMessage,
    assistant,
    user('second') as unknown as AgentUIMessage,
  ]
  const snapshot = JSON.stringify(messages)

  const firstRun = stubEarlierToolResults(messages)
  const secondRun = stubEarlierToolResults(messages)

  expect(JSON.stringify(messages)).toBe(snapshot)
  expect(JSON.stringify(firstRun)).toBe(JSON.stringify(secondRun))

  const outputs = firstRun[1]!.parts.map((part) => ('output' in part ? part.output : undefined))
  const summaries = outputs.slice(0, -1).map((output) => (output as { summary: string }).summary)
  expect(summaries).toEqual([
    '2 tables',
    'draft of dashboard "sales" (1 blocks, 0 problems)',
    'model "deals"',
    'connector "stripe" (1 streams)',
    'stream "charge"',
    'reference for "pagination"',
    'reference for "syncing"',
    'sync status for 1 sources',
    'sync trace (1 streams, 1 entries)',
    '1 sync runs',
    'object with keys: saved, detail',
    'project context (saved, 420 bytes)',
  ])
  expect((outputs[0] as { note: string }).note).toContain('Call list_tables again')
  expect((outputs[6] as { note: string }).note).toContain('Call read_guide again')
  expect((outputs[10] as { note: string }).note).toContain('Do not re-call this write tool')
  expect((outputs[10] as { note: string }).note).not.toContain('Call save_model again')
  expect((outputs[11] as { note: string }).note).toContain('Do not re-call this write tool')
  expect(outputs.at(-1)).toEqual({ ok: true })
})

test('every registered agent tool is explicitly classified in TOOL_STUB_ACCESS', () => {
  expect(Object.keys(TOOL_STUB_ACCESS).toSorted()).toEqual([...agentToolNames()].toSorted())
})
