import { UTC } from '@etlo/calendar'
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { UIMessageChunk } from 'ai'
import type { CliSession } from '../../db/meta/index.ts'
import type { Engine, EngineOptions } from '../../engine.ts'
import type { Logger } from '../../shared/log.ts'
import {
  onCleanup,
  openTestEngine,
  owner,
  serveTestEngine,
  silentLogger,
  temporaryFolder,
  until,
} from '../../testing/harness.ts'
import type { SignInId } from '../../shared/types.ts'
import { type AgentUIMessage, agentInstructions, toolsFor } from '../agent.ts'
import type { RuntimeTurn } from '../agent-turn.ts'
import { CliDownloads, type HeldCli, type SignInStatus } from './downloads.ts'
import { type CliManifest, currentPlatform } from './manifest.ts'
import { CliProcesses } from './processes.ts'
import { type CliOptions, ProviderSignIns, START_TIMEOUT_MS } from './provider-sign-ins.ts'
import type { HeldRun, ProviderCli, ScriptedClis } from './sign-ins.ts'
import { CliTurn } from './turn.ts'

export async function testProcesses() {
  const processes = new CliProcesses({ dir: await tempFolder('etlo-cli-') })
  onCleanup(() => processes.close())
  return processes
}

export function tempFolder(prefix: string) {
  return temporaryFolder(prefix)
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

export const fakeBinary = (name: string, version = '1.0.0') => `#!/bin/sh\necho "${name} ${version}"\n`

export const CLI_NAMES = {
  claude: { name: 'Claude', cli: 'Claude Code' },
  chatgpt: { name: 'ChatGPT', cli: 'Codex' },
}

export interface Pins {
  version: string
  oldestUsable?: string
  served?: Promise<void>
}

export function pinnedFakes(
  builds: Partial<Record<SignInId, string>>,
  pins: Pins = { version: '1.0.0' },
): CliManifest {
  const files = new Map<string, Uint8Array>()
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const file = files.get(new URL(request.url).pathname)
      if (!file) return new Response('missing', { status: 404 })
      await pins.served
      return new Response(file)
    },
  })
  onCleanup(() => server.stop(true))
  const manifest: CliManifest = {}
  for (const [id, script] of Object.entries(builds) as [SignInId, string][]) {
    const bytes = new TextEncoder().encode(script)
    const executable = id === 'claude' ? 'claude' : 'codex'
    files.set(`/${executable}`, bytes)
    const build = {
      url: `http://127.0.0.1:${server.port}/${executable}`,
      sha256: sha256(bytes),
      size: bytes.length,
      executable,
    }
    manifest[id] = {
      cli: id === 'claude' ? 'claude-code' : 'codex',
      version: pins.version,
      oldestUsable: pins.oldestUsable ?? pins.version,
      builds: { [currentPlatform()]: build },
    }
  }
  return manifest
}

async function preinstallFakes(dir: string, builds: Partial<Record<SignInId, string>>, version = '1.0.0') {
  await Promise.all(
    (Object.entries(builds) as [SignInId, string][]).map(async ([id, script]) => {
      const cli = id === 'claude' ? 'claude-code' : 'codex'
      const executable = id === 'claude' ? 'claude' : 'codex'
      const folder = join(dir, cli, version)
      const bytes = new TextEncoder().encode(script)
      await mkdir(folder, { recursive: true })
      await Promise.all([
        writeFile(join(folder, executable), bytes, { mode: 0o755 }),
        writeFile(
          join(folder, '.verified'),
          JSON.stringify({ version, sha256: sha256(bytes), companions: [] }),
        ),
      ])
    }),
  )
}

export async function downloadedClis(builds: Partial<Record<SignInId, string>>) {
  const dir = await tempFolder('etlo-cli-')
  const manifest = pinnedFakes(builds)
  await preinstallFakes(dir, builds)
  const downloads = new CliDownloads({ dir, manifest, clis: CLI_NAMES })
  onCleanup(() => downloads.close())
  return { dir, downloads }
}

export interface TestTurnOptions {
  id: SignInId
  cli: ProviderCli
  hold: () => Promise<HeldCli | null>
  processes: CliProcesses
  mcpUrl: URL
  workingFolder: string
  environment: Record<string, string>
  log: Logger
  model?: string
  startTimeoutMs?: number
  secrets?: Record<string, string>
  signedOut?: () => void
}

export function cliTurnFor(engine: Engine, options: TestTurnOptions) {
  const { id, cli, processes, mcpUrl, model, secrets, signedOut } = options
  const hold = async (): Promise<HeldRun> => {
    const held = await options.hold()
    if (!held) throw new Error(`Pick Use ${cli.name} in the chat to set up the agent on your plan`)
    const run = {
      executable: held.executable,
      env: options.environment,
      cwd: options.workingFolder,
      timeoutMs: options.startTimeoutMs ?? START_TIMEOUT_MS,
      log: options.log,
    }
    return { run, version: held.version, release: () => held.release() }
  }
  return new CliTurn({
    id,
    cli,
    hold,
    stopping: processes.stopping,
    mcpUrl,
    workspaceRoot: engine.root,
    model,
    tools: (principal, scope) => Object.keys(toolsFor(engine, principal, scope)),
    instructions: agentInstructions,
    secrets: async () => secrets ?? {},
    signedOut,
  })
}

export function noSignInTurns(dir: string) {
  return { workingFolders: join(dir, 'cli-turns'), mcpUrl: () => new URL('http://127.0.0.1:9/mcp') }
}

export async function olderClaude(dir: string, version: string, build = fakeBinary('claude', version)) {
  const folder = join(dir, 'claude-code', version)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'claude'), build, { mode: 0o755 })
  await writeFile(join(folder, '.verified'), JSON.stringify({ version, sha256: 'older', companions: [] }))
  return folder
}

interface FakeCliOptions {
  loginTimeoutMs?: number
  grace?: Pick<CliOptions, 'killGraceMs' | 'closeGraceMs'>
  scripted?: ScriptedClis
  pins?: Pins
  preinstalled?: boolean
}

interface CliEngineOptions extends FakeCliOptions, Pick<EngineOptions, 'languageModel' | 'log'> {}

interface SignInsOnOptions extends FakeCliOptions {
  secrets?: Record<string, string>
  mcpUrl?: URL
  log?: Logger
}

const TEST_TOOLS = ['get_project', 'list_tables']

export async function signInsOn(builds: Partial<Record<SignInId, string>>, options: SignInsOnOptions = {}) {
  const data = await tempFolder('etlo-data-')
  const workspaceRoot = await tempFolder('etlo-workspace-')
  const codexHome = join(data, 'codex')
  const cliDir = join(data, 'cli')
  if (options.preinstalled ?? !options.pins) await preinstallFakes(cliDir, builds)
  const used: SignInId[] = []
  const signIns = new ProviderSignIns({
    dir: cliDir,
    manifest: pinnedFakes(builds, options.pins),
    codexHome,
    workingFolders: join(data, 'cli-turns'),
    mcpUrl: () => options.mcpUrl ?? new URL('http://127.0.0.1:9/mcp'),
    loginTimeoutMs: options.loginTimeoutMs,
    scripted: options.scripted,
    ...options.grace,
    secrets: async () => options.secrets ?? {},
    use: async (id) => {
      used.push(id)
    },
    log: options.log ?? silentLogger,
    tools: () => TEST_TOOLS,
    instructions: () => 'Etlo test instructions',
    workspaceRoot,
  })
  onCleanup(() => signIns.close())
  return { signIns, data, codexHome, used }
}

export async function statusOf(signIns: ProviderSignIns, id: SignInId) {
  const statuses = await signIns.statuses(null)
  return statuses.find((status) => status.id === id)
}

export const untilStatus = (signIns: ProviderSignIns, id: SignInId, state: SignInStatus['state']) =>
  until(
    () => statusOf(signIns, id),
    (status) => status?.state === state,
  )

export function userMessage(text: string): AgentUIMessage {
  return { id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text }] }
}

export function runtimeTurn(messages: AgentUIMessage[], signal?: AbortSignal) {
  const ended = Promise.withResolvers<AgentUIMessage[]>()
  const recorded: (CliSession | null)[] = []
  const now = new Date().toISOString()
  const turn: RuntimeTurn = {
    principal: owner,
    timezone: UTC,
    thread: {
      id: 'thread-1',
      userId: owner.subject.id,
      title: null,
      createdAt: now,
      updatedAt: now,
      cliSession: null,
    },
    messages,
    signal,
    metadata: { turnId: 'turn-1', threadId: 'thread-1' },
    countUsage: () => {},
    grantTools: () => ({ token: crypto.randomUUID(), settled: async () => {}, revoke: () => {} }),
    recordSession: (session) => {
      recorded.push(session)
    },
    end: async (messages) => {
      ended.resolve(messages)
    },
  }
  return { turn, ended: ended.promise, recorded }
}

export async function runTurnOn(signIns: ProviderSignIns, id: SignInId, messages: AgentUIMessage[]) {
  const runtime = await signIns.runtimeFor(id)
  const { turn, ended } = runtimeTurn(messages)
  const stream = await runtime.answer(turn)
  const chunks: UIMessageChunk[] = await Array.fromAsync(stream)
  return { chunks, messages: await ended }
}

export async function engineWithClis(
  builds: Partial<Record<SignInId, string>>,
  options: CliEngineOptions = {},
) {
  const data = await tempFolder('etlo-data-')
  const codexHome = join(data, 'codex')
  const cliDir = join(data, 'cli')
  if (options.preinstalled ?? !options.pins) await preinstallFakes(cliDir, builds)
  let mcpUrl: URL | undefined
  const engine = await openTestEngine({
    languageModel: options.languageModel,
    ...(options.log ? { log: options.log } : {}),
    cli: {
      dir: cliDir,
      manifest: pinnedFakes(builds, options.pins),
      codexHome,
      workingFolders: join(data, 'cli-turns'),
      mcpUrl: () => mcpUrl!,
      loginTimeoutMs: options.loginTimeoutMs,
      scripted: options.scripted,
      ...options.grace,
    },
  })
  const server = serveTestEngine(engine)
  mcpUrl = new URL('/_mcp/turn', server.url)
  return { engine, data, codexHome, mcpUrl }
}

export async function setupOf(engine: Engine, id: SignInId) {
  const { signIns } = await engine.agentSetup(owner)
  return signIns.find((signIn) => signIn.id === id)
}

export const untilSetup = (engine: Engine, id: SignInId, state: string) =>
  until(
    () => setupOf(engine, id),
    (status) => status?.state === state,
  )

export async function usersOwnHome() {
  const home = await tempFolder('etlo-home-')
  const codexHome = join(home, 'own-codex')
  await mkdir(codexHome)
  for (const [name, value] of [
    ['HOME', home],
    ['CODEX_HOME', codexHome],
    ['OPENAI_API_KEY', 'sk-users-own-key'],
  ] as const) {
    const saved = process.env[name]
    process.env[name] = value
    onCleanup(() => {
      if (saved === undefined) delete process.env[name]
      else process.env[name] = saved
    })
  }
  return home
}

export async function callTool(
  url: string,
  headers: Record<string, string>,
  name: string,
  input: Record<string, unknown>,
) {
  const client = new Client({ name: 'scripted-cli', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } })
  await client.connect(transport)
  onCleanup(() => client.close())
  return client.callTool({ name, arguments: input })
}

export function resultText(result: unknown) {
  const { content } = result as { content: { type: string; text: string }[] }
  return content[0]!.text
}
