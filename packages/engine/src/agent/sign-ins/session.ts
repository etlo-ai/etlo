import { createHash } from 'node:crypto'
import { type DynamicToolUIPart, getToolName, isToolUIPart, type ToolUIPart } from 'ai'
import type { SignInId } from '../../shared/types.ts'
import type { AgentUIMessage } from '../agent.ts'
import type { RuntimeTurn } from '../agent-turn.ts'
import { latestUserIndex, userText } from '../message-context.ts'

export type SessionOpening =
  | {
      kind: 'resume'
      sessionId: string
      prompt: string
    }
  | {
      kind: 'new'
      prompt: string
    }

const RESULT_CHARACTERS = 400

const SHORTENED_CHARACTERS = 100_000

const LEFT_OUT = '(Earlier messages were left out, as the conversation grew too long.)'

export type OpeningTurn = Pick<RuntimeTurn, 'messages'>

export function sessionOpening(
  signIn: SignInId,
  turn: OpeningTurn & Pick<RuntimeTurn, 'thread'>,
  instructions: string,
): SessionOpening {
  const recorded = turn.thread.cliSession
  if (recorded?.signIn !== signIn) return newSession(turn)
  if (recorded.instructionsHash !== instructionsHash(instructions)) return newSession(turn)
  return { kind: 'resume', sessionId: recorded.id, prompt: latestUserText(turn) }
}

export function instructionsHash(instructions: string) {
  return createHash('sha256').update(instructions).digest('hex').slice(0, 16)
}

export function newSession(turn: OpeningTurn): SessionOpening {
  const earlier = turn.messages.slice(0, lastUserIndex(turn.messages))
  return transcriptOpening(turn, earlier.flatMap(messageLines))
}

export function shortenedSession(turn: OpeningTurn): SessionOpening {
  const earlier = turn.messages.slice(0, lastUserIndex(turn.messages))
  const lines = earlier.flatMap(messageLines)
  const kept: string[] = []
  let characters = 0
  for (const line of lines.toReversed()) {
    characters += line.length + 1
    if (characters > SHORTENED_CHARACTERS) break
    kept.unshift(line)
  }
  const cut = kept.length < lines.length
  if (cut) kept.unshift(LEFT_OUT)
  return transcriptOpening(turn, kept)
}

function transcriptOpening(turn: OpeningTurn, transcript: string[]): SessionOpening {
  const latest = latestUserText(turn)
  if (transcript.length === 0) return { kind: 'new', prompt: latest }
  const prompt = [
    'This conversation began before this session. Here it is so far, with each tool call you made and its result:',
    '',
    '<conversation>',
    ...transcript,
    '</conversation>',
    '',
    "The user's new message:",
    '',
    latest,
  ].join('\n')
  return { kind: 'new', prompt }
}

function lastUserIndex(messages: AgentUIMessage[]) {
  const index = latestUserIndex(messages)
  return index === -1 ? messages.length : index
}

function latestUserText(turn: OpeningTurn) {
  const latest = turn.messages[latestUserIndex(turn.messages)]
  if (!latest) return ''
  return userText(latest)
}

function messageLines(message: AgentUIMessage): string[] {
  if (message.role === 'user') {
    const text = userText(message)
    return text.trim() === '' ? [] : [`User: ${text}`]
  }
  return message.parts.flatMap((part): string[] => {
    if (part.type === 'text') return part.text.trim() === '' ? [] : [`Assistant: ${part.text}`]
    if (!isToolUIPart(part)) return []
    const input = JSON.stringify(part.input ?? {})
    return [`Tool call ${getToolName(part)}, input ${input}: ${toolOutcome(part)}`]
  })
}

function toolOutcome(part: ToolUIPart | DynamicToolUIPart) {
  if (part.state === 'output-error') return `failed with ${shortened(part.errorText)}`
  if (part.state !== 'output-available') return 'no result'
  const text = typeof part.output === 'string' ? part.output : JSON.stringify(part.output ?? null)
  return `returned ${shortened(text)}`
}

function shortened(text: string) {
  if (text.length <= RESULT_CHARACTERS) return text
  return `${text.slice(0, RESULT_CHARACTERS)}… (cut)`
}
