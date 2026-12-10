import { existsSync } from 'node:fs'
import { copyFile, cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { errorMessage, redact } from '@etlo/connector-sdk'
import type { SignInStatus } from '../../src/agent/sign-ins/downloads.ts'
import { type CliRelease, currentPlatform, PINNED_CLIS } from '../../src/agent/sign-ins/manifest.ts'
import type { CliOptions } from '../../src/agent/sign-ins/provider-sign-ins.ts'
import type { Engine } from '../../src/engine.ts'
import type { SignInId } from '../../src/shared/types.ts'
import { cleanup, onCleanup, openTestEngine, owner, serveTestEngine } from '../../src/testing/harness.ts'
import type { ScenarioProvider } from './arguments.ts'

export type AgentModel =
  | { kind: 'api-key'; provider: 'anthropic' | 'openai'; apiKey: string }
  | { kind: 'cli-sign-in'; runsOn: 'claude' | 'chatgpt'; cliDir: string }

export type ModelSetup =
  | { kind: 'ready'; model: AgentModel; description: string }
  | { kind: 'refused'; message: string }

export interface ModelEnvironment {
  provider?: ScenarioProvider
  apiKey: string | undefined
  openaiApiKey?: string | undefined
  cliDir: string | undefined
  progress: (line: string) => void
}

interface ProviderConfig {
  apiProvider: 'anthropic' | 'openai'
  apiLabel: string
  envVar: string
  runsOn: SignInId
  cliName: string
  planLabel: string
  downloadSource: string
  loginHint: string
  checkHint: string
  approxMb: number
}

const PROVIDERS: Record<ScenarioProvider, ProviderConfig> = {
  claude: {
    apiProvider: 'anthropic',
    apiLabel: 'Anthropic',
    envVar: 'ANTHROPIC_API_KEY',
    runsOn: 'claude',
    cliName: 'Claude Code',
    planLabel: 'Claude',
    downloadSource: 'downloads.claude.ai',
    loginHint: 'Run `claude` in a terminal and sign in with a Claude plan (/login)',
    checkHint: 'Check that `claude auth status` works in a terminal',
    approxMb: 360,
  },
  codex: {
    apiProvider: 'openai',
    apiLabel: 'OpenAI',
    envVar: 'OPENAI_API_KEY',
    runsOn: 'chatgpt',
    cliName: 'Codex',
    planLabel: 'ChatGPT',
    downloadSource: 'GitHub releases',
    loginHint: 'Sign in with ChatGPT in the Etlo app or run `codex login` in a terminal',
    checkHint: 'Check your ChatGPT sign-in in Etlo or Codex',
    approxMb: 140,
  },
}

const DOWNLOAD_POLL_MS = 2000
const INSTALLED_APP_DATA = join(homedir(), 'Library/Application Support/Etlo')
const INSTALLED_APP_CLI = join(INSTALLED_APP_DATA, 'cli')
const DEFAULT_CLI_DIR = join(homedir(), '.cache/etlo/agent-scenarios/cli')

const orApiKey = (config: ProviderConfig) => `or set ${config.envVar} to run on an API key instead`

interface SignInFolders {
  cli: CliOptions
}

async function isChatGptAuthFile(path: string): Promise<boolean> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as {
      auth_mode?: unknown
      tokens?: Record<string, unknown> | null
    }
    if (parsed.auth_mode === 'api_key') return false
    const tokens = parsed.tokens
    if (typeof tokens !== 'object' || tokens === null || Array.isArray(tokens)) return false
    return ['access_token', 'refresh_token', 'id_token'].some(
      (key) => typeof tokens[key] === 'string' && tokens[key].trim() !== '',
    )
  } catch {
    return false
  }
}

export async function pickCodexAuthFile(candidates: readonly (string | undefined)[]): Promise<string | null> {
  let fallback: string | null = null
  for (const dir of candidates) {
    if (!dir) continue
    const source = join(dir, 'auth.json')
    if (!existsSync(source)) continue
    if (await isChatGptAuthFile(source)) return source
    fallback ??= source
  }
  return fallback
}

async function copyExistingCodexAuth(codexHome: string) {
  const source = await pickCodexAuthFile([
    process.env.CODEX_HOME,
    join(INSTALLED_APP_DATA, 'codex'),
    join(homedir(), '.codex'),
  ])
  if (!source) return
  await mkdir(codexHome, { recursive: true, mode: 0o700 })
  await copyFile(source, join(codexHome, 'auth.json'))
}

export async function signInFolders(cliDir: string, mcpUrl: () => URL): Promise<SignInFolders> {
  const data = await mkdtemp(join(tmpdir(), 'etlo-agent-scenario-'))
  onCleanup(() => rm(data, { recursive: true, force: true }))
  const codexHome = join(data, 'codex')
  await copyExistingCodexAuth(codexHome).catch(() => undefined)
  return {
    cli: { dir: cliDir, codexHome, workingFolders: join(data, 'cli-turns'), mcpUrl },
  }
}

export async function setUpModel(environment: ModelEnvironment): Promise<ModelSetup> {
  const provider: ScenarioProvider = environment.provider ?? 'claude'
  const config = PROVIDERS[provider]
  const apiKey = provider === 'codex' ? environment.openaiApiKey : environment.apiKey
  try {
    if (apiKey) return await withApiKey(config, apiKey)
    return await withCliSignIn(config, environment.cliDir ?? DEFAULT_CLI_DIR, environment.progress)
  } finally {
    await cleanup()
  }
}

async function withApiKey(config: ProviderConfig, apiKey: string): Promise<ModelSetup> {
  const engine = await openTestEngine()
  await engine.updateAgentSettings(owner, { runsOn: 'apiKey', provider: config.apiProvider, apiKey })
  const listed = await engine.agentModels(owner, config.apiProvider)
  if ('error' in listed && listed.error) {
    return {
      kind: 'refused',
      message:
        `${config.apiLabel} refused ${config.envVar} when listing models: ${redact(String(listed.error), { apiKey })}. ` +
        `Set a working key, or unset it to run on your ${config.planLabel} sign-in.`,
    }
  }
  const settings = await engine.agentSettings(owner)
  return {
    kind: 'ready',
    model: { kind: 'api-key', provider: config.apiProvider, apiKey },
    description: `an ${config.apiLabel} API key (${settings.model})`,
  }
}

const pinnedFolder = (cliDir: string, release: CliRelease) => join(cliDir, release.cli, release.version)

const isVerified = (cliDir: string, release: CliRelease) =>
  existsSync(join(pinnedFolder(cliDir, release), '.verified'))

const executableOf = (cliDir: string, release: CliRelease, executable: string) =>
  join(pinnedFolder(cliDir, release), executable)

async function copyFromInstalledApp(
  config: ProviderConfig,
  release: CliRelease,
  cliDir: string,
  progress: (line: string) => void,
) {
  const installed = pinnedFolder(INSTALLED_APP_CLI, release)
  const target = pinnedFolder(cliDir, release)
  if (isVerified(cliDir, release) || !isVerified(INSTALLED_APP_CLI, release)) return
  progress(`Copying ${config.cliName} ${release.version} from the installed Etlo app to ${cliDir}`)
  await mkdir(join(target, '..'), { recursive: true })
  const clone = Bun.spawnSync(['cp', '-c', '-R', installed, target])
  if (clone.exitCode !== 0) await cp(installed, target, { recursive: true })
}

async function signInStatus(engine: Engine, runsOn: SignInId): Promise<SignInStatus | undefined> {
  const { signIns } = await engine.agentSetup(owner)
  return signIns.find((status) => status.id === runsOn)
}

async function downloaded(
  engine: Engine,
  config: ProviderConfig,
  release: CliRelease,
  cliDir: string,
  progress: (line: string) => void,
) {
  if (isVerified(cliDir, release)) return signInStatus(engine, config.runsOn)
  progress(
    `Downloading ${config.cliName} ${release.version} (about ${config.approxMb} MB, once) into ${cliDir} and checking its sha256`,
  )
  await engine.downloadSignIn(owner, config.runsOn)
  let shownMb = -1
  for (;;) {
    const status = await signInStatus(engine, config.runsOn)
    if (status?.state !== 'downloading') return status
    const mb = Math.floor(status.received / 50_000_000) * 50
    if (mb !== shownMb) progress(`  ${mb} of ${Math.round(status.total / 1_000_000)} MB`)
    shownMb = mb
    await Bun.sleep(DOWNLOAD_POLL_MS)
  }
}

async function withCliSignIn(
  config: ProviderConfig,
  cliDir: string,
  progress: (line: string) => void,
): Promise<ModelSetup> {
  const release = PINNED_CLIS[config.runsOn]
  const build = release?.builds[currentPlatform()]
  if (!release || !build) {
    return {
      kind: 'refused',
      message: `${config.cliName} has no pinned build for ${currentPlatform()}; ${orApiKey(config)}.`,
    }
  }
  await copyFromInstalledApp(config, release, cliDir, progress)
  if (isVerified(cliDir, release) && !existsSync(executableOf(cliDir, release, build.executable))) {
    return {
      kind: 'refused',
      message:
        `The cached ${config.cliName} in ${pinnedFolder(cliDir, release)} is marked verified but has no ${build.executable}. ` +
        `Delete ${pinnedFolder(cliDir, release)} and run this again to fetch it once more, ${orApiKey(config)}.`,
    }
  }
  let mcpUrl: URL | undefined
  const folders = await signInFolders(cliDir, () => mcpUrl ?? new URL('http://127.0.0.1:0'))
  try {
    const engine = await openTestEngine({ cli: folders.cli })
    mcpUrl = new URL('/_mcp/turn', serveTestEngine(engine).url)
    await engine.updateAgentSettings(owner, { runsOn: config.runsOn })
    const status = await downloaded(engine, config, release, cliDir, progress)
    return signInReadiness(config, release, status, cliDir)
  } catch (error) {
    return {
      kind: 'refused',
      message: `Couldn't set up the ${config.planLabel} sign-in: ${errorMessage(error)}; ${orApiKey(config)}.`,
    }
  }
}

function signInReadiness(
  config: ProviderConfig,
  release: CliRelease,
  status: SignInStatus | undefined,
  cliDir: string,
): ModelSetup {
  const model: AgentModel = { kind: 'cli-sign-in', runsOn: config.runsOn, cliDir }
  const fallback = orApiKey(config)
  switch (status?.state) {
    case 'signed_in':
      return {
        kind: 'ready',
        model,
        description: `the ${config.planLabel} sign-in (${config.cliName} ${release.version}, ${status.plan ?? 'plan'})`,
      }
    case 'signed_out':
    case 'downloaded':
      return {
        kind: 'refused',
        message: `${config.cliName} on this machine isn't signed in. ${config.loginHint}, ${fallback}; then run this again.`,
      }
    case 'signed_in_without_plan':
      return {
        kind: 'refused',
        message: `${config.cliName} is signed in without a plan: ${status.why}. Sign in with a ${config.planLabel} plan, ${fallback}.`,
      }
    case 'failed':
      if (isVerified(cliDir, release)) {
        return {
          kind: 'refused',
          message: `Reading ${config.cliName}'s sign-in failed: ${status.message}. ${config.checkHint}, ${fallback}.`,
        }
      }
      return {
        kind: 'refused',
        message: `Couldn't get ${config.cliName} ${release.version} into ${cliDir}: ${status.message}. It downloads from ${config.downloadSource} once; ${fallback}.`,
      }
    case undefined:
    case 'checking':
    case 'downloading':
    case 'not_downloaded':
    case 'signing_in':
      return {
        kind: 'refused',
        message: `The ${config.planLabel} sign-in isn't usable here (${status?.state ?? 'not offered'}); ${fallback}.`,
      }
  }
}
