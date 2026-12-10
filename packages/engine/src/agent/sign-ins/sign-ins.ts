import type { Logger } from '../../shared/log.ts'
import type { SignInId } from '../../shared/types.ts'
import type { AgentModelOption, AgentProvider } from '../providers.ts'
import type { CliAnswer, CliTurnOutcome } from './answer.ts'
import { ClaudeCli, type ClaudeQuery } from './claude/cli.ts'
import { CodexCli } from './codex/cli.ts'
import type { CodexSpawn } from './codex/rpc.ts'
import type { ReadSetup } from './logins.ts'
import type { CliProcesses } from './processes.ts'
import type { SessionOpening } from './session.ts'

export interface SignInNames {
  name: string
  cli: string
}

export type RunPurpose = 'sign-in read' | 'model listing' | 'login' | 'turn'

export interface CliRun {
  executable: string
  env: Record<string, string>
  cwd: string
  timeoutMs: number
  log: Logger
}

export interface HeldRun {
  run: CliRun
  version: string
  release(): Promise<void>
}

export interface CliSessionOptions {
  mcpUrl: URL
  model?: string
  names: SignInNames
  tools: string[]
  instructions: string
  startTimeoutMs: number
  log: Logger
  signal: AbortSignal
  opened(sessionId: string): void
}

export interface SignInFolders {
  codexHome: string
}

export interface ScriptedClis {
  claudeQuery?: ClaudeQuery
  codexSpawn?: CodexSpawn
}

export interface ProviderCliOptions {
  processes: CliProcesses
  log: Logger
  scripted?: ScriptedClis
}

export interface ProviderCli extends SignInNames {
  plans: string
  provider: AgentProvider
  loginArgs: readonly string[]
  signInPage(url: URL): boolean
  environment(folders: SignInFolders): Record<string, string>
  prepare?(folders: SignInFolders): Promise<void>
  readSignIn(run: CliRun): Promise<ReadSetup>
  listModels(run: CliRun): Promise<AgentModelOption[]>
  runSession(
    run: CliRun,
    opening: SessionOpening,
    answer: CliAnswer,
    session: CliSessionOptions,
  ): Promise<CliTurnOutcome | 'forgotten'>
}

const PROVIDER_CLIS: Record<SignInId, new (options: ProviderCliOptions) => ProviderCli> = {
  claude: ClaudeCli,
  chatgpt: CodexCli,
}

export function providerClis(options: ProviderCliOptions): Record<SignInId, ProviderCli> {
  const entries = Object.entries(PROVIDER_CLIS) as [SignInId, (typeof PROVIDER_CLIS)[SignInId]][]
  const built = entries.map(([id, Cli]) => [id, new Cli(options)] as const)
  return Object.fromEntries(built) as Record<SignInId, ProviderCli>
}
