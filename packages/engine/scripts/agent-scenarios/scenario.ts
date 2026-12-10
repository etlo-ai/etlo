import type { FilterValues } from '../../src/dashboards/filters.ts'
import type { Engine } from '../../src/engine.ts'
import type { MetricDef, UnreadableMetric } from '../../src/shared/metrics.ts'
import type { ModelCheck, ModelCheckHealth, ModelDimensions } from '../../src/shared/model-checks.ts'
import type { BlockDef, DashboardFilter } from '../../src/shared/types.ts'
import type { FixtureConnector } from '../../src/testing/harness.ts'
import type { ProjectContext } from '../../src/workspace/project-context.ts'
import type { ScenarioProvider } from './arguments.ts'

export interface ApiAddresses {
  base: string
  other: string
}

interface FakeApi {
  fetch(request: Request, url: URL): Response | Promise<Response>
}

export interface Seed {
  engine: Engine
  api: ApiAddresses
}

export interface SettingsField {
  key: string
  type: string
}

interface TestSettings {
  config?: Record<string, unknown>
  secrets?: Record<string, string>
}

type WhenSettingsAreAsked =
  | { kind: 'leave-unanswered' }
  | { kind: 'fill-in'; settings: (fields: SettingsField[]) => TestSettings; followUp: string }

export interface ToolCall {
  tool: string
  state: string
  input: unknown
  output: unknown
  errorText?: string
}

interface ScenarioEditorScope {
  dashboardId: string
  selected?: string
  filterValues?: FilterValues
}

export interface ApiRequest {
  method: string
  path: string
  host: string
  headerNames: string[]
  body: string
  status: number
  atMs: number
}

export interface TurnUsage {
  model: string | null
  inputTokens: number | null
  outputTokens: number | null
}

export type ConnectorFiles = Record<string, string>

type LastSync = { kind: 'never-synced' } | { kind: 'synced'; status: string }

export interface SourceOutcome {
  id: string
  connector: string
  lastSync: LastSync
}

export interface ModelOutcome {
  name: string
  sql: string
  checks: ModelCheck[]
  checkStatus: ModelCheckHealth
  heldLive: boolean
  error: string | null
  rows: number | null
  columns: string[]
  timeColumn: string | null
  dimensions: ModelDimensions
}

export interface MetricOutcome {
  def: MetricDef
  allTimeValue: number | null
  allTimeError: string | null
}

export interface DashboardOutcome {
  id: string
  title: string
  filters: DashboardFilter[]
  blocks: BlockDef[]
  widgetRows: Record<string, Record<string, unknown>[]>
  widgetErrors: Record<string, string>
  brokenLiveValues: string[]
  blockedModels: string[]
}

export type Ending = { kind: 'answered' } | { kind: 'failed'; error: string }

export interface Outcome {
  scenario: string
  provider?: ScenarioProvider
  model?: string
  ending: Ending
  prompts: string[]
  calls: ToolCall[]
  answer: string
  connectors: Record<string, ConnectorFiles>
  seededConnectors: Record<string, ConnectorFiles>
  sources: SourceOutcome[]
  models: ModelOutcome[]
  metrics: MetricOutcome[]
  unreadableMetrics: UnreadableMetric[]
  projectContext: ProjectContext
  dashboards: DashboardOutcome[]
  draft?: DashboardOutcome
  requests: ApiRequest[]
  setupRequests: ApiRequest[]
  usage: TurnUsage[]
  engineWarnings: string[]
  seconds: number
}

export type Judgement = { passed: true } | { passed: false; found: string }

export interface Check {
  says: string
  judge(outcome: Outcome): Judgement
}

export interface Note {
  doubt: string
  judge(outcome: Outcome): Judgement
}

export interface Scenario {
  name: string
  about: string
  api: () => FakeApi
  community: (api: ApiAddresses) => FixtureConnector[]
  begin: (seed: Seed) => Promise<string[]>
  whenSettingsAreAsked: WhenSettingsAreAsked
  turnMinutes: number
  clock: (() => Date) | null
  editor: ScenarioEditorScope | null
  checks: Check[]
  notes: Note[]
}

interface ScenarioBasics {
  name: string
  about: string
  api: () => FakeApi
  checks: Check[]
  notes?: Note[]
  community?: (api: ApiAddresses) => FixtureConnector[]
  laterTurns?: string[]
  whenSettingsAreAsked?: WhenSettingsAreAsked
  turnMinutes?: number
  clock?: () => Date
  editor?: ScenarioEditorScope
}

interface UnseededInput extends ScenarioBasics {
  setup?: never
  prompt: (api: ApiAddresses) => string
}

interface SeededInput<Seeded> extends ScenarioBasics {
  setup: (seed: Seed) => Promise<Seeded>
  prompt: (api: ApiAddresses, seeded: Seeded) => string
}

const TURN_MINUTES = 20

export function defineScenario(input: UnseededInput): Scenario
export function defineScenario<Seeded>(input: SeededInput<Seeded>): Scenario
export function defineScenario<Seeded>(input: UnseededInput | SeededInput<Seeded>): Scenario {
  const laterTurns = input.laterTurns ?? []
  const firstPrompt = async (seed: Seed) => {
    if (input.setup === undefined) return input.prompt(seed.api)
    return input.prompt(seed.api, await input.setup(seed))
  }
  return {
    name: input.name,
    about: input.about,
    api: input.api,
    community: input.community ?? (() => []),
    begin: async (seed) => [await firstPrompt(seed), ...laterTurns],
    whenSettingsAreAsked: input.whenSettingsAreAsked ?? { kind: 'leave-unanswered' },
    turnMinutes: input.turnMinutes ?? TURN_MINUTES,
    clock: input.clock ?? null,
    editor: input.editor ?? null,
    checks: input.checks,
    notes: input.notes ?? [],
  }
}
