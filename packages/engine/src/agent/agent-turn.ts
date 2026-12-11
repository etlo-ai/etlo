import { errorMessage } from '@etlo/connector-sdk'
import type { UIMessageChunk } from 'ai'
import type { Timezone } from '@etlo/calendar'
import type { Principal } from '../auth/principal.ts'
import type { CliSession, ThreadRecord } from '../db/meta/index.ts'
import type { ProjectContext } from '../workspace/project-context.ts'
import type { AgentUIMessage, ToolScope, toolsFor } from './agent.ts'
import { draftScopeOf, type EditorContext } from './draft-scope.ts'
import type { ExploreViewContext } from './explore-context.ts'
import type { McpRoute, ToolChunkSink, ToolGrant } from './mcp-route.ts'
import { withContexts } from './message-context.ts'
import type { ThemesInUse } from './theme-tools.ts'
import type { AgentTurns, TurnUsage } from './turns.ts'

export type AgentRuntimeSource = () => Promise<AgentRuntime>

export interface AgentRuntime {
  answer(turn: RuntimeTurn): Promise<ReadableStream<UIMessageChunk>>
}

export interface RuntimeTurn {
  principal: Principal
  timezone: Timezone
  thread: ThreadRecord
  dashboardId?: string
  editor?: EditorContext
  themes?: ThemesInUse
  projectContext?: ProjectContext
  messages: AgentUIMessage[]
  signal?: AbortSignal
  metadata: { turnId: string; threadId: string }
  countUsage(step: StepUsage): void
  grantTools(onChunk: ToolChunkSink): ToolGrant
  recordSession(session: CliSession | null): void
  end(messages: AgentUIMessage[]): Promise<void>
}

export interface StepUsage {
  model: string
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

type AgentTools = ReturnType<typeof toolsFor>

export interface AgentTurnRequest {
  messages: unknown[]
  dashboardId?: string
  editor?: EditorContext
  explore?: ExploreViewContext
  threadId?: string
  themes?: ThemesInUse
  signal?: AbortSignal
}

interface TurnEnding {
  messages: AgentUIMessage[]
  usage: TurnUsage
}

interface AgentTurn {
  turnId: string
  threadId: string
  stream: ReadableStream<UIMessageChunk>
  ended: Promise<TurnEnding>
}

type FinishedTurn = Pick<AgentTurn, 'turnId' | 'threadId'> & TurnEnding

export interface AgentTurnRunnerOptions {
  turns: AgentTurns
  runtime: AgentRuntimeSource
  tools: (principal: Principal, scope: ToolScope) => AgentTools | Promise<AgentTools>
  mcp: McpRoute
  timezone: () => Timezone
  projectContext: (principal: Principal) => Promise<ProjectContext>
  workspaceSnapshot?: (principal: Principal) => Promise<string | undefined>
}

type Ending = ReturnType<typeof Promise.withResolvers<TurnEnding>>

export class AgentTurnRunner {
  private readonly turns: AgentTurns
  private readonly runtime: AgentRuntimeSource
  private readonly tools: AgentTurnRunnerOptions['tools']
  private readonly mcp: McpRoute
  private readonly timezone: () => Timezone
  private readonly projectContext: (principal: Principal) => Promise<ProjectContext>
  private readonly workspaceSnapshot: AgentTurnRunnerOptions['workspaceSnapshot']

  constructor(options: AgentTurnRunnerOptions) {
    this.turns = options.turns
    this.runtime = options.runtime
    this.tools = options.tools
    this.mcp = options.mcp
    this.timezone = options.timezone
    this.projectContext = options.projectContext
    this.workspaceSnapshot = options.workspaceSnapshot
  }

  async start(principal: Principal, request: AgentTurnRequest) {
    const runtime = await this.runtime()
    const id = crypto.randomUUID()
    const scope = { draft: draftScopeOf(request, id), keepsThemes: request.themes !== undefined }
    const validated = await validMessages(request.messages, await this.tools(principal, scope))
    const { record: thread, messages: stored } = await this.turns.openThread(principal, request.threadId)
    const shouldSnapshot =
      stored.length === 0 && validated.length === 1 && !request.editor && !request.explore
    const workspace = shouldSnapshot ? await this.workspaceSnapshot?.(principal) : undefined
    const messages = withContexts(validated, request, stored, workspace)
    const turn: OpenTurn = {
      principal,
      id,
      prompt: promptOf(messages),
      thread,
      usage: { model: null, inputTokens: 0, outputTokens: 0, cacheReadTokens: null, cacheWriteTokens: null },
      cliSession: null,
      over: false,
    }
    await this.turns.beginAgentTurn(principal, turn.id, request.signal)
    const ended: Ending = Promise.withResolvers<TurnEnding>()
    markHandled(ended.promise)
    try {
      const projectContext = await this.projectContext(principal)
      const answering = this.runtimeTurn(turn, request, messages, projectContext, ended)
      const stream = await runtime.answer(answering)
      return { turnId: turn.id, threadId: thread.id, stream, ended: ended.promise } satisfies AgentTurn
    } catch (error: unknown) {
      if (!turn.over) await this.end(turn)
      throw error
    }
  }

  async run(principal: Principal, request: AgentTurnRequest) {
    const turn = await this.start(principal, request)
    await drain(turn.stream)
    const ending = await turn.ended
    return { turnId: turn.turnId, threadId: turn.threadId, ...ending } satisfies FinishedTurn
  }

  private runtimeTurn(
    turn: OpenTurn,
    request: AgentTurnRequest,
    messages: AgentUIMessage[],
    projectContext: ProjectContext,
    ended: Ending,
  ): RuntimeTurn {
    return {
      principal: turn.principal,
      timezone: this.timezone(),
      thread: turn.thread,
      dashboardId: request.dashboardId,
      editor: request.editor,
      themes: request.themes,
      projectContext,
      messages,
      signal: request.signal,
      metadata: { turnId: turn.id, threadId: turn.thread.id },
      countUsage: (step) => {
        turn.usage.model = step.model
        turn.usage.inputTokens += step.inputTokens ?? 0
        turn.usage.outputTokens += step.outputTokens ?? 0
        turn.usage.cacheReadTokens = addReported(turn.usage.cacheReadTokens, step.cacheReadTokens)
        turn.usage.cacheWriteTokens = addReported(turn.usage.cacheWriteTokens, step.cacheWriteTokens)
      },
      grantTools: (onChunk) => {
        const draft = draftScopeOf(request, turn.id)
        const toolTurn = {
          principal: turn.principal,
          turnId: turn.id,
          threadId: turn.thread.id,
          draft,
          keepsThemes: request.themes !== undefined,
          signal: request.signal,
        }
        return this.mcp.grant(toolTurn, onChunk)
      },
      recordSession: (session) => {
        turn.cliSession = session
      },
      end: (messages) => this.finish(turn, messages, ended),
    }
  }

  private async finish(turn: OpenTurn, messages: AgentUIMessage[], ended: Ending) {
    try {
      await this.end(turn, messages)
      ended.resolve({ messages, usage: { ...turn.usage } })
    } catch (error: unknown) {
      ended.reject(error)
      throw error
    }
  }

  private async end(turn: OpenTurn, messages?: AgentUIMessage[]) {
    if (turn.over) throw new Error(`Agent turn ${turn.id} has already ended`)
    turn.over = true
    await this.mcp.close(turn.id)
    const thread = { ...turn.thread, cliSession: turn.cliSession }
    await this.turns.endAgentTurn(turn.principal, turn.id, turn.prompt, {
      usage: turn.usage,
      thread,
      messages,
    })
  }
}

interface OpenTurn {
  principal: Principal
  id: string
  prompt: string
  thread: ThreadRecord
  usage: UsageSoFar
  cliSession: CliSession | null
  over: boolean
}

interface UsageSoFar extends TurnUsage {
  inputTokens: number
  outputTokens: number
}

function addReported(sum: number | null, step: number | undefined) {
  if (step === undefined) return sum
  return (sum ?? 0) + step
}

async function validMessages(messages: unknown[], tools: AgentTools) {
  const [{ validateUIMessages }, { closeInterruptedToolCalls }] = await Promise.all([
    import('ai'),
    import('./agent.ts'),
  ])
  let validated: AgentUIMessage[]
  try {
    validated = await validateUIMessages<AgentUIMessage>({ messages, tools })
  } catch (error: unknown) {
    throw new Error(`Invalid chat messages: ${errorMessage(error)}`, { cause: error })
  }
  return closeInterruptedToolCalls(validated)
}

function markHandled(promise: Promise<unknown>) {
  promise.catch(() => {})
}

function drain(stream: ReadableStream<unknown>) {
  return stream.pipeTo(new WritableStream())
}

function promptOf(messages: AgentUIMessage[]) {
  const last = messages.findLast((message) => message.role === 'user')
  const text = last?.parts.find((part) => part.type === 'text')
  return text?.type === 'text' ? text.text : ''
}
