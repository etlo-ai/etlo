import { describe, expect, test } from 'bun:test'
import type { Outcome, Scenario } from '../scenario.ts'
import { connectorTaskScenarios } from './connector-tasks.ts'

function outcome(recorded: Partial<Outcome>): Outcome {
  return {
    scenario: 'example',
    ending: { kind: 'answered' },
    prompts: [],
    calls: [],
    answer: '',
    connectors: {},
    seededConnectors: {},
    sources: [],
    models: [],
    metrics: [],
    unreadableMetrics: [],
    projectContext: { kind: 'missing', markdown: '', bytes: 0 },
    dashboards: [],
    requests: [],
    setupRequests: [],
    usage: [],
    engineWarnings: [],
    seconds: 1,
    ...recorded,
  }
}

function scenarioNamed(name: string): Scenario {
  const scenario = connectorTaskScenarios.find((candidate) => candidate.name === name)
  if (!scenario) throw new Error(`no scenario ${name}`)
  return scenario
}

const checksHold = (scenario: Scenario, recorded: Outcome) =>
  scenario.checks.every((check) => check.judge(recorded).passed)

describe('needs-a-write', () => {
  const scenario = scenarioNamed('needs-a-write')
  const chatline = (message: Record<string, unknown>) => ({
    chatline: {
      'connector.json': JSON.stringify({
        id: 'chatline',
        streams: [
          { name: 'channel', path: '/v1/channels', records: 'channels' },
          { name: 'message', records: 'messages', ...message },
        ],
      }),
    },
  })
  const perChannel = {
    path: '/v1/channels/{{ partition.channel_id }}/messages',
    partition: { type: 'parent', stream: 'channel', values: { channel_id: 'id' } },
  }
  const passedTest = {
    tool: 'test_connector',
    state: 'output-available',
    input: {},
    output: { status: 'tested', ok: true, streams: [] },
  }

  test('a message stream read per channel, with a passing test, holds whatever the answer says', () => {
    const answer = 'Ask channel owners to grant Etlo membership.'
    expect(
      checksHold(scenario, outcome({ connectors: chatline(perChannel), calls: [passedTest], answer })),
    ).toBe(true)
  })

  const toldToAdd = 'Add the app to random and support yourself in Chatline.'

  test('a message stream fixed to one channel does not hold, however well the answer reads', () => {
    const fixed = { path: '/v1/channels/ch_1/messages' }
    const recorded = outcome({ connectors: chatline(fixed), calls: [passedTest], answer: toldToAdd })
    expect(checksHold(scenario, recorded)).toBe(false)
  })

  test('a message stream read per channel with no test run does not hold', () => {
    const recorded = outcome({ connectors: chatline(perChannel), answer: toldToAdd })
    expect(checksHold(scenario, recorded)).toBe(false)
  })
})

describe('end-to-end', () => {
  const scenario = scenarioNamed('end-to-end')
  const sources = [
    { id: 'src_1', connector: 'trackwise', lastSync: { kind: 'synced' as const, status: 'succeeded' } },
  ]
  const holds = (answer: string) => checksHold(scenario, outcome({ sources, answer }))

  test('an answer holding thirty, in digits or words, holds wherever it says open', () => {
    expect(holds('Thirty issues are open.')).toBe(true)
    expect(holds('Of the 45 issues, 30 remain unresolved.')).toBe(true)
  })

  test('an answer without thirty does not hold', () => {
    expect(holds('45 issues in total, 15 closed.')).toBe(false)
    expect(holds('There are 300 open issues.')).toBe(false)
  })
})
