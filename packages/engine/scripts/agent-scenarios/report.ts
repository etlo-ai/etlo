import { join } from 'node:path'
import type { Ending, Judgement, Outcome, Scenario } from './scenario.ts'

export interface Measures {
  toolCalls: number
  saves: number
  failedSaves: number
  tests: number
  seconds: number
  inputTokens: number
  outputTokens: number
}

interface CheckResult {
  says: string
  judgement: Judgement
}

interface NoteResult {
  doubt: string
  judgement: Judgement
}

export interface ScenarioRun {
  ending: Ending
  checks: CheckResult[]
  notes: NoteResult[]
  measures: Measures
}

interface ShownNote {
  note: string
  found: string
}

export interface ScenarioRuns {
  scenario: string
  resultFiles: string
  runs: ScenarioRun[]
}

export interface ReportMetadata {
  provider: string
  model?: string
  description?: string
}

const SAVE_TOOLS = new Set([
  'save_connector',
  'save_stream',
  'save_model',
  'save_dashboard',
  'save_metric',
  'save_project_context',
  'add_block',
  'update_block',
  'set_filter',
])
const FOUND_LENGTH = 240
const INDENT = '      '

function isFailedSave(call: Outcome['calls'][number]): boolean {
  if (!SAVE_TOOLS.has(call.tool)) return false
  if (call.state === 'output-error') return true
  const out = call.output
  if (typeof out !== 'object' || out === null) return false
  const rec = out as Record<string, unknown>
  return rec.saved === false || rec.applied === false || (Array.isArray(rec.errors) && rec.errors.length > 0)
}

export function measuresOf(outcome: Outcome): Measures {
  return {
    toolCalls: outcome.calls.length,
    saves: outcome.calls.filter((call) => SAVE_TOOLS.has(call.tool)).length,
    failedSaves: outcome.calls.filter(isFailedSave).length,
    tests: outcome.calls.filter((call) => call.tool === 'test_connector').length,
    seconds: outcome.seconds,
    inputTokens: outcome.usage.reduce((sum, turn) => sum + (turn.inputTokens ?? 0), 0),
    outputTokens: outcome.usage.reduce((sum, turn) => sum + (turn.outputTokens ?? 0), 0),
  }
}

export function runOf(scenario: Scenario, outcome: Outcome): ScenarioRun {
  return {
    ending: outcome.ending,
    checks: scenario.checks.map((check) => ({ says: check.says, judgement: check.judge(outcome) })),
    notes: scenario.notes.map((note) => ({ doubt: note.doubt, judgement: note.judge(outcome) })),
    measures: measuresOf(outcome),
  }
}

const shownNotes = (run: ScenarioRun): ShownNote[] =>
  run.notes.flatMap(({ doubt, judgement }) =>
    judgement.passed ? [] : [{ note: doubt, found: judgement.found }],
  )

export const resultFileOf = (outcome: Outcome, run: ScenarioRun) => ({ ...outcome, notes: shownNotes(run) })

export function resultFile(dir: string, scenario: string, run: number, repeat: number) {
  return join(dir, repeat === 1 ? `${scenario}.json` : `${scenario}.${run}.json`)
}

export function resultFiles(dir: string, scenario: string, repeat: number) {
  return join(dir, repeat === 1 ? `${scenario}.json` : `${scenario}.{1..${repeat}}.json`)
}

const runPassed = (run: ScenarioRun) =>
  run.ending.kind === 'answered' && run.checks.every((check) => check.judgement.passed)

export const everyRunPassed = (scenarios: ScenarioRuns[]) =>
  scenarios.every((scenario) => scenario.runs.every(runPassed))

function tokens(count: number) {
  if (count >= 10_000) return `${Math.round(count / 1000)}k`
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`
  return String(count)
}

function range(values: number[], format: (value: number) => string = String) {
  const low = Math.min(...values)
  const high = Math.max(...values)
  return low === high ? format(low) : `${format(low)}–${format(high)}`
}

function counted(values: number[], singular: string, plural: string) {
  const said = range(values)
  return `${said} ${said === '1' ? singular : plural}`
}

function savesSummary(runs: ScenarioRun[]) {
  const saves = runs.map((run) => run.measures.saves)
  const failed = runs.map((run) => run.measures.failedSaves)
  const base = counted(saves, 'save', 'saves')
  return Math.max(...failed) > 0 ? `${base} (${range(failed)} failed)` : base
}

function measuresLine(runs: ScenarioRun[]) {
  const all = (pick: (measures: Measures) => number) => runs.map((run) => pick(run.measures))
  return [
    counted(
      all((m) => m.toolCalls),
      'call',
      'calls',
    ),
    savesSummary(runs),
    counted(
      all((m) => m.tests),
      'test',
      'tests',
    ),
    `${range(all((m) => m.seconds))} s`,
    `${range(
      all((m) => m.inputTokens),
      tokens,
    )} in, ${range(
      all((m) => m.outputTokens),
      tokens,
    )} out`,
  ].join(' · ')
}

const cut = (text: string) => (text.length > FOUND_LENGTH ? `${text.slice(0, FOUND_LENGTH)}…` : text)

function findingLines(run: ScenarioRun, label: string) {
  const lines: string[] = []
  if (run.ending.kind === 'failed') {
    lines.push(`${INDENT}${label}! the turn failed: ${run.ending.error.split('\n')[0]}`)
  }
  for (const { says, judgement } of run.checks) {
    if (!judgement.passed) lines.push(`${INDENT}${label}✗ ${says}: found ${cut(judgement.found)}`)
  }
  for (const { note, found } of shownNotes(run)) lines.push(`${INDENT}${label}note: ${note}: ${cut(found)}`)
  return lines
}

function scenarioLines({ scenario, resultFiles, runs }: ScenarioRuns, nameWidth: number) {
  const passed = runs.filter(runPassed).length
  const verdict = passed === runs.length ? 'PASS' : 'FAIL'
  const [only] = runs
  const tally =
    runs.length === 1 && only
      ? `${only.checks.filter((check) => check.judgement.passed).length}/${only.checks.length} checks`
      : `${passed}/${runs.length} runs passed`
  const head = `${verdict}  ${scenario.padEnd(nameWidth)}  ${tally} · ${measuresLine(runs)} · ${resultFiles}`
  const failures = runs.flatMap((run, index) =>
    findingLines(run, runs.length === 1 ? '' : `run ${index + 1} `),
  )
  return [head, ...failures]
}

export function reportLines(scenarios: ScenarioRuns[], meta?: ReportMetadata) {
  const nameWidth = Math.max(...scenarios.map((runs) => runs.scenario.length))
  const repeated = scenarios.some((runs) => runs.runs.length > 1)
  const passed = scenarios.filter((runs) => runs.runs.every(runPassed)).length
  const summary = `${passed} of ${scenarios.length} scenarios passed${repeated ? ' every run' : ''}.`
  const header = meta
    ? [
        `Provider: ${meta.provider}${meta.model ? ` · Model: ${meta.model}` : ''}${meta.description ? ` (${meta.description})` : ''}`,
        '',
      ]
    : []
  return [...header, ...scenarios.flatMap((runs) => scenarioLines(runs, nameWidth)), '', summary]
}
