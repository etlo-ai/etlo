import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { errorMessage, redact } from '@etlo/connector-sdk'
import type { Principal } from '../../auth/principal.ts'
import { type Logger, loggerFor } from '../../shared/log.ts'
import type { SignInId } from '../../shared/types.ts'
import type { AgentContext, ToolScope } from '../agent.ts'
import type { AgentRuntime } from '../agent-turn.ts'
import { type AgentModelList, builtInModels, type SignInsOffered } from '../providers.ts'
import {
  CliDownloads,
  type CliDownloadsOptions,
  type DownloadStatus,
  type SignInStatus,
} from './downloads.ts'
import { cliEnvironment } from './environment.ts'
import { CliLogins } from './logins.ts'
import { CliModelCatalog } from './models.ts'
import { CliProcesses, type CliProcessesOptions } from './processes.ts'
import {
  type CliRun,
  type HeldRun,
  type ProviderCli,
  providerClis,
  type RunPurpose,
  type ScriptedClis,
  type SignInFolders,
} from './sign-ins.ts'

export interface CliOptions extends Omit<CliDownloadsOptions, 'clis'>, CliProcessesOptions, SignInFolders {
  // Claude Code: it keeps sessions by project folder (~/.claude/projects/<dir>/), so a sign-in's runs share a cwd.
  workingFolders: string
  mcpUrl: () => URL
  loginTimeoutMs?: number
  scripted?: ScriptedClis
}

export interface ProviderSignInsOptions extends CliOptions {
  secrets: () => Promise<Record<string, string>>
  use: (id: SignInId) => Promise<void>
  log: Logger
  tools: (principal: Principal, scope: ToolScope) => string[] | Promise<string[]>
  instructions: (context: AgentContext) => string | Promise<string>
  workspaceRoot: string
}

const TIMEOUTS_MS: Record<Exclude<RunPurpose, 'login'>, number> = {
  'sign-in read': 10_000,
  'model listing': 15_000,
  turn: 30_000,
}

export const START_TIMEOUT_MS = TIMEOUTS_MS.turn

const LOGIN_TIMEOUT_MS = 5 * 60_000

export class ProviderSignIns implements SignInsOffered {
  private readonly downloads: CliDownloads
  private readonly processes: CliProcesses
  private readonly clis: Record<SignInId, ProviderCli>
  private readonly logins: CliLogins
  private readonly catalog: CliModelCatalog
  private keys: Record<string, string> = {}
  private readonly log: Logger

  constructor(private readonly options: ProviderSignInsOptions) {
    this.log = loggerFor((level, message) => options.log[level](redact(message, this.keys)))
    this.processes = new CliProcesses(options)
    this.clis = providerClis({ processes: this.processes, log: this.log, scripted: options.scripted })
    this.downloads = new CliDownloads({ ...options, clis: this.clis })
    this.logins = new CliLogins({
      downloads: this.downloads,
      clis: this.clis,
      processes: this.processes,
      run: (id, purpose) => this.cliRun(id, purpose),
      use: options.use,
      log: this.log,
    })
    this.catalog = new CliModelCatalog({
      clis: this.clis,
      ...(options.scripted ? {} : { cachePath: join(options.dir, 'models-cache.json') }),
    })
  }

  statuses(inUse: SignInId | null) {
    return this.operation(async (keys) => {
      const statuses = await this.logins.statuses(inUse)
      return statuses.map((status) => masked(status, keys))
    })
  }

  start(id: SignInId) {
    return this.operation(async (keys) => {
      const status = await this.logins.start(id)
      return masked(status, keys)
    })
  }

  logIn(id: SignInId) {
    return this.operation(async (keys) => {
      const status = await this.logins.logIn(id)
      return masked(status, keys)
    })
  }

  cancel(id: SignInId) {
    return this.operation(async (keys) => {
      const status = await this.logins.cancel(id)
      return masked(status, keys)
    })
  }

  downloadStart(id: SignInId): Promise<DownloadStatus> {
    return this.operation(async (keys) => {
      const setup = await this.downloads.start(id)
      return masked({ id, ...setup }, keys)
    })
  }

  models(id: SignInId): Promise<AgentModelList> {
    return this.operation(async (keys) => {
      try {
        return await this.listModels(id)
      } catch (error: unknown) {
        const fallback = builtInModels(this.provider(id))
        return { ...fallback, error: redact(errorMessage(error), keys) }
      }
    })
  }

  provider(id: SignInId) {
    return this.clis[id].provider
  }

  runtimeFor(id: SignInId, model?: string): Promise<AgentRuntime> {
    return this.masking(async () => {
      await this.refuseUnusable(id)
      const { CliTurn } = await import('./turn.ts')
      const { tools, instructions, workspaceRoot, secrets } = this.options
      return new CliTurn({
        id,
        cli: this.clis[id],
        hold: () => this.cliRun(id, 'turn'),
        stopping: this.processes.stopping,
        mcpUrl: this.options.mcpUrl(),
        workspaceRoot,
        model,
        tools,
        instructions,
        secrets,
        signedOut: () => this.logins.signedOut(id),
      })
    })
  }

  async close() {
    await this.logins.close()
    await this.processes.close()
    await this.downloads.close()
  }

  private async operation<T>(work: (keys: Record<string, string>) => Promise<T>) {
    this.keys = await this.options.secrets()
    return this.masking(() => work(this.keys))
  }

  private async masking<T>(work: () => Promise<T>) {
    try {
      return await work()
    } catch (error: unknown) {
      const said = errorMessage(error)
      const safe = redact(said, this.keys)
      if (safe === said) throw error
      // oxlint-disable-next-line eslint/preserve-caught-error -- the cause would carry the key the message was masked of
      throw new Error(safe)
    }
  }

  private async listModels(id: SignInId) {
    await this.refuseUnusable(id)
    const held = await this.cliRun(id, 'model listing')
    try {
      return await this.catalog.list(id, held.run)
    } finally {
      await held.release()
    }
  }

  private async refuseUnusable(id: SignInId) {
    const executable = await this.downloads.executable(id)
    if (!executable) await this.refuseWithoutCli(id)
    await this.logins.requirePlan(id)
  }

  private async refuseWithoutCli(id: SignInId): Promise<never> {
    const { name, cli } = this.clis[id]
    const outdated = await this.downloads.outdated(id)
    if (!outdated) throw new Error(`Pick Use ${name} in the chat to set up the agent on your ${name} plan`)
    await this.downloads.start(id)
    throw new Error(`Updating ${cli}… The agent runs on your ${name} plan again once the download is done.`)
  }

  private async cliRun(id: SignInId, purpose: RunPurpose): Promise<HeldRun> {
    const cli = this.clis[id]
    const held = await this.downloads.hold(id)
    if (!held) return this.refuseWithoutCli(id)
    try {
      await cli.prepare?.(this.options)
      const cwd = join(this.options.workingFolders, id)
      await mkdir(cwd, { recursive: true })
      const run: CliRun = {
        executable: held.executable,
        env: { ...cliEnvironment(process.env), ...cli.environment(this.options) },
        cwd,
        timeoutMs: this.timeoutFor(purpose),
        log: this.log.scoped(`${id} ${purpose}`),
      }
      return { run, version: held.version, release: () => held.release() }
    } catch (error: unknown) {
      await held.release()
      throw error
    }
  }

  private timeoutFor(purpose: RunPurpose) {
    if (purpose === 'login') return this.options.loginTimeoutMs ?? LOGIN_TIMEOUT_MS
    return TIMEOUTS_MS[purpose]
  }
}

function masked<S extends SignInStatus>(status: S, keys: Record<string, string>): S {
  if (status.state === 'failed') return { ...status, message: redact(status.message, keys) }
  if (status.state === 'signed_in_without_plan') return { ...status, why: redact(status.why, keys) }
  return status
}
