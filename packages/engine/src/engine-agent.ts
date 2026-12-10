import type { AgentTurnRequest } from './agent/agent-turn.ts'
import type { ExploreViewContext } from './agent/explore-context.ts'
import { widgetOf } from './dashboards/widget-read.ts'
import { unknownIdError } from './workspace/workspace.ts'
import {
  AgentModelCatalog,
  agentCredential,
  agentRunsOn,
  agentSettings,
  type AgentSettingsInput,
  isAgentProvider,
  updateAgentSettings,
} from './agent/providers.ts'
import { NoSignIns } from './agent/sign-ins/manifest.ts'
import type { TurnOutcome } from './agent/turns.ts'
import type { AccessTokenCreatorKind } from './db/meta/index.ts'
import { assertPermission, type Principal } from './auth/principal.ts'
import type { Engine } from './engine.ts'
import type { McpServerRequest } from './mcp/request-guard.ts'
import {
  type EngineOptions,
  type EngineParts,
  type OpenedResources,
  thrownListenerLine,
  wireEngine,
} from './engine-wiring.ts'
import type { Timings } from './shared/timings.ts'
import type { EngineEvent, SignInId } from './shared/types.ts'
import type { ProjectChanges } from './workspace/project-change.ts'

export class EngineAgentBase {
  private readonly listeners = new Set<(event: EngineEvent) => void>()
  private readonly agentModelCatalog = new AgentModelCatalog()
  protected readonly workspace: OpenedResources['workspace']
  protected readonly db: OpenedResources['db']
  protected readonly meta: OpenedResources['meta']
  protected readonly history: OpenedResources['history']
  protected readonly options: EngineOptions
  protected readonly revisions: EngineParts['revisions']
  protected readonly modelRuntime: EngineParts['modelRuntime']
  protected readonly dashboardRuntime: EngineParts['dashboardRuntime']
  protected readonly syncs: EngineParts['syncs']
  protected readonly draftLifecycle: EngineParts['draftLifecycle']
  protected readonly turns: EngineParts['turns']
  protected readonly direct: EngineParts['direct']
  protected readonly connectors: EngineParts['connectors']
  protected readonly binding: EngineParts['binding']
  readonly browserHosts: EngineParts['browserHosts']
  protected readonly parts: EngineParts

  protected constructor(resources: OpenedResources, options: EngineOptions) {
    this.workspace = resources.workspace
    this.db = resources.db
    this.meta = resources.meta
    this.history = resources.history
    this.options = options
    // oxlint-disable-next-line etlo/no-double-cast -- base EngineBase wires sibling Engine subclass methods during super()
    const parts = wireEngine(this as unknown as Engine, resources, options, (event) => this.emit(event))
    this.parts = parts
    this.browserHosts = parts.browserHosts
    this.revisions = parts.revisions
    this.modelRuntime = parts.modelRuntime
    this.dashboardRuntime = parts.dashboardRuntime
    this.syncs = parts.syncs
    this.draftLifecycle = parts.draftLifecycle
    this.turns = parts.turns
    this.direct = parts.direct
    this.connectors = parts.connectors
    this.binding = parts.binding
  }

  on(listener: (event: EngineEvent) => void) {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  subscribe(principal: Principal, listener: (event: EngineEvent) => void) {
    assertPermission(principal, 'read')
    const unsubscribe = this.on(listener)
    const holder = this.turns.current
    if (holder) listener({ type: 'agent-turn', status: 'started', by: holder })
    return unsubscribe
  }

  private emit(event: EngineEvent) {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (error: unknown) {
        this.parts.log.error(thrownListenerLine(event, error))
      }
    }
  }

  get turnChanges(): ProjectChanges {
    return this.turns.changes
  }

  async turnValueChanges(principal: Principal) {
    assertPermission(principal, 'edit')
    return this.parts.turnValues.soFar()
  }

  async turnRowCount(principal: Principal, table: string) {
    assertPermission(principal, 'edit')
    return this.parts.turnValues.rowCountSoFar(table)
  }

  turnSaveCost(principal: Principal, save: Timings) {
    assertPermission(principal, 'edit')
    return this.parts.turnValues.costOf(save)
  }

  async streamAgentTurn(principal: Principal, request: AgentTurnRequest) {
    assertPermission(principal, 'edit')
    return this.parts.agentTurns.start(principal, await this.withWhatIsOnScreen(principal, request))
  }

  async runAgentTurn(principal: Principal, request: AgentTurnRequest) {
    assertPermission(principal, 'edit')
    return this.parts.agentTurns.run(principal, await this.withWhatIsOnScreen(principal, request))
  }

  private async withWhatIsOnScreen(principal: Principal, request: AgentTurnRequest) {
    if (request.explore) return this.withExploredWidget(request, request.explore)
    return this.withEditedDraft(principal, request)
  }

  private async withEditedDraft(principal: Principal, request: AgentTurnRequest) {
    if (!request.editor) return request
    const id = request.dashboardId
    if (!id) throw new Error('A turn in the dashboard editor names the dashboard it edits (dashboardId)')
    const draft = await this.draftLifecycle.definition(principal.subject.id, id)
    return { ...request, editor: { ...request.editor, draft } }
  }

  private async withExploredWidget(request: AgentTurnRequest, explore: ExploreViewContext) {
    if (request.editor) {
      throw new Error('The dashboard editor has no explore view: send editor or explore, not both')
    }
    const id = request.dashboardId
    if (!id) {
      throw new Error('A turn in the explore view names the dashboard its widget is on (dashboardId)')
    }
    const widget = widgetOf(await this.requireDashboard(id), explore.widgetId)
    return { ...request, explore: { ...explore, widget } }
  }

  protected async requireDashboard(id: string) {
    const dashboard = await this.workspace.dashboard(id)
    if (dashboard) return dashboard
    const dashboards = await this.workspace.dashboards()
    const known = dashboards.map((candidate) => candidate.id)
    throw unknownIdError('dashboard', id, known)
  }

  async answerMcp(request: Request, onAuthenticated: () => void) {
    return this.parts.mcp.handle(request, onAuthenticated)
  }

  async answerMcpServer(request: Request, context: McpServerRequest) {
    return this.parts.mcpServer.handle(request, context)
  }

  createAccessToken(principal: Principal, name: string, creator: AccessTokenCreatorKind) {
    return this.parts.mcpServer.createAccessToken(principal, name, creator)
  }

  async accessTokenList(principal: Principal) {
    return this.parts.mcpServer.accessTokenList(principal)
  }

  async revokeAccessToken(principal: Principal, id: string) {
    return this.parts.mcpServer.revokeAccessToken(principal, id)
  }

  async beginAgentTurn(principal: Principal, turnId: string, signal?: AbortSignal) {
    assertPermission(principal, 'edit')
    return this.turns.beginAgentTurn(principal, turnId, signal)
  }

  async endAgentTurn(principal: Principal, turnId: string, prompt: string, outcome: TurnOutcome = {}) {
    assertPermission(principal, 'edit')
    return this.turns.endAgentTurn(principal, turnId, prompt, outcome)
  }

  async threads(principal: Principal) {
    assertPermission(principal, 'read')
    return this.turns.threads(principal)
  }

  async thread(principal: Principal, id: string) {
    assertPermission(principal, 'read')
    return this.turns.thread(principal, id)
  }

  async deleteThread(principal: Principal, id: string) {
    assertPermission(principal, 'edit')
    return this.turns.deleteThread(principal, id)
  }

  async agentSettings(principal: Principal) {
    assertPermission(principal, 'manage')
    const settings = await agentSettings(this.workspace, this.options.secrets, this.parts.signIns)
    const canPublishToCommunity = Boolean(this.parts.publisher)
    const communityHandle = this.parts.publisher ? await this.parts.publisher.handle() : null
    return { ...settings, canPublishToCommunity, communityHandle }
  }

  async updateAgentSettings(principal: Principal, input: AgentSettingsInput) {
    assertPermission(principal, 'manage')
    await updateAgentSettings(this.workspace, this.options.secrets, input, this.parts.signIns)
    return this.agentSettings(principal)
  }

  async agentModels(principal: Principal, provider?: string, signal?: AbortSignal) {
    assertPermission(principal, 'manage')
    if (provider !== undefined && !isAgentProvider(provider)) {
      throw new Error(`Unknown provider "${provider}"`)
    }
    const { signIns } = this.parts
    const current = await agentRunsOn(this.workspace, signIns)
    const id = provider ?? current.provider
    if (current.runsOn !== 'apiKey' && signIns && id === current.provider) {
      return signIns.models(current.runsOn)
    }
    const credential = await agentCredential(this.options.secrets, id)
    return this.agentModelCatalog.list(id, credential, signal)
  }

  async agentSetup(principal: Principal) {
    assertPermission(principal, 'manage')
    const { signIns } = this.parts
    if (!signIns) return { signIns: [] }
    const { runsOn } = await agentRunsOn(this.workspace, signIns)
    const statuses = await signIns.statuses(runsOn === 'apiKey' ? null : runsOn)
    return { signIns: statuses }
  }

  async downloadSignIn(principal: Principal, id: SignInId) {
    assertPermission(principal, 'manage')
    return this.offeredSignIns().downloadStart(id)
  }

  async signIn(principal: Principal, id: SignInId) {
    assertPermission(principal, 'manage')
    return this.offeredSignIns().start(id)
  }

  async signInWithPlan(principal: Principal, id: SignInId) {
    assertPermission(principal, 'manage')
    return this.offeredSignIns().logIn(id)
  }

  async cancelSignIn(principal: Principal, id: SignInId) {
    assertPermission(principal, 'manage')
    return this.offeredSignIns().cancel(id)
  }

  private offeredSignIns() {
    if (!this.parts.signIns) throw new NoSignIns()
    return this.parts.signIns
  }
}
