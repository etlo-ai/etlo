import type { Options, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { errorMessage } from '@etlo/connector-sdk'
import { AGENT_EFFORT } from '../../providers.ts'
import type { AgentModelOption, AgentProvider } from '../../providers.ts'
import {
  type CliAnswer,
  type CliTurnOutcome,
  MCP_SERVER_NAME,
  TOOL_RESULT_TOKENS,
  TOOL_TIMEOUT_MS,
} from '../answer.ts'
import { startStep, stopOnAbort } from '../deadlines.ts'
import type { ReadSetup } from '../logins.ts'
import { lastLine, withTimeout } from '../processes.ts'
import type { SessionOpening } from '../session.ts'
import type { CliRun, CliSessionOptions, ProviderCli, ProviderCliOptions } from '../sign-ins.ts'
import { ClaudeTurnReader, forgottenSession } from './reader.ts'

export type ClaudeSession = AsyncIterable<SDKMessage> &
  Pick<Query, 'interrupt' | 'setMcpServers' | 'supportedModels' | 'close'>

export type ClaudeQuery = (params: {
  prompt: AsyncIterable<SDKUserMessage>
  options: Options
}) => ClaudeSession

const PLANS = 'Claude Pro and above'

export class ClaudeCli implements ProviderCli {
  readonly name = 'Claude'
  readonly cli = 'Claude Code'
  readonly plans = PLANS
  readonly provider: AgentProvider = 'anthropic'
  readonly loginArgs = ['auth', 'login', '--claudeai']

  constructor(private readonly options: ProviderCliOptions) {}

  signInPage(url: URL) {
    const claude =
      url.hostname === 'claude.com' || url.hostname === 'claude.ai' || url.hostname.endsWith('.claude.com')
    return claude && url.pathname.includes('/oauth/authorize')
  }

  environment() {
    return { DISABLE_UPDATES: '1', MAX_MCP_OUTPUT_TOKENS: String(TOOL_RESULT_TOKENS) }
  }

  async readSignIn(run: CliRun): Promise<ReadSetup> {
    const child = this.options.processes.spawn([run.executable, 'auth', 'status', '--json'], {
      cwd: run.cwd,
      env: run.env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: run.timeoutMs,
    })
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    const code = await child.exited
    let status: ClaudeAuthStatus
    try {
      status = JSON.parse(stdout) as ClaudeAuthStatus
    } catch {
      const said = lastLine(stderr) ?? `exit code ${code}`
      throw new Error(`Claude Code didn't say whether it is signed in (${said}). Try again.`)
    }
    return claudeSetup(status)
  }

  async listModels(run: CliRun): Promise<AgentModelOption[]> {
    const done = Promise.withResolvers<void>()
    // Claude Agent SDK: it quotes the process's stderr in the error it throws when the process exits.
    const session = await this.launch(run, noMessage(done.promise), {}, () => {})
    try {
      const listing = session.supportedModels()
      const models = await withTimeout(listing, run.timeoutMs, 'Claude Code took too long to list its models')
      return models.map((model) => ({ id: model.value, label: model.displayName || model.value }))
    } finally {
      done.resolve()
      session.close()
    }
  }

  async runSession(
    run: CliRun,
    opening: SessionOpening,
    answer: CliAnswer,
    session: CliSessionOptions,
  ): Promise<CliTurnOutcome | 'forgotten'> {
    const sessionId = opening.kind === 'resume' ? opening.sessionId : crypto.randomUUID()
    session.opened(sessionId)
    const ready = Promise.withResolvers<boolean>()
    const done = Promise.withResolvers<void>()
    const prompt = oneMessage(opening.prompt, ready.promise, done.promise)
    const stderr = (data: string) => session.log.debug(`Claude Code: ${answer.redact(data.trimEnd())}`)
    const query = await this.launch(run, prompt, sessionOptions(opening, sessionId, session), stderr)
    const reading = new ClaudeTurnReader(answer, session.model)
    const stopping = stopOnAbort(session.signal, claudeStop(query), session)
    try {
      await connectTools(query, answer, session)
      ready.resolve(true)
      for await (const message of query) {
        reading.read(message)
        if (message.type === 'result') done.resolve()
      }
    } catch (error: unknown) {
      if (forgottenSession(errorMessage(error))) return 'forgotten'
      throw error
    } finally {
      ready.resolve(false)
      done.resolve()
      stopping.dispose()
      query.close()
    }
    if (reading.forgotten()) return 'forgotten'
    return reading.outcome()
  }

  private async launch(
    run: CliRun,
    prompt: AsyncIterable<SDKUserMessage>,
    added: Partial<Options>,
    stderr: (text: string) => void,
  ): Promise<ClaudeSession> {
    const query = await this.loadQuery()
    const options: Options = {
      pathToClaudeCodeExecutable: run.executable,
      cwd: run.cwd,
      env: { ...run.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'etlo' },
      tools: [],
      settingSources: [],
      strictMcpConfig: true,
      permissionMode: 'dontAsk',
      spawnClaudeCodeProcess: (spawn) => this.options.processes.spawnForSdk(spawn, stderr),
      ...added,
    }
    return query({ prompt, options })
  }

  private async loadQuery(): Promise<ClaudeQuery> {
    const scripted = this.options.scripted?.claudeQuery
    if (scripted) return scripted
    const { query } = await import('@anthropic-ai/claude-agent-sdk')
    return query
  }
}

function sessionOptions(
  opening: SessionOpening,
  sessionId: string,
  session: CliSessionOptions,
): Partial<Options> {
  const resumed = opening.kind === 'resume' ? { resume: sessionId } : { sessionId }
  return {
    model: session.model,
    systemPrompt: session.instructions,
    allowedTools: session.tools.map((name) => `mcp__${MCP_SERVER_NAME}__${name}`),
    includePartialMessages: true,
    thinking: { type: 'adaptive', display: 'summarized' },
    settings: { showThinkingSummaries: true },
    effort: AGENT_EFFORT,
    ...resumed,
  }
}

async function connectTools(query: ClaudeSession, answer: CliAnswer, session: CliSessionOptions) {
  const server = {
    type: 'http' as const,
    url: session.mcpUrl.href,
    headers: { Authorization: `Bearer ${answer.token}` },
    // Claude Code: without alwaysLoad a server's tools may wait behind tool search, which `tools: []` leaves out.
    alwaysLoad: true,
    timeout: TOOL_TIMEOUT_MS,
  }
  const setting = query.setMcpServers({ [MCP_SERVER_NAME]: server })
  const result = await startStep(setting, session)
  if (MCP_SERVER_NAME in result.errors) {
    throw new Error(
      "Claude Code couldn't connect to Etlo's tools. Try again; if it keeps failing, use an API key.",
    )
  }
}

const claudeStop = (query: ClaudeSession) => ({
  interrupt: () => query.interrupt(),
  close: () => query.close(),
})

async function* oneMessage(text: string, ready: Promise<boolean>, done: Promise<void>) {
  const connected = await ready
  if (!connected) return
  const message: SDKUserMessage = {
    type: 'user',
    message: { role: 'user', content: text },
    parent_tool_use_id: null,
  }
  yield message
  // Claude Agent SDK: it closes the CLI's stdin once the input ends, and control requests travel on it.
  await done
}

type ClaudeAuthMethod =
  | 'none'
  | 'claude.ai'
  | 'oauth_token'
  | 'api_key'
  | 'api_key_helper'
  | 'third_party'
  | (string & {})

type ClaudeApiProvider = 'firstParty' | 'bedrock' | 'vertex' | (string & {})

interface ClaudeAuthStatus {
  loggedIn?: boolean
  authMethod?: ClaudeAuthMethod
  apiProvider?: ClaudeApiProvider
  apiKeySource?: string
  email?: string
  subscriptionType?: string
}

function claudeSetup(status: ClaudeAuthStatus): ReadSetup {
  if (!status.loggedIn || status.authMethod === 'none') return { state: 'signed_out' }
  const firstParty = status.apiProvider === undefined || status.apiProvider === 'firstParty'
  const plan = status.authMethod === 'claude.ai' && !status.apiKeySource && firstParty
  if (!plan) return { state: 'signed_in_without_plan', why: claudeWhy(status) }
  if (status.subscriptionType === 'free') {
    return {
      state: 'signed_in_without_plan',
      why: `Claude Code is signed in with a free Claude plan, which doesn't include it; ${PLANS} do.`,
    }
  }
  return { state: 'signed_in', email: status.email ?? null, plan: status.subscriptionType ?? null }
}

function claudeWhy(status: ClaudeAuthStatus) {
  if (status.apiKeySource) {
    return `Claude Code is signed in with an API key (${status.apiKeySource}), not a Claude plan.`
  }
  if (status.apiProvider !== undefined && status.apiProvider !== 'firstParty') {
    return `Claude Code runs on ${status.apiProvider}, not a Claude plan.`
  }
  if (status.authMethod === 'api_key' || status.authMethod === 'api_key_helper') {
    return 'Claude Code is signed in with an API key, not a Claude plan.'
  }
  return `Claude Code is signed in with ${status.authMethod ?? 'something other than a Claude plan'}, not a Claude plan.`
}

async function* noMessage(done: Promise<void>): AsyncGenerator<SDKUserMessage> {
  await done
  yield* []
}
