import type { ToolCall } from './scenario.ts'

type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

interface Transcript {
  calls: ToolCall[]
  texts: string[]
}

function toolNameOf(part: Json, type: string): string | null {
  if (type === 'dynamic-tool') return String(part.toolName)
  return type.startsWith('tool-') ? type.slice(5) : null
}

function toolCallOf(part: Json, type: string): ToolCall | null {
  const tool = toolNameOf(part, type)
  if (!tool) return null
  const errorText = typeof part.errorText === 'string' ? part.errorText : undefined
  return {
    tool,
    state: String(part.state),
    input: part.input,
    output: part.output,
    ...(errorText === undefined ? {} : { errorText }),
  }
}

export function transcriptOf(messages: unknown[]): Transcript {
  const calls: ToolCall[] = []
  const texts: string[] = []
  for (const message of messages) {
    if (!isObject(message) || message.role !== 'assistant' || !Array.isArray(message.parts)) continue
    for (const part of message.parts.filter(isObject)) {
      const type = String(part.type)
      if (type === 'text') texts.push(String(part.text))
      const call = toolCallOf(part, type)
      if (call) calls.push(call)
    }
  }
  return { calls, texts }
}

export function connectorAskingForSettings(calls: ToolCall[]) {
  const last = calls.findLast((call) => call.tool === 'test_connector')
  if (!last || !isObject(last.output) || last.output.status !== 'needs_settings') return null
  return isObject(last.input) && typeof last.input.id === 'string' ? last.input.id : null
}
