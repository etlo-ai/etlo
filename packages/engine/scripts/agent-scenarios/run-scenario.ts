import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { errorMessage, redact } from '@etlo/connector-sdk'
import type { FinishReason } from 'ai'
import type { AgentTurnRequest } from '../../src/agent/agent-turn.ts'
import type { Engine } from '../../src/engine.ts'
import type { UnreadableMetric } from '../../src/shared/metrics.ts'
import {
  cleanup,
  communityFixture,
  openTestEngine,
  owner,
  recordingLogger,
  serveTestEngine,
} from '../../src/testing/harness.ts'
import type { ProjectContext } from '../../src/workspace/project-context.ts'
import { type AgentModel, signInFolders } from './agent-model.ts'
import { dashboardsOf, draftOf, metricsOf, modelsOf, projectContextOf } from './outcome-state.ts'
import type {
  ApiAddresses,
  ApiRequest,
  ConnectorFiles,
  DashboardOutcome,
  Ending,
  MetricOutcome,
  ModelOutcome,
  Outcome,
  Scenario,
  SettingsField,
  SourceOutcome,
  TurnUsage,
} from './scenario.ts'
import { connectorAskingForSettings, transcriptOf } from './transcript.ts'

const BODY_LENGTH = 2000
const IDLE_TIMEOUT_S = 120

type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

interface ThreadRun {
  messages: unknown[]
  threadId: string | undefined
  usage: TurnUsage[]
}

async function connectorFiles(root: string) {
  const connectors: Record<string, ConnectorFiles> = {}
  const folder = join(root, 'connectors')
  const ids = await readdir(folder).catch(() => [])
  for (const id of ids) {
    const files: ConnectorFiles = {}
    for (const name of await readdir(join(folder, id))) {
      files[name] = await readFile(join(folder, id, name), 'utf8')
    }
    connectors[id] = files
  }
  return connectors
}

async function sourcesOf(engine: Engine): Promise<SourceOutcome[]> {
  const sources = await engine.sourceList(owner)
  return Promise.all(
    sources.map(async (source) => {
      const [last] = await engine.syncHistory(owner, source.id, 1)
      const lastSync = last
        ? { kind: 'synced' as const, status: last.status }
        : { kind: 'never-synced' as const }
      return { id: source.id, connector: source.connector, lastSync }
    }),
  )
}

const userMessage = (text: string) => ({
  id: crypto.randomUUID(),
  role: 'user',
  parts: [{ type: 'text', text }],
})

const MINUTE_MS = 60_000

interface FinishedTurn {
  threadId: string
  messages: unknown[]
  usage: TurnUsage
  ending: Ending
}

const CUT_OFF: Record<Exclude<FinishReason, 'stop'>, string> = {
  length: 'the model ran out of output',
  'content-filter': "the provider's content filter stopped the model",
  'tool-calls': 'it stopped at its step limit after a tool call',
  error: 'the model ended in an error',
  interrupted: 'the model was interrupted',
  other: 'the model ended for a reason it gave no name',
}

function planLimitNextStep(model: AgentModel) {
  const envVar =
    (model.kind === 'cli-sign-in' && model.runsOn === 'chatgpt') ||
    (model.kind === 'api-key' && model.provider === 'openai')
      ? 'OPENAI_API_KEY'
      : 'ANTHROPIC_API_KEY'
  return `Wait until the plan's usage window resets and run this again, or set ${envVar} to run on an API key.`
}

interface TurnEnd {
  errors: string[]
  stopped: { kind: 'no' } | { kind: 'yes'; reason: string }
  finishReason: FinishReason | undefined
  failure: 'none' | 'usage-limit'
}

const reachedUsageLimit = (metadata: unknown) => isObject(metadata) && metadata.failure === 'usage_limit'

const secretsOf = (model: AgentModel): Record<string, string> =>
  model.kind === 'api-key' ? { apiKey: model.apiKey } : {}

const failedEnding = (error: unknown, model: AgentModel): Ending => ({
  kind: 'failed',
  error: redact(errorMessage(error), secretsOf(model)),
})

function endingOf({ errors, stopped, finishReason, failure }: TurnEnd, model: AgentModel): Ending {
  if (errors.length > 0) {
    const said = `the turn ended in an error: ${errors.join('; ')}`
    return {
      kind: 'failed',
      error: failure === 'usage-limit' ? `${said} ${planLimitNextStep(model)}` : said,
    }
  }
  if (stopped.kind === 'yes') {
    return { kind: 'failed', error: `the turn was stopped before it ended: ${stopped.reason}` }
  }
  if (finishReason === undefined || finishReason === 'stop') return { kind: 'answered' }
  return {
    kind: 'failed',
    error: `the turn was cut off: ${CUT_OFF[finishReason]} (finish reason ${finishReason})`,
  }
}

async function readTurn(engine: Engine, request: AgentTurnRequest, model: AgentModel): Promise<FinishedTurn> {
  const turn = await engine.streamAgentTurn(owner, request)
  const end: TurnEnd = { errors: [], stopped: { kind: 'no' }, finishReason: undefined, failure: 'none' }
  for await (const chunk of turn.stream) {
    if (chunk.type === 'error') end.errors.push(chunk.errorText)
    if (chunk.type === 'message-metadata' && reachedUsageLimit(chunk.messageMetadata)) {
      end.failure = 'usage-limit'
    }
    if (chunk.type === 'abort') end.stopped = { kind: 'yes', reason: chunk.reason ?? 'no reason given' }
    if (chunk.type === 'finish') end.finishReason = chunk.finishReason
  }
  const { messages, usage } = await turn.ended
  return { threadId: turn.threadId, messages, usage, ending: endingOf(end, model) }
}

interface TurnOptions {
  deadlineMs: number
  model: AgentModel
}

export async function finishedTurn(
  engine: Engine,
  request: AgentTurnRequest,
  { deadlineMs, model }: TurnOptions,
): Promise<FinishedTurn> {
  const stop = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      stop.abort()
      reject(
        new Error(
          `the turn took longer than ${deadlineMs / MINUTE_MS} minutes and was stopped. Rerun it with --only to ` +
            "see whether it stalls again, or raise the scenario's turnMinutes if the task needs longer",
        ),
      )
    }, deadlineMs)
  })
  try {
    const signal = request.signal ? AbortSignal.any([request.signal, stop.signal]) : stop.signal
    const turn = await Promise.race([readTurn(engine, { ...request, signal }, model), late])
    if (turn.ending.kind === 'answered') return turn
    return { ...turn, ending: failedEnding(turn.ending.error, model) }
  } finally {
    clearTimeout(timer)
  }
}

class FakeApiServer {
  readonly requests: ApiRequest[] = []
  readonly addresses: ApiAddresses
  private readonly started = performance.now()
  private readonly servers: ReturnType<typeof Bun.serve>[]

  constructor(scenario: Scenario) {
    const api = scenario.api()
    const fetch = async (request: Request) => {
      const url = new URL(request.url)
      const body = await request.clone().text()
      const response = await api.fetch(request, url)
      this.requests.push({
        method: request.method,
        path: url.pathname + url.search,
        host: request.headers.get('host') ?? '',
        headerNames: [...request.headers.keys()],
        body: body.slice(0, BODY_LENGTH),
        status: response.status,
        atMs: Math.round(performance.now() - this.started),
      })
      return response
    }
    const v4 = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: IDLE_TIMEOUT_S, fetch })
    // Bun: fetch can resolve localhost to ::1 before 127.0.0.1, so the second host answers on both at one port.
    const v6 = Bun.serve({ hostname: '::1', port: v4.port, idleTimeout: IDLE_TIMEOUT_S, fetch })
    this.servers = [v4, v6]
    this.addresses = { base: `http://127.0.0.1:${v4.port}`, other: `http://localhost:${v4.port}` }
  }

  takeRequests() {
    return this.requests.splice(0)
  }

  async stop() {
    await Promise.all(this.servers.map((server) => server.stop(true)))
  }
}

interface CapturedState {
  connectors: Record<string, ConnectorFiles>
  sources: SourceOutcome[]
  models: ModelOutcome[]
  metrics: MetricOutcome[]
  unreadableMetrics: UnreadableMetric[]
  projectContext: ProjectContext
  dashboards: DashboardOutcome[]
  draft?: DashboardOutcome
}

function emptyState(): CapturedState {
  return {
    connectors: {},
    sources: [],
    models: [],
    metrics: [],
    unreadableMetrics: [],
    projectContext: { kind: 'missing', markdown: '', bytes: 0 },
    dashboards: [],
  }
}

async function captureState(engine: Engine, scenario: Scenario): Promise<CapturedState> {
  const [connectors, sources, models, metricState, projectContext, dashboards] = await Promise.all([
    connectorFiles(engine.root),
    sourcesOf(engine),
    modelsOf(engine),
    metricsOf(engine),
    projectContextOf(engine),
    dashboardsOf(engine),
  ])
  const draft = scenario.editor
    ? await draftOf(engine, scenario.editor.dashboardId, scenario.editor.filterValues)
    : null
  return {
    connectors,
    sources,
    models,
    metrics: metricState.metrics,
    unreadableMetrics: metricState.unreadableMetrics,
    projectContext,
    dashboards,
    ...(draft ? { draft } : {}),
  }
}

export function turnRequestFor(
  scenario: Scenario,
  thread: Pick<ThreadRun, 'threadId' | 'messages'>,
  text: string,
): AgentTurnRequest {
  const base: AgentTurnRequest = {
    threadId: thread.threadId,
    messages: [...thread.messages, userMessage(text)],
  }
  if (!scenario.editor) return base
  return {
    ...base,
    dashboardId: scenario.editor.dashboardId,
    editor: {
      ...(scenario.editor.selected === undefined ? {} : { selected: scenario.editor.selected }),
      ...(scenario.editor.filterValues === undefined ? {} : { filterValues: scenario.editor.filterValues }),
    },
  }
}

function providerOf(model: AgentModel): 'claude' | 'codex' {
  if (model.kind === 'cli-sign-in') return model.runsOn === 'chatgpt' ? 'codex' : 'claude'
  return model.provider === 'openai' ? 'codex' : 'claude'
}

export class ScenarioRunner {
  constructor(private readonly model: AgentModel) {}

  async run(scenario: Scenario): Promise<Outcome> {
    const api = new FakeApiServer(scenario)
    const { log, lines } = recordingLogger()
    const started = performance.now()
    const thread: ThreadRun = { messages: [], threadId: undefined, usage: [] }
    let ending: Ending = { kind: 'answered' }
    let prompts: string[] = []
    let setupRequests: ApiRequest[] = []
    let seededConnectors: Record<string, ConnectorFiles> = {}
    let state = emptyState()
    let mcpUrl: URL | undefined
    const folders =
      this.model.kind === 'cli-sign-in'
        ? await signInFolders(this.model.cliDir, () => mcpUrl ?? new URL('http://127.0.0.1:0'))
        : null
    try {
      const community = await communityFixture(scenario.community(api.addresses))
      const engine = await openTestEngine({
        allowPrivateNetwork: true,
        community: { baseUrl: community.url },
        log,
        ...(scenario.clock ? { clock: scenario.clock } : {}),
        ...(folders ? { cli: folders.cli } : {}),
      })
      mcpUrl = await this.configureModel(engine)
      try {
        prompts = await scenario.begin({ engine, api: api.addresses })
        setupRequests = api.takeRequests()
        seededConnectors = await connectorFiles(engine.root)
        await this.converse(engine, scenario, prompts, thread)
      } catch (error) {
        ending = failedEnding(error, this.model)
      }
      state = await captureState(engine, scenario)
    } catch (error) {
      ending = failedEnding(error, this.model)
    } finally {
      await cleanup().catch((error: unknown) =>
        lines.push({ level: 'error', message: `cleanup: ${errorMessage(error)}` }),
      )
      await api.stop()
    }
    const { calls, texts } = transcriptOf(thread.messages)
    const model = thread.usage.find((turn) => turn.model)?.model
    return {
      scenario: scenario.name,
      provider: providerOf(this.model),
      ...(model ? { model } : {}),
      ending,
      prompts,
      calls,
      answer: texts.at(-1) ?? '',
      seededConnectors,
      ...state,
      requests: api.requests,
      setupRequests,
      usage: thread.usage,
      engineWarnings: lines
        .filter((line) => line.level === 'warn' || line.level === 'error')
        .map((line) => redact(line.message, secretsOf(this.model))),
      seconds: Math.round((performance.now() - started) / 1000),
    }
  }

  private async configureModel(engine: Engine): Promise<URL | undefined> {
    if (this.model.kind === 'cli-sign-in') {
      const mcpUrl = new URL('/_mcp/turn', serveTestEngine(engine).url)
      await engine.updateAgentSettings(owner, { runsOn: this.model.runsOn })
      return mcpUrl
    }
    await engine.updateAgentSettings(owner, {
      runsOn: 'apiKey',
      provider: this.model.provider,
      apiKey: this.model.apiKey,
    })
    return undefined
  }

  private async converse(engine: Engine, scenario: Scenario, prompts: string[], thread: ThreadRun) {
    let settingsFilled = false
    for (const [index, prompt] of prompts.entries()) {
      await this.send(engine, scenario, thread, prompt, `${scenario.name} turn ${index + 1}`)
      const asked = scenario.whenSettingsAreAsked
      const connector = connectorAskingForSettings(transcriptOf(thread.messages).calls)
      if (asked.kind === 'fill-in' && connector !== null && !settingsFilled) {
        settingsFilled = true
        const fields = await settingsFields(engine, connector)
        await engine.saveConnectorTestSettings(owner, connector, asked.settings(fields))
        await this.send(engine, scenario, thread, asked.followUp, `${scenario.name} follow-up`)
      }
    }
  }

  private async send(engine: Engine, scenario: Scenario, thread: ThreadRun, text: string, what: string) {
    const request = turnRequestFor(scenario, thread, text)
    const options = { deadlineMs: scenario.turnMinutes * MINUTE_MS, model: this.model }
    const turn = await finishedTurn(engine, request, options).catch((error: unknown) => {
      throw new Error(`${what}: ${errorMessage(error)}`)
    })
    thread.messages = turn.messages
    thread.threadId = turn.threadId
    thread.usage.push(turn.usage)
    if (turn.ending.kind === 'failed') throw new Error(`${what}: ${turn.ending.error}`)
  }
}

async function settingsFields(engine: Engine, connector: string): Promise<SettingsField[]> {
  const spec: unknown = JSON.parse(
    await readFile(join(engine.root, 'connectors', connector, 'connector.json'), 'utf8'),
  )
  const config = isObject(spec) && Array.isArray(spec.config) ? spec.config.filter(isObject) : []
  return config.map((field) => ({ key: String(field.key), type: String(field.type) }))
}
