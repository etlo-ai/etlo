import { readFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { parseArgs } from 'node:util'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { builtInConnectors } from '@etlo/connectors'
import { chain, tokenAuthenticator } from '../auth/principal.ts'
import { Accounts } from '../auth/accounts.ts'
import { parseTrustedProxy } from '../auth/proxy.ts'
import { DEFAULT_COMMUNITY_URL } from '../community/community-client.ts'
import { DEFAULT_COMMUNITY_WORKER_URL } from '../community/community-publisher.ts'
import { Engine } from '../engine.ts'
import { offersSignIns, parseFileAccess, parseNetworkAccess } from './file-access.ts'
import { loggerFromEnv } from '../shared/log.ts'
import { DEFAULT_MAX_SYNCS, maxSyncsFromEnv } from '../sync/limits.ts'
import { SyncLine } from '../sync/sync-line.ts'
import {
  deriveAuthSecret,
  deriveWarehouseKey,
  encryptedFileSecrets,
  keychainSecrets,
  parseSecretsKey,
  readFirstLine,
  readKeyFile,
  scopedSecrets,
  type SecretStore,
} from '../workspace/secrets.ts'
import { serve, serveMcpServer } from '../http/server.ts'
import { openStaticSite } from '../http/static.ts'
import { validateId } from '../workspace/workspace.ts'

const { values } = parseArgs({
  options: {
    workspace: { type: 'string', multiple: true, default: ['.etlo'] },
    host: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '0' },
    token: { type: 'string' },
    'exit-with-parent': { type: 'boolean', default: false },
    secrets: { type: 'string' },
    'secrets-key-file': { type: 'string' },
    ui: { type: 'string' },
    dev: { type: 'boolean', default: false },
    'file-access': { type: 'string' },
    'network-access': { type: 'string' },
    auth: { type: 'boolean', default: false },
    origin: { type: 'string', multiple: true, default: [] },
    'auth-insecure-cookies': { type: 'boolean', default: false },
    'trusted-proxy': { type: 'string', multiple: true, default: [] },
    'mcp-port': { type: 'string' },
    'mcp-only-on-mcp-port': { type: 'boolean', default: false },
  },
})

const log = loggerFromEnv()
const syncLineOfTheProcess = new SyncLine(maxSyncsFromEnv(process.env.ETLO_MAX_SYNCS) ?? DEFAULT_MAX_SYNCS)

function parseWorkspaceArg(arg: string) {
  const separator = arg.indexOf('=')
  if (separator < 0) return { id: 'local', root: resolve(arg) }
  const id = arg.slice(0, separator)
  const path = arg.slice(separator + 1)
  validateId(id)
  if (!path) throw new Error(`--workspace ${arg}: give the workspace's folder after the "="`)
  return { id, root: resolve(path) }
}

function parseWorkspaces(args: string[]) {
  const workspaces = args.map(parseWorkspaceArg)
  const seen = new Set<string>()
  for (const { id } of workspaces) {
    if (seen.has(id)) {
      throw new Error(`Two workspaces have the id "${id}"; give each its own with --workspace <id>=<path>`)
    }
    seen.add(id)
  }
  return workspaces
}

const workspaces = parseWorkspaces(values.workspace)
const host = values.host

const startArgs = {
  auth: values.auth,
  secrets: values.secrets,
  secretsKeyFile: values['secrets-key-file'],
  workspace: values.workspace,
}
const fileAccess = parseFileAccess(values['file-access'], startArgs)
const networkAccess = parseNetworkAccess(values['network-access'], startArgs)
const signIns = offersSignIns(startArgs)
const trustedProxies = values['trusted-proxy'].map((value) => parseTrustedProxy(value))
const mcpPort = values['mcp-port'] === undefined ? undefined : parsePort(values['mcp-port'], '--mcp-port')

function parsePort(value: string, flag: string) {
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${flag} is "${value}": give a port from 1 to 65535`)
  }
  return port
}

function warnIfSyncedFolder(path: string) {
  const services = {
    'Mobile Documents': 'iCloud Drive',
    Dropbox: 'Dropbox',
    'Google Drive': 'Google Drive',
    OneDrive: 'OneDrive',
  }
  const found = Object.entries(services).find(([marker]) => path.includes(marker))
  if (!found) return
  log.warn(
    `the workspace ${path} is inside a ${found[1]} folder: the warehouse and the data in it will be uploaded there`,
  )
}

function assertOutsideWorkspaces(path: string, what: string) {
  for (const { root } of workspaces) {
    const inside = relative(root, path)
    if (!inside || (inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside))) {
      throw new Error(`The ${what} can't be inside the workspace (${path})`)
    }
  }
}

type SecretsSettings =
  | { kind: 'keychain'; store: SecretStore }
  | { kind: 'encrypted-file'; store: SecretStore; key: Buffer; dataDir: string }

async function stdinSecrets(secretsPath: string): Promise<SecretsSettings> {
  assertOutsideWorkspaces(secretsPath, 'secrets file')
  const key = parseSecretsKey(await readFirstLine(process.stdin))
  return {
    kind: 'encrypted-file',
    store: encryptedFileSecrets(secretsPath, key),
    key,
    dataDir: dirname(secretsPath),
  }
}

async function keyFileSecrets(keyPath: string): Promise<SecretsSettings> {
  const secretsPath = values.secrets ? resolve(values.secrets) : join(dirname(keyPath), 'secrets.json')
  assertOutsideWorkspaces(keyPath, 'secrets key file')
  assertOutsideWorkspaces(secretsPath, 'secrets file')
  const { key, created } = await readKeyFile(keyPath)
  if (created) {
    log.warn(
      `created a new secrets key in ${keyPath}; back it up, the secrets file and the warehouse can't be read without it`,
    )
  }
  log.info(`secrets are kept in ${secretsPath}, encrypted with the key in ${keyPath}`)
  return {
    kind: 'encrypted-file',
    store: encryptedFileSecrets(secretsPath, key),
    key,
    dataDir: dirname(secretsPath),
  }
}

async function secretsSettings(): Promise<SecretsSettings> {
  const keyPath = values['secrets-key-file']
  if (keyPath) return keyFileSecrets(resolve(keyPath))
  if (values.secrets) return stdinSecrets(resolve(values.secrets))
  return { kind: 'keychain', store: keychainSecrets() }
}

function warehouseSettings(secrets: SecretsSettings) {
  if (process.env.ETLO_PLAIN_WAREHOUSE === '1') {
    log.info('warehouse is not encrypted: ETLO_PLAIN_WAREHOUSE is set')
    return undefined
  }
  if (secrets.kind === 'keychain') {
    log.info(
      'warehouse is not encrypted: no secrets key on stdin or in a key file; the desktop app provides one',
    )
    return undefined
  }
  return { encryptionKey: deriveWarehouseKey(secrets.key) }
}

async function accountsSettings(secrets: SecretsSettings) {
  if (!values.auth) return undefined
  if (secrets.kind === 'keychain') {
    throw new Error(
      '--auth needs a secrets key on disk: pass --secrets-key-file <path> (or --secrets with the key on stdin); auth.sqlite is created next to it',
    )
  }
  const path = join(secrets.dataDir, 'auth.sqlite')
  assertOutsideWorkspaces(path, 'auth database')
  const accounts = await Accounts.open({
    path,
    secret: deriveAuthSecret(secrets.key),
    secureCookies: !values['auth-insecure-cookies'],
    origins: values.origin,
    log: log.scoped('auth'),
  })
  log.info(`accounts are kept in ${path}; Better Auth answers on /auth/*`)
  if (values['auth-insecure-cookies']) {
    log.warn(
      'session cookies are sent without the Secure flag (--auth-insecure-cookies): fine on a tailnet or a trusted LAN over plain HTTP, not on the internet',
    )
  }
  if (accounts.setupToken) {
    // ADR 0017
    log.info(
      `Setup token: ${accounts.setupToken} (one-time; create the owner account in the UI or with POST /api/setup, bearer this token)`,
    )
  }
  return accounts
}

const token = values.token ?? crypto.randomUUID()
let stopping = false
let opening: Promise<Engine> | undefined
const engines = new Map<string, Engine>()
let server: ReturnType<typeof serve> | undefined
let loopbackServer: ReturnType<typeof serve> | undefined
let mcpListener: ReturnType<typeof serveMcpServer> | undefined
let accounts: Accounts | undefined

async function shutdown() {
  if (stopping) return
  stopping = true
  await Promise.all([server?.stop(true), loopbackServer?.stop(true), mcpListener?.stop(true)])
  await accounts?.close()
  const inFlight = await opening?.catch(() => undefined)
  const open = [...engines.values()]
  if (inFlight && !open.includes(inFlight)) open.push(inFlight)
  await Promise.allSettled(open.map((engine) => engine.close()))
  process.exit(0)
}

const urlHost = host.includes(':') ? `[${host}]` : host

const bindsLoopback =
  host === '0.0.0.0' || host === 'localhost' || host.startsWith('127.') || host === '::' || host === '::1'

function loopbackHost() {
  if (host === '::' || host === '::1') return '[::1]'
  if (bindsLoopback || loopbackServer) return '127.0.0.1'
  return urlHost
}

function listenOnLoopback(...[served, options]: Parameters<typeof serve>) {
  try {
    return serve(served, { ...options, host: '127.0.0.1' })
  } catch (error) {
    log.warn(`could not also listen on 127.0.0.1:${options.port}: ${(error as Error).message}`)
    return undefined
  }
}

interface McpServerListener {
  listener: ReturnType<typeof serveMcpServer> | undefined
  listening: { url: string } | { error: string }
}

function listenForMcpServer(served: Parameters<typeof serveMcpServer>[0], port: number): McpServerListener {
  try {
    const listener = serveMcpServer(served, { port, accounts })
    return { listener, listening: { url: `http://127.0.0.1:${port}/mcp` } }
  } catch (error) {
    const taken = (error as { code?: unknown }).code === 'EADDRINUSE'
    const message = taken
      ? `Port ${port} on 127.0.0.1 is already in use, so the MCP server is not listening there. Quit the program holding it (lsof -nP -iTCP:${port} -sTCP:LISTEN names it), or set ETLO_MCP_PORT to a free port and restart Etlo.`
      : `The MCP server could not listen on 127.0.0.1:${port}: ${(error as Error).message}`
    log.warn(message)
    return { listener: undefined, listening: { error: message } }
  }
}

function mcpUrl(workspaceId: string) {
  if (!server) throw new Error('The engine is not listening yet; try again in a moment')
  return new URL(`/w/${workspaceId}/_mcp/turn`, `http://${loopbackHost()}:${server.port}`)
}

function localOwner() {
  try {
    const { username } = userInfo()
    return { id: username, name: username }
  } catch {
    const uid = process.getuid?.()
    return { id: uid === undefined ? 'owner' : String(uid), name: 'Owner' }
  }
}

async function readMaintainerToken(dataDir: string | undefined): Promise<string | null> {
  const fromEnv = process.env.ETLO_COMMUNITY_TOKEN?.trim()
  if (fromEnv) return fromEnv
  if (!dataDir) return null
  try {
    const fromFile = (await readFile(join(dataDir, 'community-maintainer-token'), 'utf8')).trim()
    return fromFile || null
  } catch {
    return null
  }
}

async function start() {
  for (const { root } of workspaces) warnIfSyncedFolder(root)
  const secrets = await secretsSettings()
  if (stopping) return
  const encryption = warehouseSettings(secrets)
  const duckdb = { ...encryption, warehouses: workspaces.length }
  const ui = values.ui ? await openStaticSite(values.ui) : undefined
  const dataDir = secrets.kind === 'encrypted-file' ? secrets.dataDir : undefined
  const cli =
    signIns && dataDir
      ? {
          dir: join(dataDir, 'cli'),
          codexHome: join(dataDir, 'codex'),
          workingFolders: join(dataDir, 'cli-turns'),
        }
      : undefined
  const community = {
    baseUrl: process.env.ETLO_COMMUNITY_BUCKET_URL || DEFAULT_COMMUNITY_URL,
    dir: dataDir ? join(dataDir, 'community') : undefined,
    workerUrl: process.env.ETLO_COMMUNITY_URL || DEFAULT_COMMUNITY_WORKER_URL,
    maintainerToken: () => readMaintainerToken(dataDir),
  }

  for (const [index, { id, root }] of workspaces.entries()) {
    // ADR 0018
    const scoped = index === 0 ? secrets.store : scopedSecrets(secrets.store, id)
    opening = Engine.open({
      root,
      connectors: builtInConnectors,
      secrets: scoped,
      log,
      duckdb,
      statCoalesceMs: 250,
      fileAccess,
      networkAccess,
      cli: cli && { ...cli, mcpUrl: () => mcpUrl(id) },
      community,
      syncLineOfTheProcess,
    })
    const engine = await opening
    opening = undefined
    engines.set(id, engine)
    if (stopping) return
  }

  accounts = await accountsSettings(secrets)
  if (stopping) return
  const launcher = tokenAuthenticator(token, localOwner())
  const authenticator = accounts ? chain(launcher, accounts.authenticator) : launcher
  const [defaultWorkspace] = workspaces
  if (!defaultWorkspace) throw new Error('At least one workspace is required to start the engine')
  const defaultId = defaultWorkspace.id
  const workspacesServed = { engines, defaultId }
  const serveOptions = {
    host,
    authenticator,
    launchToken: launcher,
    ui,
    dev: values.dev,
    accounts,
    trustedProxies,
    mcpServer: !values['mcp-only-on-mcp-port'],
  }
  server = serve(workspacesServed, { ...serveOptions, port: Number(values.port) })
  // Bun: server.port is undefined only for a Unix socket.
  const boundPort = server.port ?? Number(values.port)
  if (!bindsLoopback) {
    loopbackServer = listenOnLoopback(workspacesServed, { ...serveOptions, port: boundPort })
  }

  const mcp = mcpPort === undefined ? undefined : listenForMcpServer(workspacesServed, mcpPort)
  mcpListener = mcp?.listener

  const readyHost = loopbackServer ? '127.0.0.1' : urlHost
  console.log(
    `ETLO_READY ${JSON.stringify({ url: `http://${readyHost}:${server.port}`, token, mcp: mcp?.listening })}`,
  )
  const served = [...engines].map(([id, engine]) => `${id}=${engine.root}`).join(', ')
  const alsoLoopback = loopbackServer ? ' and on loopback' : ''
  log.info(`engine listening on http://${urlHost}:${server.port}${alsoLoopback} (workspaces ${served})`)
  if (mcp && 'url' in mcp.listening) log.info(`the MCP server listens on ${mcp.listening.url}`)
  if (values['mcp-only-on-mcp-port']) {
    log.info('the MCP server answers only on --mcp-port (--mcp-only-on-mcp-port)')
  }
  if (ui && values.ui) log.info(`serving the UI from ${resolve(values.ui)}`)
  log.info(
    `community: ${community.baseUrl}${community.dir ? ` (cached in ${community.dir})` : ' (no cache)'}, published to ${community.workerUrl}`,
  )
  if (fileAccess === 'uploads') {
    log.info(
      "file paths in connector settings are confined to each workspace's uploads/ folder (--file-access)",
    )
  } else {
    log.info(
      'file paths in connector settings may name any file this process can read (--file-access process)',
    )
  }
  if (networkAccess === 'public') {
    log.info("hosts typed into a source's settings must be public (--network-access)")
  } else {
    log.info(
      "hosts typed into a source's settings may be on this machine or the local network (--network-access private)",
    )
  }
  if (trustedProxies.length > 0) {
    log.info(`client addresses are read from X-Forwarded-For behind ${values['trusted-proxy'].join(', ')}`)
  }

  for (const engine of engines.values()) {
    engine.startCatchUp()
    engine.startScheduler()
  }
}

const stop = () => void shutdown()
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
if (values['exit-with-parent']) {
  process.stdin.on('end', stop)
  process.stdin.on('close', stop)
  process.stdin.resume()
}
await start()
