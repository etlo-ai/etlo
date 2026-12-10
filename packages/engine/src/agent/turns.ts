import { errorMessage } from '@etlo/connector-sdk'
import type { Principal } from '../auth/principal.ts'
import type { ChatStore, ThreadRecord, TurnRecord } from '../db/meta/index.ts'
import { authorOf, type History } from '../workspace/history.ts'
import { projectChangedEvent, TurnChanges } from '../workspace/project-change.ts'
import type { Logger } from '../shared/log.ts'
import type { EngineEvent } from '../shared/types.ts'
import type { TurnValues } from '../dashboards/turn-values.ts'
import type { KeptValueChanges, TurnValueChanges } from '../dashboards/kept-value-changes.ts'
import type { AgentUIMessage } from './agent.ts'

export type TurnUsage = Pick<
  TurnRecord,
  'model' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'
>

export interface TurnOutcome {
  usage?: TurnUsage
  thread?: ThreadRecord
  messages?: AgentUIMessage[]
}

export interface OpenedThread {
  record: ThreadRecord
  messages: AgentUIMessage[]
}

export class ThreadNotFound extends Error {
  constructor(id: string) {
    super(`No chat thread ${id}. Start a new chat, or pick one of your own threads.`)
    this.name = 'ThreadNotFound'
  }
}

const THREAD_LIST_LIMIT = 50

function oneLine(text: string, max: number) {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

function threadTitle(messages: AgentUIMessage[]) {
  const first = messages.find((message) => message.role === 'user')
  const text = first?.parts.find((part) => part.type === 'text')
  if (text?.type !== 'text') return null
  const line = oneLine(text.text, 60)
  return line === '' ? null : line
}

function settlesBeforeAbort(promise: Promise<unknown>, signal?: AbortSignal) {
  if (!signal) return promise.then(() => true)
  if (signal.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const onAbort = () => resolve(false)
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    })
  })
}

interface ActiveTurn {
  id: string
  subject: Principal['subject']
  startedAt: string
  release: () => void
}

export interface AgentTurnsOptions {
  history: History
  chat: ChatStore
  emit: (event: EngineEvent) => void
  log: Logger
  toolNames: (principal: Principal) => readonly string[] | Promise<readonly string[]>
  values: Pick<TurnValues, 'beforeChange' | 'drop' | 'kept'>
}

interface StoredMessage {
  parts: { type: string }[]
}

// AI SDK: validateUIMessages reads a step of a tool it doesn't know as a dynamic-tool part named after the
// tool, with dynamic: false.
function storedMessages(stored: unknown[], toolNames: readonly string[]) {
  const known = new Set(toolNames)
  const messages = (stored as StoredMessage[]).map((message) => ({
    ...message,
    parts: message.parts.map((part) => {
      if (!part.type.startsWith('tool-')) return part
      const toolName = part.type.slice('tool-'.length)
      return known.has(toolName) ? part : { ...part, type: 'dynamic-tool', toolName, dynamic: false }
    }),
  }))
  return messages as AgentUIMessage[]
}

export class AgentTurns {
  private activeTurn: ActiveTurn | undefined
  private turnQueue: Promise<void> = Promise.resolve()
  readonly changes: TurnChanges
  private readonly values: AgentTurnsOptions['values']
  private readonly history: History
  private readonly chat: ChatStore
  private readonly emit: (event: EngineEvent) => void
  private readonly log: Logger
  private readonly toolNames: (principal: Principal) => readonly string[] | Promise<readonly string[]>

  constructor(options: AgentTurnsOptions) {
    this.history = options.history
    this.chat = options.chat
    this.emit = options.emit
    this.log = options.log
    this.toolNames = options.toolNames
    this.values = options.values
    this.changes = new TurnChanges({
      history: this.history,
      emit: this.emit,
      holder: () => this.current,
      beforeChange: (paths) => this.values.beforeChange(paths),
    })
  }

  get current(): Principal['subject'] | undefined {
    return this.activeTurn?.subject
  }

  async beginAgentTurn(principal: Principal, turnId: string, signal?: AbortSignal) {
    const previous = this.turnQueue
    const slot = Promise.withResolvers<void>()
    this.turnQueue = slot.promise
    const acquired = await settlesBeforeAbort(previous, signal)
    if (!acquired) {
      void previous.then(slot.resolve)
      throw new Error('The chat request was cancelled before its turn started')
    }
    this.activeTurn = {
      id: turnId,
      subject: principal.subject,
      startedAt: new Date().toISOString(),
      release: slot.resolve,
    }
    this.emit({ type: 'agent-turn', status: 'started', by: principal.subject })
    try {
      await this.history.commit('Changes outside the agent', authorOf(principal.subject))
    } catch (error: unknown) {
      this.releaseTurn()
      throw error
    }
  }

  async endAgentTurn(principal: Principal, turnId: string, prompt: string, outcome: TurnOutcome = {}) {
    const turn = this.activeTurn
    if (!turn) throw new Error('No agent turn is in progress; beginAgentTurn comes first')
    if (turn.subject.id !== principal.subject.id) {
      throw new Error(`The current agent turn is ${turn.subject.name}'s; only its own request may end it`)
    }
    if (turn.id !== turnId) {
      throw new Error(
        `Agent turn ${turnId} is not the one in progress; only the turn holding the lock may end it`,
      )
    }
    try {
      if (outcome.thread) this.settleThread(outcome.thread, outcome.messages)
      const valueChanges = await this.keptValueChanges(turnId)
      this.recordTurn(turn.startedAt, principal, turnId, outcome, valueChanges)
      await this.commitTurn(principal, turnId, prompt)
    } finally {
      this.releaseTurn()
    }
  }

  private async commitTurn(principal: Principal, turnId: string, prompt: string) {
    const paths = this.changes.recorded()
    if (paths.length === 0) return
    const subject = `Agent: ${oneLine(prompt, 72)}`
    const options = { paths, trailers: { Turn: turnId } }
    const committed = await this.history.commit(subject, authorOf(principal.subject), options)
    if (committed) this.emit(projectChangedEvent(paths))
  }

  private async keptValueChanges(turnId: string): Promise<TurnValueChanges> {
    try {
      return await this.values.kept()
    } catch (error: unknown) {
      this.log.warn(`agent turn ${turnId}'s value changes were not worked out: ${errorMessage(error)}`)
      return { kind: 'nothing-to-show' }
    }
  }

  private recordTurn(
    startedAt: string,
    principal: Principal,
    turnId: string,
    outcome: TurnOutcome,
    valueChanges: TurnValueChanges,
  ) {
    const { usage, thread } = outcome
    try {
      this.chat.recordTurn(
        {
          id: turnId,
          userId: principal.subject.id,
          model: usage?.model ?? null,
          inputTokens: usage?.inputTokens ?? null,
          outputTokens: usage?.outputTokens ?? null,
          cacheReadTokens: usage?.cacheReadTokens ?? null,
          cacheWriteTokens: usage?.cacheWriteTokens ?? null,
          startedAt,
          endedAt: new Date().toISOString(),
          threadId: thread?.id ?? null,
        },
        valueChanges.kind === 'kept' ? valueChanges.changes : null,
      )
    } catch (error: unknown) {
      this.log.warn(`agent turn ${turnId} was not recorded: ${errorMessage(error)}`)
    }
  }

  private settleThread(thread: ThreadRecord, messages: AgentUIMessage[] | undefined) {
    try {
      if (!messages) {
        this.chat.forgetEmptyThread(thread.id)
        return
      }
      const saved: ThreadRecord = {
        ...thread,
        title: thread.title ?? threadTitle(messages),
        updatedAt: new Date().toISOString(),
      }
      const kept = this.chat.saveThread(saved, messages)
      if (!kept) {
        this.log.info(`chat thread ${thread.id} was deleted during the turn; its transcript is not saved`)
      }
    } catch (error: unknown) {
      this.log.warn(`chat thread ${thread.id} was not saved: ${errorMessage(error)}`)
    }
  }

  private releaseTurn() {
    const turn = this.activeTurn
    if (!turn) return
    this.activeTurn = undefined
    this.changes.close()
    this.values.drop()
    this.emit({ type: 'agent-turn', status: 'ended', by: turn.subject })
    turn.release()
  }

  turnValueChanges(turnId: string): TurnValueChanges {
    const kept = this.chat.turnValueChanges(turnId)
    return kept === null ? { kind: 'nothing-to-show' } : { kind: 'kept', changes: kept as KeptValueChanges }
  }

  async threads(principal: Principal) {
    const threads = this.chat.threads(principal.subject.id, THREAD_LIST_LIMIT)
    return threads.map((thread) => ({ id: thread.id, title: thread.title, updatedAt: thread.updatedAt }))
  }

  async thread(principal: Principal, id: string) {
    const { record, messages } = await this.ownThread(principal, id)
    const { id: threadId, title, createdAt, updatedAt } = record
    return { id: threadId, title, createdAt, updatedAt, messages }
  }

  async openThread(principal: Principal, id: string | undefined): Promise<OpenedThread> {
    if (id !== undefined) return this.ownThread(principal, id)
    const now = new Date().toISOString()
    const thread: ThreadRecord = {
      id: crypto.randomUUID(),
      userId: principal.subject.id,
      title: null,
      createdAt: now,
      updatedAt: now,
      cliSession: null,
    }
    this.chat.createThread(thread)
    return { record: thread, messages: [] }
  }

  async deleteThread(principal: Principal, id: string) {
    const deleted = this.chat.deleteThread(id, principal.subject.id)
    if (!deleted) throw new ThreadNotFound(id)
  }

  private async ownThread(principal: Principal, id: string): Promise<OpenedThread> {
    const stored = this.chat.thread(id)
    if (!stored || stored.userId !== principal.subject.id) throw new ThreadNotFound(id)
    const { messages, ...record } = stored
    return { record, messages: storedMessages(messages, await this.toolNames(principal)) }
  }
}
