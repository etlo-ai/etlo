import { errorMessage, redact } from '@etlo/connector-sdk'
import { createAgentUIStream, type LanguageModel } from 'ai'
import type { Engine } from '../engine.ts'
import type { Logger } from '../shared/log.ts'
import { buildAgent } from './agent.ts'
import { draftScopeOf } from './editor-tools.ts'
import { withContextNotes } from './message-context.ts'
import type { AgentRuntime, RuntimeTurn } from './agent-turn.ts'
import type { SavedModel } from './providers.ts'
import { stubEarlierToolResults } from './tool-result-stubs.ts'

export type LanguageModelSource = (
  saved: SavedModel,
  apiKeys?: Record<string, string>,
) => Promise<LanguageModel>

export interface ModelRuntimeOptions {
  engine: Engine
  model: LanguageModel
  apiKeys: Record<string, string>
  log: Logger
}

export class ModelRuntime implements AgentRuntime {
  private readonly engine: Engine
  private readonly model: LanguageModel
  private readonly apiKeys: Record<string, string>
  private readonly log: Logger

  constructor(options: ModelRuntimeOptions) {
    this.engine = options.engine
    this.model = options.model
    this.apiKeys = options.apiKeys
    this.log = options.log
  }

  async answer(turn: RuntimeTurn) {
    const context = {
      principal: turn.principal,
      timezone: turn.timezone,
      dashboardId: turn.dashboardId,
      editor: turn.editor,
      threadId: turn.metadata.threadId,
      themes: turn.themes,
      projectContext: turn.projectContext,
    }
    const apiKeys = this.apiKeys
    const agent = buildAgent(this.engine, this.model, context, draftScopeOf(context, turn.metadata.turnId))
    return createAgentUIStream({
      agent,
      uiMessages: withContextNotes(stubEarlierToolResults(turn.messages)),
      originalMessages: turn.messages,
      abortSignal: turn.signal,
      messageMetadata: ({ part }) => (part.type === 'start' ? turn.metadata : undefined),
      onStepEnd: (step) => {
        turn.countUsage({
          model: step.model.modelId,
          inputTokens: step.usage.inputTokens,
          outputTokens: step.usage.outputTokens,
          cacheReadTokens: step.usage.inputTokenDetails.cacheReadTokens,
          cacheWriteTokens: step.usage.inputTokenDetails.cacheWriteTokens,
        })
      },
      onEnd: async ({ messages }) => {
        await agent.toolsSettled()
        await turn.end(messages)
      },
      onError: (error) => {
        const message = redact(errorMessage(error), apiKeys)
        this.log.warn(`turn ${turn.metadata.turnId} failed: ${message}`)
        return message
      },
    })
  }
}
