import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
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
import { withTimeout } from '../processes.ts'
import type { SessionOpening } from '../session.ts'
import type {
  CliRun,
  CliSessionOptions,
  ProviderCli,
  ProviderCliOptions,
  SignInFolders,
} from '../sign-ins.ts'
import { type CodexTurn, CodexTurnReader } from './reader.ts'
import { CodexConnection, CodexRpcError, type CodexSpawn, spawnAppServer } from './rpc.ts'

const PLANS = 'ChatGPT Plus and above'

// Codex: CODEX_INTERNAL_ORIGINATOR_OVERRIDE names the client in its User-Agent, over `clientInfo.name`.
const ORIGINATOR = 'etlo'

const NOT_AVAILABLE = 'Not available in Etlo: only Etlo’s tools can be used.'

const DECLINES: Record<string, unknown> = {
  'item/commandExecution/requestApproval': { decision: 'decline' },
  'item/fileChange/requestApproval': { decision: 'decline' },
  'item/permissions/requestApproval': { permissions: {}, scope: 'turn' },
  'item/tool/requestUserInput': { answers: {} },
  'mcpServer/elicitation/request': { action: 'decline', content: null, _meta: null },
  applyPatchApproval: { decision: { denied: { rejection: NOT_AVAILABLE } } },
  execCommandApproval: { decision: { denied: { rejection: NOT_AVAILABLE } } },
}

const TOKEN_VARIABLE = 'ETLO_MCP_TOKEN'

const TOOL_TIMEOUT_SEC = TOOL_TIMEOUT_MS / 1000

const STARTUP_TIMEOUT_SEC = 10

const SCHEMA_MAX_BYTES = 256 * 1024

const NO_BUILT_INS: Record<string, unknown> = {
  'features.shell_tool': false,
  'features.unified_exec': false,
  'features.view_image': false,
  web_search: 'disabled',
  'features.standalone_web_search': false,
  'features.multi_agent': false,
  'features.multi_agent_v2': false,
  // Codex: a model its catalog gives `multi_agent_version` v2 keeps spawn_agent and the other collaboration
  // tools, whatever the feature switches say, until agents.enabled is off.
  'agents.enabled': false,
  'features.enable_fanout': false,
  'features.apps': false,
  'features.plugins': false,
  'tools.update_plan.enabled': false,
  // Codex: its catalog's tool mode wins over these two; a `code_mode_only` model (nearly every one) still reaches
  // its tools through `exec`.
  'features.code_mode': false,
  'features.code_mode_only': false,
  'features.goals': false,
  'features.hooks': false,
  'features.image_generation': false,
  'features.memories': false,
  'features.tool_suggest': false,
  'features.request_permissions_tool': false,
  'features.shell_snapshot': false,
  'features.deferred_executor': false,
  'features.context_management': false,
  'features.current_time_reminder': false,
  'features.token_budget': false,
  'features.browser_use': false,
  'features.computer_use': false,
  'features.sleep_tool': false,
  'features.skill_search': false,
  'tools.experimental_request_user_input.enabled': false,
  'cloud.skills.enabled': false,
  'skills.include_instructions': false,
  default_permissions: ':read-only',
}

export interface CodexListener {
  stderr: (line: string) => void
  notification: (method: string, params: unknown) => void
}

interface ThreadOpened {
  thread: { id: string }
  model: string
}

export class CodexCli implements ProviderCli {
  readonly name = 'ChatGPT'
  readonly cli = 'Codex'
  readonly plans = PLANS
  readonly provider: AgentProvider = 'openai'
  readonly loginArgs = ['login']
  private readonly spawn: CodexSpawn

  constructor(private readonly options: ProviderCliOptions) {
    this.spawn = options.scripted?.codexSpawn ?? ((launch) => spawnAppServer(launch, options.processes))
  }

  signInPage(url: URL) {
    const openai = url.origin === 'https://auth.openai.com'
    return openai && (url.pathname === '/oauth/authorize' || url.pathname === '/authorize')
  }

  environment(folders: SignInFolders) {
    return { CODEX_HOME: folders.codexHome, CODEX_INTERNAL_ORIGINATOR_OVERRIDE: ORIGINATOR }
  }

  async prepare({ codexHome }: SignInFolders) {
    await mkdir(codexHome, { recursive: true, mode: 0o700 })
    const config = 'cli_auth_credentials_store = "file"\n'
    await writeFile(join(codexHome, 'config.toml'), config, { flag: 'wx', mode: 0o600 }).catch(
      (error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      },
    )
  }

  async readSignIn(run: CliRun): Promise<ReadSetup> {
    let lastSaid: string | undefined
    const connection = this.connect(run, {
      stderr: (line) => {
        lastSaid = line
      },
      notification: () => {},
    })
    let read: CodexAccountRead
    try {
      const reading = readAccount(connection)
      read = await withTimeout(reading, run.timeoutMs, 'it took too long to answer')
    } catch (error: unknown) {
      await connection.close()
      const said = lastSaid ?? errorMessage(error)
      throw new Error(`Codex didn't say whether it is signed in (${said}). Try again.`, { cause: error })
    }
    await connection.close()
    return codexSetup(read)
  }

  async listModels(run: CliRun): Promise<AgentModelOption[]> {
    const connection = this.connect(run, { stderr: () => {}, notification: () => {} })
    try {
      const listing = listPages(connection)
      const models = await withTimeout(listing, run.timeoutMs, 'Codex took too long to list its models')
      return models
        .filter((model) => !model.hidden)
        .map((model) => ({ id: model.model ?? model.id, label: model.displayName || model.id }))
    } finally {
      await connection.close()
    }
  }

  async runSession(
    run: CliRun,
    opening: SessionOpening,
    answer: CliAnswer,
    session: CliSessionOptions,
  ): Promise<CliTurnOutcome | 'forgotten'> {
    const reading = new CodexTurnReader(answer, session.log)
    const withToken: CliRun = { ...run, env: { ...run.env, [TOKEN_VARIABLE]: answer.token } }
    const connection = this.connect(withToken, {
      stderr: (line) => session.log.debug(`Codex: ${answer.redact(line)}`),
      notification: (method, params) => reading.read(method, params),
    })
    const stopping = stopOnAbort(session.signal, codexStop(connection, reading), session)
    try {
      await startStep(connection.initialize(), session)
      const thread = await openThread(connection, opening, run.cwd, session)
      if (thread === 'forgotten') return 'forgotten'
      session.opened(thread.thread.id)
      reading.model = thread.model
      await runTurn(connection, thread.thread.id, opening.prompt, session, reading)
    } finally {
      stopping.dispose()
      await connection.close()
    }
    return reading.outcome()
  }

  private connect(run: CliRun, listener: CodexListener): CodexConnection {
    const peer = this.spawn({
      executable: run.executable,
      args: ['app-server'],
      env: run.env,
      cwd: run.cwd,
      stderr: listener.stderr,
    })
    return new CodexConnection({
      peer,
      onRequest: (method) => this.decline(method),
      onNotification: listener.notification,
    })
  }

  private decline(method: string) {
    if (!(method in DECLINES)) throw new Error(`Etlo doesn't answer ${method}`)
    this.options.log.warn(`Codex asked for ${method}, which Etlo declined`)
    return DECLINES[method]
  }
}

async function openThread(
  connection: CodexConnection,
  opening: SessionOpening,
  cwd: string,
  session: CliSessionOptions,
): Promise<ThreadOpened | 'forgotten'> {
  const params = threadParams(cwd, session)
  if (opening.kind === 'new') {
    const starting = connection.request<ThreadOpened>('thread/start', params)
    return startStep(starting, session)
  }
  try {
    const resume = { threadId: opening.sessionId, ...params, excludeTurns: true }
    const resuming = connection.request<ThreadOpened>('thread/resume', resume)
    return await startStep(resuming, session)
  } catch (error: unknown) {
    if (!(error instanceof CodexRpcError)) throw error
    session.log.debug(`Codex no longer has the thread: ${error.message}`)
    return 'forgotten'
  }
}

function threadParams(cwd: string, session: CliSessionOptions) {
  const server = {
    url: session.mcpUrl.href,
    bearer_token_env_var: TOKEN_VARIABLE,
    default_tools_approval_mode: 'approve',
    required: true,
    startup_timeout_sec: STARTUP_TIMEOUT_SEC,
    tool_timeout_sec: TOOL_TIMEOUT_SEC,
    tool_input_schema_max_bytes: SCHEMA_MAX_BYTES,
  }
  return {
    model: session.model ?? null,
    cwd,
    approvalPolicy: 'never',
    sandbox: 'read-only',
    baseInstructions: session.instructions,
    config: {
      ...NO_BUILT_INS,
      tool_output_token_limit: TOOL_RESULT_TOKENS,
      // Codex: keep verbosity low so chat stays concise next to the dashboard UI.
      model_verbosity: 'low',
      [`mcp_servers.${MCP_SERVER_NAME}`]: server,
    },
  }
}

async function runTurn(
  connection: CodexConnection,
  threadId: string,
  prompt: string,
  session: CliSessionOptions,
  reading: CodexTurnReader,
) {
  if (session.signal.aborted) return
  const input = [{ type: 'text', text: prompt, text_elements: [] }]
  const params = {
    threadId,
    input,
    model: session.model ?? null,
    effort: AGENT_EFFORT,
    summary: 'auto',
  }
  const starting = connection.request<{ turn: CodexTurn }>('turn/start', params)
  const started = await startStep(starting, session)
  reading.started(threadId, started.turn.id)
  await Promise.race([reading.completed, connection.closed])
}

function codexStop(connection: CodexConnection, reading: CodexTurnReader) {
  return {
    interrupt: async () => {
      const running = await reading.whenStarted()
      return connection.request('turn/interrupt', running)
    },
    close: () => void connection.close(),
  }
}

interface CodexAccountRead {
  account: { type: 'chatgpt'; email?: string | null; planType?: string } | { type: string } | null
}

const PLANS_WITHOUT_CODEX = new Set(['free', 'go'])

async function readAccount(connection: CodexConnection) {
  await connection.initialize()
  return connection.request<CodexAccountRead>('account/read', { refreshToken: false })
}

function codexSetup({ account }: CodexAccountRead): ReadSetup {
  if (!account) return { state: 'signed_out' }
  if (account.type === 'apiKey') {
    return { state: 'signed_in_without_plan', why: 'Codex is signed in with an API key, not a ChatGPT plan.' }
  }
  if (account.type !== 'chatgpt') {
    return { state: 'signed_in_without_plan', why: `Codex runs on ${account.type}, not a ChatGPT plan.` }
  }
  const plan = 'planType' in account ? account.planType : undefined
  if (plan !== undefined && PLANS_WITHOUT_CODEX.has(plan)) {
    return {
      state: 'signed_in_without_plan',
      why: `Codex is signed in with a ChatGPT plan that doesn't include it (${plan}); ${PLANS} do.`,
    }
  }
  const email = 'email' in account ? (account.email ?? null) : null
  const named = plan === undefined || plan === 'unknown' ? null : plan
  return { state: 'signed_in', email, plan: named }
}

interface CodexModel {
  id: string
  model?: string
  displayName?: string
  hidden?: boolean
}

interface CodexModelPage {
  data: CodexModel[]
  nextCursor: string | null
}

async function listPages(connection: CodexConnection) {
  await connection.initialize()
  const models: CodexModel[] = []
  let cursor: string | null = null
  do {
    const page: CodexModelPage = await connection.request<CodexModelPage>('model/list', { cursor })
    models.push(...page.data)
    cursor = page.nextCursor
  } while (cursor !== null)
  return models
}
