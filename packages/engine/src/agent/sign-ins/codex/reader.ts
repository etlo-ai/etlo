import type { Logger } from '../../../shared/log.ts'
import type { CliAnswer, CliTurnOutcome } from '../answer.ts'

export interface CodexTurn {
  id: string
  status: 'completed' | 'interrupted' | 'failed' | 'inProgress'
  error: TurnError | null
}

interface TurnError {
  message: string
  codexErrorInfo?: string | Record<string, { httpStatusCode?: number | null }> | null
  additionalDetails?: string | null
}

interface TokenUsage {
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
}

interface ThreadTokenUsage {
  total: TokenUsage
  last: TokenUsage
}

type EpochSeconds = number

interface RateLimitWindow {
  usedPercent: number
  resetsAt: EpochSeconds | null
}

interface RateLimitSnapshot {
  primary: RateLimitWindow | null
  secondary: RateLimitWindow | null
}

const BUILT_IN_ITEMS = new Set([
  'commandExecution',
  'fileChange',
  'webSearch',
  'imageView',
  'collabAgentToolCall',
])

export class CodexTurnReader {
  model = 'codex'
  readonly completed: Promise<void>
  private readonly completion = Promise.withResolvers<void>()
  private readonly running = Promise.withResolvers<{ threadId: string; turnId: string }>()
  private readonly blocks = new Map<string, string>()
  private baseline: TokenUsage | undefined
  private latest: TokenUsage | undefined
  private rateLimits: RateLimitSnapshot | undefined
  private error: TurnError | undefined
  private completedTurn: CodexTurn | undefined

  constructor(
    private readonly answer: CliAnswer,
    private readonly log: Logger,
  ) {
    this.completed = this.completion.promise
  }

  started(threadId: string, turnId: string) {
    this.running.resolve({ threadId, turnId })
  }

  whenStarted() {
    return this.running.promise
  }

  read(method: string, params: unknown) {
    const event = (params ?? {}) as Record<string, unknown>
    if (method === 'item/agentMessage/delta') this.delta('text', String(event.itemId), String(event.delta))
    if (method === 'item/reasoning/summaryTextDelta') {
      const key = `${String(event.itemId)}:${String(event.summaryIndex)}`
      this.delta('reasoning', key, String(event.delta))
    }
    if (method === 'item/started') this.itemStarted(event.item as { type: string; id: string })
    if (method === 'item/completed') this.itemCompleted(event.item as { id: string })
    if (method === 'thread/tokenUsage/updated') this.tokens(event.tokenUsage as ThreadTokenUsage)
    if (method === 'account/rateLimits/updated') this.rateLimits = event.rateLimits as RateLimitSnapshot
    if (method === 'error' && event.willRetry !== true) this.error = event.error as TurnError
    if (method === 'turn/completed') this.ended(event.turn as CodexTurn)
  }

  outcome(): CliTurnOutcome {
    const completed = this.completedTurn
    if (!completed) return { kind: 'cut_off' }
    if (completed.status === 'completed') return { kind: 'answered' }
    const error = completed.error ?? this.error
    if (!error) return { kind: 'failed', detail: completed.status }
    if (error.codexErrorInfo === 'usageLimitExceeded') {
      return { kind: 'usage_limit', resetsAt: this.resetsAt() }
    }
    if (error.codexErrorInfo === 'contextWindowExceeded') return { kind: 'context_full' }
    if (signedOut(error)) return { kind: 'signed_out' }
    const detail = [error.message, error.additionalDetails].filter(Boolean).join(' ')
    return { kind: 'failed', detail }
  }

  private delta(kind: 'text' | 'reasoning', key: string, delta: string) {
    let id = this.blocks.get(key)
    if (id === undefined) {
      id = this.answer.openBlock(kind)
      this.blocks.set(key, id)
    }
    this.answer.append(id, delta)
  }

  private itemStarted(item: { type: string; id: string }) {
    if (!BUILT_IN_ITEMS.has(item.type)) return
    this.log.warn(`Codex started a ${item.type} item of its own in turn ${this.answer.turnId}`)
  }

  private itemCompleted(item: { id: string }) {
    for (const [key, id] of this.blocks) {
      if (key !== item.id && !key.startsWith(`${item.id}:`)) continue
      this.blocks.delete(key)
      this.answer.closeBlock(id)
    }
  }

  private tokens(usage: ThreadTokenUsage) {
    this.baseline ??= {
      inputTokens: usage.total.inputTokens - usage.last.inputTokens,
      cachedInputTokens: usage.total.cachedInputTokens - usage.last.cachedInputTokens,
      outputTokens: usage.total.outputTokens - usage.last.outputTokens,
    }
    this.latest = usage.total
  }

  private ended(completed: CodexTurn) {
    this.completedTurn = completed
    this.countUsage()
    this.completion.resolve()
  }

  private countUsage() {
    const { baseline, latest } = this
    if (!baseline || !latest) return
    this.answer.countUsage({
      model: this.model,
      inputTokens: latest.inputTokens - baseline.inputTokens,
      outputTokens: latest.outputTokens - baseline.outputTokens,
      cacheReadTokens: latest.cachedInputTokens - baseline.cachedInputTokens,
    })
  }

  private resetsAt() {
    const windows = [this.rateLimits?.primary, this.rateLimits?.secondary]
    const times = windows.flatMap((window) =>
      window && window.usedPercent >= 100 && window.resetsAt !== null ? [window.resetsAt] : [],
    )
    return times.length === 0 ? null : Math.max(...times)
  }
}

function signedOut(error: TurnError) {
  const info = error.codexErrorInfo
  if (info === 'unauthorized') return true
  if (!info || typeof info === 'string') return false
  return Object.values(info).some((failure) => failure?.httpStatusCode === 401)
}
