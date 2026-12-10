import { readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { callTool } from '../fakes.ts'
import type { CodexLaunch, CodexSpawn, JsonRpcMessage } from './rpc.ts'

const shQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

export function fakeCodex(stage: string) {
  const s = shQuote(stage)
  const bun = shQuote(process.execPath)
  const appServer = shQuote(`
import fs from 'node:fs'
import path from 'node:path'
const stage = ${JSON.stringify(stage)}
const home = process.env.CODEX_HOME ?? path.join(process.env.HOME, '.codex')
const auth = path.join(home, 'auth.json')
const reply = (id, result) => console.log(JSON.stringify({ id, result }))
const fail = (id, message) => console.log(JSON.stringify({ id, error: { code: -32600, message } }))
for await (const line of console) {
  const message = JSON.parse(line)
  if (message.id === undefined) continue
  if (fs.existsSync(path.join(stage, 'hang'))) {
    fs.writeFileSync(path.join(stage, 'hung.pid'), String(process.pid))
    continue
  }
  if (message.method === 'initialize') {
    reply(message.id, { userAgent: 'fake', codexHome: home, platformFamily: 'unix', platformOs: 'macos' })
  } else if (message.method === 'account/read') {
    const account = fs.existsSync(auth) ? JSON.parse(fs.readFileSync(auth, 'utf8')) : null
    reply(message.id, { account, requiresOpenaiAuth: true })
  } else if (message.method === 'thread/start') {
    reply(message.id, { thread: { id: 'thread-1' }, model: message.params?.model ?? 'gpt-fake' })
  } else if (message.method === 'turn/start') {
    reply(message.id, { turn: { id: 'turn-1', status: 'inProgress', error: null } })
    process.on('SIGTERM', () => {})
    setInterval(() => {}, 1000)
    fs.writeFileSync(path.join(stage, 'turn.pid'), String(process.pid))
  } else if (message.method === 'model/list') {
    const models = path.join(stage, 'models.json')
    if (!fs.existsSync(models)) {
      const error = path.join(stage, 'models-error.txt')
      fail(message.id, fs.existsSync(error) ? fs.readFileSync(error, 'utf8') : 'model list unavailable')
      continue
    }
    const all = JSON.parse(fs.readFileSync(models, 'utf8'))
    const start = Number(message.params?.cursor ?? 0)
    const next = start + 2 < all.length ? String(start + 2) : null
    reply(message.id, { data: all.slice(start, start + 2), nextCursor: next })
  } else {
    fail(message.id, 'Method not supported')
  }
}
if (!fs.existsSync(path.join(stage, 'turn.pid'))) process.exit(0)
`)
  return `#!/bin/sh
STAGE=${s}
if [ "$1" = "--version" ]; then
  echo 'codex-cli 1.0.0'
  exit 0
fi
printf '%s\\n' "$*" >> "$STAGE/runs.log"
printf '%s %s\\n' "$1" "\${CODEX_INTERNAL_ORIGINATOR_OVERRIDE:-codex_cli_rs}" >> "$STAGE/originators.log"
HOME_DIR="\${CODEX_HOME:-$HOME/.codex}"
if [ -n "$CODEX_HOME" ] && [ ! -e "$HOME_DIR" ]; then
  echo 'Error: CODEX_HOME points to a folder that does not exist' >&2
  exit 1
fi
if [ "$1" = "login" ]; then
  echo 'Starting local login server on http://localhost:1455.' >&2
  echo 'If your browser did not open, navigate to this URL to authenticate:' >&2
  echo '' >&2
  echo 'https://auth.openai.com/oauth/authorize?response_type=code&state=xyz' >&2
  while [ ! -f "$STAGE/finish" ]; do sleep 0.01; done
  mkdir -p "$HOME_DIR"
  cp "$STAGE/finish" "$HOME_DIR/auth.json"
  echo 'Successfully logged in' >&2
  exit 0
fi
if [ "$1" = "app-server" ]; then
  exec ${bun} -e ${appServer}
fi
exit 2
`
}

export const chatgptPlan = { type: 'chatgpt', email: 'ada@example.com', planType: 'plus' }

export async function codexSignIn(codexHome: string, signedInAs: object = chatgptPlan) {
  await mkdir(codexHome, { recursive: true })
  await writeFile(join(codexHome, 'auth.json'), JSON.stringify(signedInAs))
}

export type CodexBeat =
  | { text: string }
  | { reasoning: string }
  | { call: string; input: Record<string, unknown> }
  | { notify: string; params: Record<string, unknown> }
  | { fail: Record<string, unknown> }

export interface CodexRun {
  launch: CodexLaunch
  requests: { method: string; params: Record<string, unknown> }[]
  results: unknown[]
  closed: boolean
}

interface ScriptedCodexModel {
  id: string
  model?: string
  displayName?: string
  hidden?: boolean
}

export interface ScriptedCodexOptions {
  models?: ScriptedCodexModel[]
}

export function scriptedCodex(turns: CodexBeat[][], options: ScriptedCodexOptions = {}) {
  const runs: CodexRun[] = []
  const threads = new Set<string>()
  let played = 0
  const spawn: CodexSpawn = (launch) => {
    const run: CodexRun = { launch, requests: [], results: [], closed: false }
    runs.push(run)
    const outbox = new Outbox()
    const stop = Promise.withResolvers<'stopped'>()
    let config: Record<string, unknown> = {}
    const reply = (id: JsonRpcMessage['id'], result: unknown) => outbox.push({ id, result })
    const handle = (message: JsonRpcMessage) => {
      if (message.method === undefined) return
      const params = (message.params ?? {}) as Record<string, unknown>
      if (message.id !== undefined) run.requests.push({ method: message.method, params })
      if (message.method === 'initialize') {
        reply(message.id, { userAgent: 'fake', codexHome: launch.env.CODEX_HOME })
      }
      if (message.method === 'account/read') {
        reply(message.id, { account: accountOf(launch.env.CODEX_HOME), requiresOpenaiAuth: true })
      }
      if (message.method === 'model/list') reply(message.id, { data: options.models ?? [], nextCursor: null })
      if (message.method === 'thread/start' || message.method === 'thread/resume') {
        const threadId = message.method === 'thread/start' ? crypto.randomUUID() : String(params.threadId)
        if (!threads.has(threadId) && message.method === 'thread/resume') {
          const error = { code: -32600, message: `no rollout found for thread id ${threadId}` }
          outbox.push({ id: message.id, error })
          return
        }
        threads.add(threadId)
        config = (params.config ?? {}) as Record<string, unknown>
        reply(message.id, { thread: { id: threadId }, model: params.model ?? 'gpt-test' })
      }
      if (message.method === 'turn/start') {
        const turnId = crypto.randomUUID()
        reply(message.id, { turn: { id: turnId, status: 'inProgress', items: [], error: null } })
        const script = turns[played++] ?? [{ text: 'ok' }]
        const threadId = String(params.threadId)
        const context = { run, outbox, config, threadId, turnId, stopped: stop.promise }
        void playTurn(script, context)
      }
      if (message.method === 'turn/interrupt') {
        stop.resolve('stopped')
        reply(message.id, {})
      }
    }
    return {
      messages: outbox.messages(),
      send: handle,
      close: async () => {
        run.closed = true
        outbox.end()
      },
    }
  }
  return { spawn, runs, forget: () => threads.clear() }
}

function accountOf(codexHome: string | undefined) {
  if (!codexHome) return null
  try {
    return JSON.parse(readFileSync(join(codexHome, 'auth.json'), 'utf8')) as object
  } catch {
    return null
  }
}

class Outbox {
  private readonly queue: JsonRpcMessage[] = []
  private wake = Promise.withResolvers<void>()
  private ended = false

  push(message: JsonRpcMessage) {
    this.queue.push(message)
    this.wake.resolve()
  }

  end() {
    this.ended = true
    this.wake.resolve()
  }

  async *messages() {
    for (;;) {
      const next = this.queue.shift()
      if (next) {
        yield next
        continue
      }
      if (this.ended) return
      await this.wake.promise
      this.wake = Promise.withResolvers<void>()
    }
  }
}

interface TurnContext {
  run: CodexRun
  outbox: Outbox
  config: Record<string, unknown>
  threadId: string
  turnId: string
  stopped: Promise<'stopped'>
}

async function playTurn(script: CodexBeat[], context: TurnContext) {
  const { outbox, threadId, turnId } = context
  const notify = (method: string, params: Record<string, unknown>) =>
    outbox.push({ method, params: { threadId, turnId, ...params } })
  const complete = (status: string, error: unknown = null) =>
    outbox.push({
      method: 'turn/completed',
      params: { threadId, turn: { id: turnId, status, error, items: [] } },
    })
  notify('turn/started', { turn: { id: turnId, status: 'inProgress' } })
  let item = 0
  for (const beat of script) {
    const itemId = `item-${item++}`
    if ('text' in beat) {
      notify('item/started', { item: { type: 'agentMessage', id: itemId, text: '' } })
      notify('item/agentMessage/delta', { itemId, delta: beat.text })
      notify('item/completed', { item: { type: 'agentMessage', id: itemId, text: beat.text } })
    }
    if ('reasoning' in beat) {
      notify('item/started', { item: { type: 'reasoning', id: itemId, summary: [], content: [] } })
      notify('item/reasoning/summaryPartAdded', { itemId, summaryIndex: 0 })
      notify('item/reasoning/summaryTextDelta', { itemId, summaryIndex: 0, delta: beat.reasoning })
      notify('item/completed', { item: { type: 'reasoning', id: itemId, summary: [beat.reasoning] } })
    }
    if ('notify' in beat) notify(beat.notify, beat.params)
    if ('fail' in beat) {
      notify('error', { error: beat.fail, willRetry: false })
      complete('failed', beat.fail)
      return
    }
    if ('call' in beat) {
      const answer = await Promise.race([callOverMcp(context, beat.call, beat.input), context.stopped])
      if (answer === 'stopped') {
        complete('interrupted')
        return
      }
      context.run.results.push(answer)
    }
  }
  const usage = {
    inputTokens: 10,
    cachedInputTokens: 6,
    outputTokens: 4,
    reasoningOutputTokens: 0,
    totalTokens: 14,
  }
  notify('thread/tokenUsage/updated', { tokenUsage: { total: usage, last: usage, modelContextWindow: null } })
  complete('completed')
}

function callOverMcp(context: TurnContext, name: string, input: Record<string, unknown>) {
  const server = context.config['mcp_servers.etlo'] as { url: string; bearer_token_env_var: string }
  const token = context.run.launch.env[server.bearer_token_env_var]
  return callTool(server.url, { Authorization: `Bearer ${token}` }, name, input)
}
