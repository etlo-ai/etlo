import type { AnthropicLanguageModelOptions } from '@ai-sdk/anthropic'
import type { OpenAILanguageModelResponsesOptions } from '@ai-sdk/openai'
import {
  isStepCount,
  ToolLoopAgent,
  type InferAgentUIMessage,
  type LanguageModel,
  type ModelMessage,
} from 'ai'
import type { Engine } from '../engine.ts'
import type { DraftScope } from './editor-tools.ts'
import {
  allLoadoutToolNames as agentToolNames,
  loadoutInstructions as agentInstructions,
  loadoutTools as toolsFor,
  type AgentContext,
  type ToolScope,
} from './loadouts.ts'
import type { MessageContext } from './message-context.ts'
import { AGENT_EFFORT } from './providers.ts'

export { AGENT_EFFORT, agentInstructions, agentToolNames, toolsFor, type AgentContext, type ToolScope }

const CACHE_MARK = { type: 'ephemeral' } as const

// Anthropic: a request honours four cache marks, so a step's mark moves to its newest message.
// AI SDK: the messages prepareStep returns carry forward to later steps, marks included.
function cacheNewestMessage(messages: ModelMessage[]): ModelMessage[] {
  return messages.map((message, index) => {
    const { cacheControl: _, ...anthropic } = message.providerOptions?.anthropic ?? {}
    const marked = index === messages.length - 1 ? { ...anthropic, cacheControl: CACHE_MARK } : anthropic
    return { ...message, providerOptions: { ...message.providerOptions, anthropic: marked } }
  })
}

export function buildAgent(engine: Engine, model: LanguageModel, context: AgentContext, draft?: DraftScope) {
  const instructions = agentInstructions(context)
  const running = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()

  const agent = new ToolLoopAgent({
    model,
    instructions: {
      role: 'system',
      content: instructions,
      providerOptions: { anthropic: { cacheControl: CACHE_MARK } },
    },
    tools: toolsFor(engine, context.principal, {
      draft,
      thread: context.threadId,
      keepsThemes: context.themes !== undefined,
    }),
    stopWhen: isStepCount(40),
    onToolExecutionStart: ({ toolCall }) => {
      running.set(toolCall.toolCallId, Promise.withResolvers())
    },
    onToolExecutionEnd: ({ toolCall }) => {
      running.get(toolCall.toolCallId)?.resolve()
      running.delete(toolCall.toolCallId)
    },
    // AI SDK: without an onError, streamText prints every error whole to the console.
    onError: () => {},
    // AI SDK: each provider reads only its own key of providerOptions, so both can be set.
    providerOptions: {
      anthropic: {
        effort: AGENT_EFFORT,
        // Anthropic: display 'updates' returns thinking updates between tool calls.
        thinking: { type: 'adaptive', display: 'updates' },
        // Anthropic: 'default' retries a turn its safety classifiers block on its recommended fallback model.
        fallbacks: 'default',
      } satisfies AnthropicLanguageModelOptions,
      openai: {
        reasoningEffort: AGENT_EFFORT,
        reasoningSummary: 'auto',
        textVerbosity: 'low',
      } satisfies OpenAILanguageModelResponsesOptions,
    },
    prepareStep: ({ messages }) => ({ messages: cacheNewestMessage(messages) }),
  })
  return Object.assign(agent, {
    toolsSettled: () => Promise.all([...running.values()].map((call) => call.promise)),
  })
}

const STOPPED_TOOL_CALL =
  'The user pressed stop before this tool call returned, so there is no result. It may still have taken effect; check before relying on it.'

interface ToolPartState {
  type: string
  state?: string
  preliminary?: boolean
}

function unfinished(part: ToolPartState) {
  if (!part.type.startsWith('tool-') && part.type !== 'dynamic-tool') return false
  if (part.state === 'input-available') return true
  return part.state === 'output-available' && part.preliminary === true
}

// AI SDK: a tool call left without a result fails the whole prompt with MissingToolResultsError.
export function closeInterruptedToolCalls<T extends { role: string; parts: ToolPartState[] }>(
  messages: T[],
): T[] {
  return messages.map((message) =>
    message.role !== 'assistant'
      ? message
      : {
          ...message,
          parts: message.parts.map((part) =>
            unfinished(part)
              ? {
                  ...part,
                  state: 'output-error',
                  errorText: STOPPED_TOOL_CALL,
                  output: undefined,
                  preliminary: undefined,
                }
              : part,
          ),
        },
  )
}

export type TurnFailure = 'usage_limit' | 'signed_out'

export type AgentUIMessage = InferAgentUIMessage<
  ReturnType<typeof buildAgent>,
  {
    turnId?: string
    threadId?: string
    failure?: TurnFailure
    error?: string
    context?: MessageContext
    workspace?: string
  }
>
