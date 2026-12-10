import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { builtInConnectors } from '@etlo/connectors'
import { claudePlan, claudeSignedOut, fakeClaude, scriptedClaude } from '../src/agent/sign-ins/claude/fake.ts'
import { chatgptPlan, fakeCodex, scriptedCodex } from '../src/agent/sign-ins/codex/fake.ts'
import { pinnedFakes } from '../src/agent/sign-ins/fakes.ts'
import type { CliOptions } from '../src/agent/sign-ins/provider-sign-ins.ts'
import { tokenAuthenticator } from '../src/auth/principal.ts'
import { DEFAULT_COMMUNITY_URL } from '../src/community/community-client.ts'
import { DEFAULT_COMMUNITY_WORKER_URL } from '../src/community/community-publisher.ts'
import { Engine } from '../src/engine.ts'
import { serve } from '../src/http/server.ts'
import { loggerFromEnv } from '../src/shared/log.ts'
import { parseNetworkAccess } from '../src/startup/file-access.ts'
import { DEFAULT_MAX_SYNCS } from '../src/sync/limits.ts'
import { SyncLine } from '../src/sync/sync-line.ts'
import { encryptedFileSecrets, keychainSecrets, readKeyFile } from '../src/workspace/secrets.ts'
import { scriptedAgent } from './scripted-agent.ts'

const { values } = parseArgs({
  options: {
    workspace: { type: 'string', default: '.etlo' },
    port: { type: 'string', default: '0' },
    token: { type: 'string', default: 'dev' },
    'exit-with-parent': { type: 'boolean', default: false },
    'mock-agent': { type: 'boolean', default: false },
    'fake-sign-ins': { type: 'string' },
    'network-access': { type: 'string' },
    'secrets-key-file': { type: 'string' },
  },
})
const servedStart = {
  auth: false,
  secrets: undefined,
  secretsKeyFile: undefined,
  workspace: [values.workspace],
}
const networkAccess = parseNetworkAccess(values['network-access'], servedStart)

const FAKE_MODELS = {
  claude: [{ value: 'default', displayName: 'Default (recommended)', description: 'A stand-in for Opus' }],
  codex: [{ id: 'gpt-codex', model: 'gpt-codex', displayName: 'GPT Codex', hidden: false }],
}

async function seed(path: string, content: object) {
  if (!existsSync(path)) await writeFile(path, JSON.stringify(content))
}

async function fakeSignIns(folder: string, mcpUrl: () => URL): Promise<CliOptions> {
  const stages = { claude: join(folder, 'claude'), chatgpt: join(folder, 'chatgpt') }
  const data = join(folder, 'data')
  for (const stage of Object.values(stages)) await mkdir(stage, { recursive: true })
  await seed(join(stages.claude, 'status.json'), claudeSignedOut)
  await seed(join(stages.claude, 'plan.json'), claudePlan)
  await seed(join(stages.chatgpt, 'plan.json'), chatgptPlan)
  return {
    dir: join(data, 'cli'),
    manifest: pinnedFakes({ claude: fakeClaude(stages.claude), chatgpt: fakeCodex(stages.chatgpt) }),
    codexHome: join(data, 'codex'),
    workingFolders: join(data, 'cli-turns'),
    mcpUrl,
    scripted: {
      claudeQuery: scriptedClaude([], { models: FAKE_MODELS.claude }).query,
      codexSpawn: scriptedCodex([], { models: FAKE_MODELS.codex }).spawn,
    },
  }
}

function sayKeyIsSaved(engine: Engine) {
  const agentSettings = engine.agentSettings.bind(engine)
  engine.agentSettings = async (principal) => {
    const settings = await agentSettings(principal)
    return settings.runsOn === 'apiKey' ? { ...settings, hasApiKey: true, model: 'mock' } : settings
  }
}

const log = loggerFromEnv()
let server: ReturnType<typeof serve> | undefined
function mcpUrl() {
  if (!server) throw new Error('The engine is not listening yet; try again in a moment')
  return new URL('/_mcp/turn', `http://127.0.0.1:${server.port}`)
}

const signInsFolder = values['fake-sign-ins']
const secretsKeyPath = values['secrets-key-file'] ? resolve(values['secrets-key-file']) : undefined
const secrets = secretsKeyPath
  ? encryptedFileSecrets(
      join(dirname(secretsKeyPath), 'secrets.json'),
      (await readKeyFile(secretsKeyPath)).key,
    )
  : keychainSecrets()
const engine = await Engine.open({
  root: resolve(values.workspace),
  syncLineOfTheProcess: new SyncLine(DEFAULT_MAX_SYNCS),
  connectors: builtInConnectors,
  secrets,
  log,
  fileAccess: 'process',
  networkAccess,
  community: {
    baseUrl: process.env.ETLO_COMMUNITY_BUCKET_URL || DEFAULT_COMMUNITY_URL,
    workerUrl: process.env.ETLO_COMMUNITY_URL || DEFAULT_COMMUNITY_WORKER_URL,
  },
  languageModel: values['mock-agent'] ? scriptedAgent() : undefined,
  cli: signInsFolder === undefined ? undefined : await fakeSignIns(resolve(signInsFolder), mcpUrl),
})
if (values['mock-agent']) sayKeyIsSaved(engine)

const launcher = tokenAuthenticator(values.token, { id: 'dev', name: 'Dev' })
server = serve(
  { engines: new Map([['local', engine]]), defaultId: 'local' },
  { port: Number(values.port), authenticator: launcher, launchToken: launcher, dev: true },
)
engine.startCatchUp()

let stopping = false
async function shutdown() {
  if (stopping) return
  stopping = true
  await server?.stop(true)
  await engine.close()
  process.exit(0)
}
const stop = () => void shutdown()
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
if (values['exit-with-parent']) {
  process.stdin.on('end', stop)
  process.stdin.on('close', stop)
  process.stdin.resume()
}

console.log(`ETLO_READY ${JSON.stringify({ url: `http://127.0.0.1:${server.port}`, token: values.token })}`)
const standIns = [
  values['mock-agent'] ? 'a scripted agent' : undefined,
  signInsFolder === undefined ? undefined : `fake sign-ins in ${resolve(signInsFolder)}`,
].filter((standIn) => standIn !== undefined)
log.info(
  `dev engine on http://127.0.0.1:${server.port} (workspace ${engine.root}) with ${standIns.join(' and ')}`,
)
engine.startScheduler()
