import type {
  SDKAssistantMessageError,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKRateLimitInfo,
  SDKResultMessage,
} from '@anthropic-ai/claude-agent-sdk'
import { type CliAnswer, type CliTurnOutcome, MCP_SERVER_NAME } from '../answer.ts'

const MCP_TOOL_PREFIX = `mcp__${MCP_SERVER_NAME}__`

// Claude Code: what it says when asked to resume a session it doesn't have.
const FORGOTTEN_SESSION = /No conversation found with session ID/i

const SIGNED_OUT_ERRORS: readonly SDKAssistantMessageError[] = [
  'authentication_failed',
  'oauth_org_not_allowed',
  'account_on_hold',
]

// Claude Code: what it ends a turn with when it has no usable sign-in.
const SIGNED_OUT_TEXT =
  /Not logged in|Please run \/login|OAuth token (?:has )?(?:expired|been revoked|revoked)/i

// Claude Code: its text when the plan's usage limit stopped the turn ("You've hit your limit").
const USAGE_LIMIT_TEXT = /usage limit|hit your (?:usage )?limit/i

// Claude Code: the API's text when the conversation doesn't fit the model's context window.
const PROMPT_TOO_LONG_TEXT = /prompt is too long/i

const PLAN_LIMITS = new Set(['five_hour', 'seven_day', 'seven_day_overage_included', 'overage'])

const MODEL_LIMITS: Record<string, string> = { seven_day_opus: 'Opus', seven_day_sonnet: 'Sonnet' }

type PlanLimit = { rejected: false } | { rejected: true; resetsAt: number | null }

export const forgottenSession = (text: string) => FORGOTTEN_SESSION.test(text)

export class ClaudeTurnReader {
  private model: string | undefined
  private readonly blocks = new Map<number, string>()
  private readonly toolBlocks = new Map<number, string>()
  private assistantError: SDKAssistantMessageError | undefined
  private readonly resetsAtSecByRejectedLimit = new Map<string, number | null>()
  private result: SDKResultMessage | undefined

  constructor(
    private readonly answer: CliAnswer,
    model: string | undefined,
  ) {
    this.model = model
  }

  read(message: SDKMessage) {
    if (message.type === 'system' && message.subtype === 'init') this.model = message.model
    if (message.type === 'stream_event') this.streamed(message)
    if (message.type === 'assistant') this.assistantError = message.error
    if (message.type === 'rate_limit_event') this.rateLimit(message.rate_limit_info)
    if (message.type === 'result') this.ended(message)
  }

  forgotten() {
    return this.errorTexts().some(forgottenSession)
  }

  outcome(): CliTurnOutcome {
    const result = this.result
    if (!result) return { kind: 'cut_off' }
    const failed = result.is_error || result.subtype !== 'success'
    if (!failed) return { kind: 'answered' }
    const texts = this.errorTexts()
    const saysLimit =
      this.assistantError === 'rate_limit' || texts.some((text) => USAGE_LIMIT_TEXT.test(text))
    const planLimit = this.planLimit()
    if (planLimit.rejected && (saysLimit || endedOnLimit(result))) {
      return { kind: 'usage_limit', resetsAt: planLimit.resetsAt }
    }
    const modelLimit = this.modelLimit()
    if (modelLimit && saysLimit) return { kind: 'model_limit', ...modelLimit }
    if (this.contextFull(result, texts)) return { kind: 'context_full' }
    if (saysLimit) return { kind: 'usage_limit', resetsAt: null }
    const refused = this.assistantError !== undefined && SIGNED_OUT_ERRORS.includes(this.assistantError)
    if (refused || texts.some((text) => SIGNED_OUT_TEXT.test(text))) return { kind: 'signed_out' }
    return { kind: 'failed', detail: texts.join(' ') || 'no reason given' }
  }

  private rateLimit(info: SDKRateLimitInfo) {
    const type = info.rateLimitType ?? 'unknown'
    if (info.status === 'rejected') this.resetsAtSecByRejectedLimit.set(type, info.resetsAt ?? null)
    else this.resetsAtSecByRejectedLimit.delete(type)
  }

  private planLimit(): PlanLimit {
    const plan = [...this.resetsAtSecByRejectedLimit].filter(([type]) => PLAN_LIMITS.has(type))
    if (plan.length === 0) return { rejected: false }
    const times = plan.flatMap(([, resetsAt]) => (resetsAt === null ? [] : [resetsAt]))
    return { rejected: true, resetsAt: times.length === 0 ? null : Math.max(...times) }
  }

  private modelLimit() {
    for (const [type, resetsAt] of this.resetsAtSecByRejectedLimit) {
      const models = MODEL_LIMITS[type]
      if (models) return { models, resetsAt }
    }
    return undefined
  }

  private contextFull(result: SDKResultMessage, texts: string[]) {
    const reason = result.terminal_reason
    if (reason === 'prompt_too_long' || reason === 'blocking_limit') return true
    return texts.some((text) => PROMPT_TOO_LONG_TEXT.test(text))
  }

  private streamed(message: SDKPartialAssistantMessage) {
    // Claude Code: a stream event with a parent_tool_use_id comes from a subagent, not the turn's answer.
    if (message.parent_tool_use_id !== null) return
    const { event } = message
    if (event.type === 'message_start') {
      this.toolBlocks.clear()
      this.answer.discardPendingTools()
      return
    }
    if (event.type === 'content_block_start') {
      this.blockStarted(event.index, event.content_block)
      return
    }
    if (event.type === 'content_block_delta') {
      this.blockDelta(event.index, event.delta)
      return
    }
    if (event.type === 'content_block_stop') {
      this.blockStopped(event.index)
    }
  }

  private blockStarted(
    index: number,
    block: Extract<SDKPartialAssistantMessage['event'], { type: 'content_block_start' }>['content_block'],
  ) {
    if (block.type === 'text') {
      this.blocks.set(index, this.answer.openBlock('text'))
    } else if (block.type === 'thinking') {
      this.blocks.set(index, this.answer.openBlock('reasoning'))
    } else if (block.type === 'tool_use' && block.name.startsWith(MCP_TOOL_PREFIX)) {
      this.toolBlocks.set(index, this.answer.openTool(block.name.slice(MCP_TOOL_PREFIX.length)))
    }
  }

  private blockDelta(
    index: number,
    delta: Extract<SDKPartialAssistantMessage['event'], { type: 'content_block_delta' }>['delta'],
  ) {
    if (delta.type === 'input_json_delta') {
      const toolId = this.toolBlocks.get(index)
      if (toolId !== undefined) this.answer.appendToolInput(toolId, delta.partial_json)
      return
    }
    const id = this.blocks.get(index)
    if (id === undefined) return
    if (delta.type === 'text_delta') this.answer.append(id, delta.text)
    if (delta.type === 'thinking_delta') this.answer.append(id, delta.thinking)
  }

  private blockStopped(index: number) {
    this.toolBlocks.delete(index)
    const id = this.blocks.get(index)
    if (id === undefined) return
    this.blocks.delete(index)
    this.answer.closeBlock(id)
  }

  private ended(result: SDKResultMessage) {
    this.result = result
    const { usage } = result
    const cacheReadTokens = usage.cache_read_input_tokens ?? undefined
    const cacheWriteTokens = usage.cache_creation_input_tokens ?? undefined
    this.answer.countUsage({
      model: this.model ?? 'claude',
      inputTokens: usage.input_tokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0),
      outputTokens: usage.output_tokens,
      cacheReadTokens,
      cacheWriteTokens,
    })
  }

  private errorTexts() {
    const result = this.result
    if (!result) return []
    if (result.subtype === 'success') return result.is_error ? [result.result] : []
    return result.errors
  }
}

function endedOnLimit(result: SDKResultMessage) {
  const status = result.subtype === 'success' ? result.api_error_status : undefined
  const reason = result.terminal_reason
  const limitStatus = status === undefined || status === null || status === 429
  const limitReason = reason === undefined || reason === 'api_error' || reason === 'blocking_limit'
  return limitStatus && limitReason
}
