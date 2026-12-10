import { epochMs, redact } from '@etlo/connector-sdk'
import type { InferUIMessageChunk, UIMessageStreamWriter } from 'ai'
import type { AgentUIMessage, TurnFailure } from '../agent.ts'
import type { RuntimeTurn, StepUsage } from '../agent-turn.ts'
import type { ToolGrant } from '../mcp-route.ts'
import type { SignInNames } from './sign-ins.ts'

export const TOOL_RESULT_TOKENS = 200_000

export const TOOL_RESULT_BUDGET = 32_000

export const TOOL_TIMEOUT_MS = 15 * 60_000

export const MCP_SERVER_NAME = 'etlo'

export type BlockKind = 'text' | 'reasoning'

export type CliTurnOutcome =
  | { kind: 'answered' }
  | { kind: 'cut_off' }
  | { kind: 'usage_limit'; resetsAt: number | null }
  | { kind: 'model_limit'; models: string; resetsAt: number | null }
  | { kind: 'context_full' }
  | { kind: 'signed_out' }
  | { kind: 'failed'; detail: string }

export interface OutcomeFailure {
  message: string
  failure?: TurnFailure
}

type AgentChunk = InferUIMessageChunk<AgentUIMessage>

export class CliAnswer {
  readonly token: string
  readonly turnId: string
  private readonly grant: ToolGrant
  private readonly signal: AbortSignal | undefined
  private readonly masked: Record<string, string>
  private readonly open = new Map<string, BlockKind>()
  private readonly pendingTools = new Map<string, string[]>()
  private readonly rewrittenToolIds = new Map<string, string>()
  private blocks = 0

  constructor(
    private readonly writer: UIMessageStreamWriter<AgentUIMessage>,
    private readonly turn: RuntimeTurn,
    secrets: Record<string, string>,
  ) {
    this.turnId = turn.metadata.turnId
    this.signal = turn.signal
    this.grant = turn.grantTools((chunk) => this.writeToolChunk(chunk))
    this.token = this.grant.token
    this.masked = { ...secrets, token: this.token }
  }

  openBlock(kind: BlockKind) {
    const id = `${kind}-${this.blocks++}`
    this.open.set(id, kind)
    this.write({ type: `${kind}-start`, id })
    return id
  }

  append(id: string, delta: string) {
    const kind = this.open.get(id)
    if (!kind) return
    this.write({ type: `${kind}-delta`, id, delta })
  }

  closeBlock(id: string) {
    const kind = this.open.get(id)
    if (!kind) return
    this.open.delete(id)
    this.write({ type: `${kind}-end`, id })
  }

  closeBlocks() {
    // JS: a Map's iteration goes on past the entry closeBlock deletes.
    for (const id of this.open.keys()) this.closeBlock(id)
  }

  openTool(toolName: string) {
    const toolCallId = crypto.randomUUID()
    const queued = this.pendingTools.get(toolName)
    if (queued) queued.push(toolCallId)
    else this.pendingTools.set(toolName, [toolCallId])
    this.write({ type: 'tool-input-start', toolCallId, toolName })
    return toolCallId
  }

  appendToolInput(toolCallId: string, inputTextDelta: string) {
    this.write({ type: 'tool-input-delta', toolCallId, inputTextDelta })
  }

  discardPendingTools() {
    this.pendingTools.clear()
  }

  countUsage(step: StepUsage) {
    this.turn.countUsage(step)
  }

  settled() {
    return this.grant.settled()
  }

  redact(text: string) {
    return redact(text, this.masked)
  }

  private writeToolChunk(chunk: AgentChunk) {
    if (chunk.type === 'tool-input-available' || chunk.type === 'tool-input-error') {
      this.write(this.rewriteToolInput(chunk))
      return
    }
    if (chunk.type === 'tool-output-available' || chunk.type === 'tool-output-error') {
      this.write(this.rewriteToolOutput(chunk))
      return
    }
    this.write(chunk)
  }

  private rewriteToolInput(
    chunk: Extract<AgentChunk, { type: 'tool-input-available' | 'tool-input-error' }>,
  ): AgentChunk {
    const queued = this.pendingTools.get(chunk.toolName)
    const existing = queued?.shift()
    if (existing === undefined) return chunk
    if (queued && queued.length === 0) this.pendingTools.delete(chunk.toolName)
    if (chunk.type === 'tool-input-available') this.rewrittenToolIds.set(chunk.toolCallId, existing)
    return { ...chunk, toolCallId: existing }
  }

  private rewriteToolOutput(
    chunk: Extract<AgentChunk, { type: 'tool-output-available' | 'tool-output-error' }>,
  ): AgentChunk {
    const existing = this.rewrittenToolIds.get(chunk.toolCallId)
    if (existing === undefined) return chunk
    if (chunk.type === 'tool-output-error' || !chunk.preliminary) {
      this.rewrittenToolIds.delete(chunk.toolCallId)
    }
    return { ...chunk, toolCallId: existing }
  }

  private write(chunk: AgentChunk) {
    if (this.signal?.aborted) return
    this.writer.write(chunk)
  }
}

export function failureOf(outcome: CliTurnOutcome, names: SignInNames): OutcomeFailure | undefined {
  const { name, cli } = names
  switch (outcome.kind) {
    case 'answered':
      return undefined
    case 'cut_off':
      return { message: `${cli} ended before it finished the turn. Try again.` }
    case 'usage_limit':
      return { message: usageLimitMessage(name, outcome.resetsAt), failure: 'usage_limit' }
    case 'model_limit':
      return { message: modelLimitMessage(name, outcome.models, outcome.resetsAt) }
    case 'context_full':
      return {
        message:
          'This conversation has grown too long for the model to take in. Start a new thread to keep going.',
      }
    case 'signed_out':
      return {
        message: `Your ${name} sign-in has expired or was signed out. Sign in again: Settings → Agent → Use ${name}.`,
        failure: 'signed_out',
      }
    case 'failed':
      return { message: `${cli} ended the turn with an error: ${outcome.detail}` }
  }
}

function usageLimitMessage(name: string, resetsAt: number | null) {
  const pointer = 'To keep going now, switch to Use an API key in Settings → Agent.'
  return `You've reached your ${name} plan's usage limit${resetsWhen(resetsAt)}. ${pointer}`
}

function modelLimitMessage(name: string, models: string, resetsAt: number | null) {
  const pointer = "To keep going now, pick another model in the chat's model picker."
  return `You've reached your ${name} plan's limit for ${models} models${resetsWhen(resetsAt)}. ${pointer}`
}

function resetsWhen(resetsAt: number | null) {
  if (resetsAt === null) return ''
  const when = new Date(epochMs(resetsAt)).toISOString().slice(0, 16).replace('T', ' ')
  return `; it resets at ${when} UTC`
}
