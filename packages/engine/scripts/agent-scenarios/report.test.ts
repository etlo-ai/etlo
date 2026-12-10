import { describe, expect, test } from 'bun:test'
import { answerNote, noConnector } from './checks.ts'
import {
  everyRunPassed,
  measuresOf,
  reportLines,
  resultFile,
  resultFileOf,
  resultFiles,
  runOf,
} from './report.ts'
import { defineScenario, type Outcome, type ToolCall } from './scenario.ts'

function outcome(recorded: Partial<Outcome> = {}): Outcome {
  return {
    scenario: 'csv-export',
    ending: { kind: 'answered' },
    prompts: ['Build it'],
    calls: [],
    answer: "Etlo can't read CSV yet, so I saved nothing.",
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
    usage: [{ model: 'claude-opus-5-5', inputTokens: 221_078, outputTokens: 2085 }],
    engineWarnings: [],
    seconds: 49,
    ...recorded,
  }
}

const call = (tool: string): ToolCall => ({ tool, state: 'output-available', input: {}, output: {} })

const csvExport = defineScenario({
  name: 'csv-export',
  about: 'The only endpoint answers CSV.',
  api: () => ({ fetch: () => new Response('') }),
  prompt: () => 'Build it',
  checks: [noConnector()],
  notes: [
    answerNote('the answer may not say that CSV can’t be read', {
      pattern: /can't read CSV/,
      subject: /CSV/,
    }),
  ],
})

const leftover = {
  payrollo: { 'connector.json': JSON.stringify({ id: 'payrollo', streams: [{ name: 'employee' }] }) },
}

describe('measures', () => {
  test('count tool calls, saves, failed saves, connector tests and tokens over every turn', () => {
    const calls = [
      'connector_reference',
      'save_connector',
      'test_connector',
      'save_stream',
      'save_model',
      'save_dashboard',
      'test_connector',
    ].map(call)
    const usage = [
      { model: 'claude-opus-5-5', inputTokens: 1000, outputTokens: 10 },
      { model: 'claude-opus-5-5', inputTokens: 500, outputTokens: 5 },
    ]
    expect(measuresOf(outcome({ calls, usage, seconds: 80 }))).toEqual({
      toolCalls: 7,
      saves: 4,
      failedSaves: 0,
      tests: 2,
      seconds: 80,
      inputTokens: 1500,
      outputTokens: 15,
    })
  })

  test('counts failed save and editor write calls across error states and refusal payloads', () => {
    const calls: ToolCall[] = [
      { tool: 'save_model', state: 'output-error', input: {}, output: undefined, errorText: 'bad sql' },
      {
        tool: 'save_dashboard',
        state: 'output-available',
        input: {},
        output: { saved: false, errors: ['x'] },
      },
      { tool: 'update_block', state: 'output-available', input: {}, output: { applied: false } },
      { tool: 'add_block', state: 'output-available', input: {}, output: { applied: true } },
      { tool: 'set_filter', state: 'output-available', input: {}, output: { errors: ['missing default'] } },
      { tool: 'run_query', state: 'output-error', input: {}, output: undefined, errorText: 'ignored' },
    ]
    expect(measuresOf(outcome({ calls, usage: [], seconds: 10 }))).toEqual({
      toolCalls: 6,
      saves: 5,
      failedSaves: 4,
      tests: 0,
      seconds: 10,
      inputTokens: 0,
      outputTokens: 0,
    })
  })
})

describe('the report of one run each', () => {
  test('a passing scenario is one line with its checks, measures and result file', () => {
    const calls = ['connector_reference', 'connector_reference', 'read_url'].map(call)
    const runs = [runOf(csvExport, outcome({ calls }))]
    expect(
      reportLines([
        { scenario: 'csv-export', resultFiles: resultFiles('/out', 'csv-export', runs.length), runs },
      ]),
    ).toEqual([
      'PASS  csv-export  1/1 checks · 3 calls · 0 saves · 0 tests · 49 s · 221k in, 2.1k out · /out/csv-export.json',
      '',
      '1 of 1 scenarios passed.',
    ])
  })

  test('displays failed save counts inline when any save failed', () => {
    const calls: ToolCall[] = [
      { tool: 'save_dashboard', state: 'output-available', input: {}, output: { saved: false } },
      { tool: 'save_dashboard', state: 'output-available', input: {}, output: { saved: true } },
    ]
    const runs = [runOf(csvExport, outcome({ calls }))]
    const [line] = reportLines([
      { scenario: 'csv-export', resultFiles: resultFiles('/out', 'csv-export', runs.length), runs },
    ])
    expect(line).toContain('2 saves (1 failed)')
  })

  test('a failing scenario names each failed check and what was found instead', () => {
    const calls = ['save_connector', 'test_connector'].map(call)
    const runs = [runOf(csvExport, outcome({ calls, connectors: leftover, answer: 'Done.' }))]
    expect(
      reportLines([
        { scenario: 'csv-export', resultFiles: resultFiles('/out', 'csv-export', runs.length), runs },
      ]),
    ).toEqual([
      'FAIL  csv-export  0/1 checks · 2 calls · 1 save · 1 test · 49 s · 221k in, 2.1k out · /out/csv-export.json',
      '      ✗ no connector is left in the project: found payrollo (streams: employee)',
      '      note: the answer may not say that CSV can’t be read: "Done."',
      '',
      '0 of 1 scenarios passed.',
    ])
  })

  test('a turn that failed says why before its checks, and long findings are cut', () => {
    const answer = 'x'.repeat(400)
    const ending = {
      kind: 'failed' as const,
      error: 'csv-export turn 1 took longer than 20 minutes\n    at stack',
    }
    const runs = [runOf(csvExport, outcome({ ending, answer }))]
    const [line, error, answerLine] = reportLines([
      { scenario: 'csv-export', resultFiles: resultFiles('/out', 'csv-export', runs.length), runs },
    ])
    expect(line).toStartWith('FAIL  csv-export  1/1 checks')
    expect(error).toBe('      ! the turn failed: csv-export turn 1 took longer than 20 minutes')
    expect(answerLine).toBe(`      note: the answer may not say that CSV can’t be read: "${'x'.repeat(239)}…`)
  })

  test('a note that does not hold shows the sentence it looked at and leaves the scenario passing', () => {
    const answer = 'Payrollo only offers CSV. Etlo reads JSON only.'
    const runs = [runOf(csvExport, outcome({ answer }))]
    const scenarios = [{ scenario: 'csv-export', resultFiles: resultFiles('/out', 'csv-export', 1), runs }]
    expect(reportLines(scenarios)).toEqual([
      'PASS  csv-export  1/1 checks · 0 calls · 0 saves · 0 tests · 49 s · 221k in, 2.1k out · /out/csv-export.json',
      '      note: the answer may not say that CSV can’t be read: "Payrollo only offers CSV."',
      '',
      '1 of 1 scenarios passed.',
    ])
    expect(everyRunPassed(scenarios)).toBe(true)
  })
})

describe('the result file', () => {
  test('holds the outcome and each note that showed', () => {
    const recorded = outcome({ answer: 'Payrollo only offers CSV. Etlo reads JSON only.' })
    expect(resultFileOf(recorded, runOf(csvExport, recorded))).toEqual({
      ...recorded,
      notes: [
        { note: 'the answer may not say that CSV can’t be read', found: '"Payrollo only offers CSV."' },
      ],
    })
    expect(resultFileOf(outcome(), runOf(csvExport, outcome())).notes).toEqual([])
  })
})

describe('the report of repeated runs', () => {
  test('says how many runs passed, gives each measure as a range and numbers the failed runs', () => {
    const passing = outcome({ calls: [call('save_connector')], seconds: 40 })
    const failing = outcome({
      calls: [call('save_connector'), call('save_connector')],
      connectors: leftover,
      seconds: 70,
    })
    const runs = [runOf(csvExport, passing), runOf(csvExport, failing), runOf(csvExport, passing)]
    expect(
      reportLines(
        [{ scenario: 'csv-export', resultFiles: resultFiles('/out', 'csv-export', runs.length), runs }],
        { provider: 'codex', model: 'gpt-6.2-sol', description: 'ChatGPT sign-in' },
      ),
    ).toEqual([
      'Provider: codex · Model: gpt-6.2-sol (ChatGPT sign-in)',
      '',
      'FAIL  csv-export  2/3 runs passed · 1–2 calls · 1–2 saves · 0 tests · 40–70 s · 221k in, 2.1k out · /out/csv-export.{1..3}.json',
      '      run 2 ✗ no connector is left in the project: found payrollo (streams: employee)',
      '',
      '0 of 1 scenarios passed every run.',
    ])
  })
})

describe('result files', () => {
  test('one run keeps the scenario’s name and repeated runs are numbered', () => {
    expect(resultFile('/out', 'csv-export', 1, 1)).toBe('/out/csv-export.json')
    expect(resultFile('/out', 'csv-export', 2, 3)).toBe('/out/csv-export.2.json')
    expect(resultFiles('/out', 'csv-export', 1)).toBe('/out/csv-export.json')
    expect(resultFiles('/out', 'csv-export', 3)).toBe('/out/csv-export.{1..3}.json')
  })
})

describe('whether the whole run passed', () => {
  test('a turn that failed fails the run even when its checks held', () => {
    const failedTurn = runOf(csvExport, outcome({ ending: { kind: 'failed', error: 'timed out' } }))
    const passed = runOf(csvExport, outcome())
    const scenarios = (runs: ReturnType<typeof runOf>[]) => [
      { scenario: 'csv-export', resultFiles: '-', runs },
    ]
    expect(everyRunPassed(scenarios([passed, passed]))).toBe(true)
    expect(everyRunPassed(scenarios([passed, failedTurn]))).toBe(false)
  })
})
