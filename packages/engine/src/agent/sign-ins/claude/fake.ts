import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  McpServerConfig,
  ModelInfo,
  Options,
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'
import { callTool, tempFolder } from '../fakes.ts'
import type { ClaudeQuery } from './cli.ts'

const shQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

export function fakeClaude(stage: string) {
  const s = shQuote(stage)
  const bun = shQuote(process.execPath)
  const streamJson = shQuote(`
import fs from 'node:fs'
import path from 'node:path'
const stage = ${JSON.stringify(stage)}
const models = path.join(stage, 'models.json')
if (!fs.existsSync(models)) {
  console.error(fs.existsSync(path.join(stage, 'models-error.txt')) ? fs.readFileSync(path.join(stage, 'models-error.txt'), 'utf8') : 'Claude Code could not start')
  process.exit(1)
}
for await (const line of console) {
  if (!line.trim()) continue
  const message = JSON.parse(line)
  if (message.type !== 'control_request' || message.request.subtype !== 'initialize') continue
  const response = { commands: [], agents: [], output_style: 'default', available_output_styles: [], models: JSON.parse(fs.readFileSync(models, 'utf8')), account: {} }
  console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } }))
}
process.exit(0)
`)
  return `#!/bin/sh
STAGE=${s}
if [ "$1" = "--version" ]; then
  echo '1.0.0 (Claude Code)'
  exit 0
fi
printf '%s\\n' "$*" >> "$STAGE/runs.log"
if [ -f "$STAGE/hang" ]; then
  printf '%s' "$$" > "$STAGE/hung.pid"
  exec sleep 300
fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  STATUS=$(cat "$STAGE/status.json")
  printf '%s' "$STATUS"
  case "$STATUS" in
    *'"loggedIn":true'*) exit 0 ;;
    *) exit 1 ;;
  esac
fi
if [ "$1" = "auth" ] && [ "$2" = "login" ]; then
  sleep 300 &
  CHILD=$!
  printf '%s' "$CHILD" > "$STAGE/child.pid"
  echo 'Opening browser to sign in…'
  echo "If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&state=abc"
  echo 'Paste code here if prompted > '
  while [ ! -f "$STAGE/finish" ]; do sleep 0.01; done
  case " $* " in
    *" --claudeai "*) cp "$STAGE/finish" "$STAGE/status.json" ;;
    *) printf '%s' '{"loggedIn":true,"authMethod":"claude.ai","apiKeySource":"/login managed key"}' > "$STAGE/status.json" ;;
  esac
  kill "$CHILD" 2>/dev/null || true
  echo 'Login successful.'
  exit 0
fi
case " $* " in
  *" stream-json "*) exec ${bun} -e ${streamJson} ;;
esac
exit 2
`
}

export const claudePlan = {
  loggedIn: true,
  authMethod: 'claude.ai',
  apiProvider: 'firstParty',
  email: 'ada@example.com',
  subscriptionType: 'max',
}
export const claudeSignedOut = { loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' }

export async function claudeStage(status: object) {
  const stage = await tempFolder('etlo-fake-claude-')
  await writeFile(join(stage, 'status.json'), JSON.stringify(status))
  return stage
}

export type ClaudeBeat =
  | { text: string }
  | { thinking: string }
  | { call: string; input: Record<string, unknown>; streamInput?: string[] }
  | { message: Record<string, unknown> }
  | { result: Record<string, unknown> }
  | { waitFor: Promise<unknown> }

export interface ClaudeCall {
  options: Options
  prompts: string[]
  servers?: Record<string, McpServerConfig>
  interrupted: boolean
  closed: boolean
  results: unknown[]
}

export interface ScriptedClaudeOptions {
  forgetting?: 'result' | 'thrown'
  models?: ModelInfo[]
}

export function scriptedClaude(turns: ClaudeBeat[][], options: ScriptedClaudeOptions = {}) {
  const calls: ClaudeCall[] = []
  const sessions = new Set<string>()
  const forgetting = options.forgetting ?? 'result'
  let played = 0
  const query: ClaudeQuery = ({ prompt, options: queried }) => {
    const call: ClaudeCall = { options: queried, prompts: [], interrupted: false, closed: false, results: [] }
    calls.push(call)
    const stop = Promise.withResolvers<'stopped'>()
    async function* play(): AsyncGenerator<SDKMessage, void> {
      for await (const message of prompt) {
        const script = turns[played++] ?? [{ text: 'ok' }]
        call.prompts.push(promptText(message))
        const sessionId = queried.resume ?? queried.sessionId ?? crypto.randomUUID()
        if (queried.resume && !sessions.has(queried.resume)) {
          const said = `No conversation found with session ID: ${queried.resume}`
          if (forgetting === 'thrown') throw new Error(`Claude Code process exited with code 1: ${said}`)
          yield sdk({
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            errors: [said],
            usage: usageOf(0, 0),
            session_id: sessionId,
          })
          continue
        }
        sessions.add(sessionId)
        yield sdk({
          type: 'system',
          subtype: 'init',
          session_id: sessionId,
          model: queried.model ?? 'claude-test',
          apiKeySource: 'none',
          tools: [],
        })
        yield* beats(script, call, stop.promise, sessionId)
      }
    }
    return Object.assign(play(), {
      interrupt: async () => {
        call.interrupted = true
        stop.resolve('stopped')
        return undefined
      },
      setMcpServers: async (servers: Record<string, McpServerConfig>) => {
        call.servers = servers
        return { added: Object.keys(servers), removed: [], errors: {} }
      },
      supportedModels: async () => options.models ?? [],
      close: () => {
        call.closed = true
      },
    })
  }
  return { query, calls, forget: () => sessions.clear() }
}

async function* beats(
  script: ClaudeBeat[],
  call: ClaudeCall,
  stopped: Promise<'stopped'>,
  sessionId: string,
) {
  let index = 0
  for (const beat of script) {
    if ('text' in beat) yield* block(index++, 'text', beat.text, sessionId)
    if ('thinking' in beat) yield* block(index++, 'thinking', beat.thinking, sessionId)
    if ('message' in beat) yield sdk({ session_id: sessionId, ...beat.message })
    if ('waitFor' in beat) await beat.waitFor
    if ('result' in beat) {
      yield sdk({ type: 'result', usage: usageOf(1, 1), session_id: sessionId, ...beat.result })
      return
    }
    if ('call' in beat) {
      if (beat.streamInput) {
        yield* toolUseBlock(index++, beat.call, beat.streamInput, sessionId)
      }
      const answer = await Promise.race([callOverMcp(call, beat.call, beat.input), stopped])
      if (answer === 'stopped') {
        yield sdk({
          type: 'result',
          subtype: 'error_during_execution',
          is_error: false,
          errors: [],
          usage: usageOf(2, 0),
          terminal_reason: 'aborted_tools',
          session_id: sessionId,
        })
        return
      }
      call.results.push(answer)
    }
  }
  yield sdk({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: '',
    usage: usageOf(2, 4, { read: 6, write: 2 }),
    session_id: sessionId,
  })
}

function* block(index: number, kind: 'text' | 'thinking', text: string, sessionId: string) {
  const delta = kind === 'text' ? { type: 'text_delta', text } : { type: 'thinking_delta', thinking: text }
  const start =
    kind === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '', signature: '' }
  const events = [
    { type: 'content_block_start', index, content_block: start },
    { type: 'content_block_delta', index, delta },
    { type: 'content_block_stop', index },
  ]
  for (const event of events) {
    yield sdk({ type: 'stream_event', event, parent_tool_use_id: null, session_id: sessionId })
  }
}

function* toolUseBlock(index: number, name: string, chunks: string[], sessionId: string) {
  const events: Record<string, unknown>[] = [
    {
      type: 'content_block_start',
      index,
      content_block: { type: 'tool_use', id: `toolu_${index}`, name: `mcp__etlo__${name}`, input: {} },
    },
    ...chunks.map((partial_json) => ({
      type: 'content_block_delta',
      index,
      delta: { type: 'input_json_delta', partial_json },
    })),
    { type: 'content_block_stop', index },
  ]
  for (const event of events) {
    yield sdk({ type: 'stream_event', event, parent_tool_use_id: null, session_id: sessionId })
  }
}

function callOverMcp(call: ClaudeCall, name: string, input: Record<string, unknown>) {
  const server = call.servers?.etlo
  if (server?.type !== 'http') throw new Error('The turn set no HTTP MCP server named etlo')
  return callTool(server.url, server.headers ?? {}, name, input)
}

const usageOf = (input: number, output: number, cache = { read: 0, write: 0 }) => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: cache.read,
  cache_creation_input_tokens: cache.write,
})

const sdk = (message: Record<string, unknown>) => ({ uuid: crypto.randomUUID(), ...message }) as SDKMessage

function promptText(message: SDKUserMessage) {
  const { content } = message.message
  if (typeof content === 'string') return content
  return content.map((part) => (part.type === 'text' ? part.text : '')).join('')
}

export const assistantError = (error: string, text: string) => ({
  type: 'assistant',
  error,
  parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'text', text }] },
})
