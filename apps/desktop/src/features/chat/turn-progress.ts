import { isReasoningUIPart, isTextUIPart } from 'ai'
import type { AgentUIMessage } from '~/lib/engine'

type Part = AgentUIMessage['parts'][number]
type ToolPart = Extract<Part, { type: `tool-${string}` }>
export type ToolState = ToolPart['state']

const SETTLED_TOOL_STATES = new Set<ToolState>(['output-available', 'output-error', 'output-denied'])

const isToolPart = (part: Part): part is ToolPart => part.type.startsWith('tool-')

function shows(part: Part) {
  if (isTextUIPart(part) || isReasoningUIPart(part)) return part.text.trim() !== ''
  return isToolPart(part)
}

export type StepWait = 'none' | 'now' | 'after-text'

export const POST_TEXT_WAIT_MS = 400

function waitAfter(last: Part): StepWait {
  if (isTextUIPart(last)) return last.state === 'done' ? 'after-text' : 'none'
  if (isReasoningUIPart(last)) return last.state === 'done' ? 'now' : 'none'
  return isToolPart(last) && settled(last) ? 'now' : 'none'
}

export function stepWait(parts: Part[], streaming: boolean): StepWait {
  if (!streaming) return 'none'
  const lastIndex = parts.findLastIndex(shows)
  if (lastIndex === -1) return 'now'
  if (parts.slice(lastIndex + 1).some((part) => part.type === 'step-start')) return 'now'
  const last = parts[lastIndex]
  return last ? waitAfter(last) : 'now'
}

function settled(part: ToolPart) {
  if (!SETTLED_TOOL_STATES.has(part.state)) return false
  return !(part.state === 'output-available' && part.preliminary)
}

export const EMPTY_REPLY_ERROR = 'The agent ended before replying. Try again.'

function unwrapErrorMessage(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return raw
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'error' in parsed &&
      typeof parsed.error === 'string' &&
      parsed.error.trim() !== ''
    ) {
      return parsed.error
    }
  } catch {
    return raw
  }
  return raw
}

export function turnErrorMessage(
  messages: readonly AgentUIMessage[],
  busy: boolean,
  error: Error | undefined,
): string | undefined {
  if (error) return unwrapErrorMessage(error.message) || EMPTY_REPLY_ERROR
  if (busy) return undefined
  const last = messages.at(-1)
  if (last?.role === 'assistant' && last.parts.length === 0) {
    return last.metadata?.error ?? EMPTY_REPLY_ERROR
  }
  return undefined
}
