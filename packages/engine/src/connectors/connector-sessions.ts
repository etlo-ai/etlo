import {
  checkStream,
  keepCredential,
  parentNames,
  redact,
  type CallContext,
  type HostRule,
  type SessionLimits,
  type StreamSpec,
} from '@etlo/connector-sdk'
import { loadDeclarativeSdk } from '../shared/lazy-sdk.ts'
import { realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { type BrowserHosts, TEST_PARTITION_PREFIX } from '../browser/browser-hosts.ts'
import {
  readingStreams,
  type ConnectorLauncher,
  type ConnectorSession,
  type SessionPage,
} from '../connector-process/launcher.ts'
import type {
  FileAccess,
  GuardRules,
  LaunchTarget,
  NetworkAccess,
  SessionStart,
} from '../connector-side/session-start.ts'
import { BrowserHostNeeded } from '../shared/browser-host-needed.ts'
import type { Logger } from '../shared/log.ts'
import type { Workspace } from '../workspace/workspace.ts'
import type { ConnectorEntry, ConnectorInfo } from './connector-entries.ts'
import {
  approves,
  secretsSavedIn,
  testSecretsScope,
  type HostBinding,
  type SessionAccess,
} from './host-binding.ts'

export interface SessionOptions {
  label: string
  access: SessionAccess
  signal: AbortSignal
  limits?: SessionLimits
  browserPartition?: string
}

export interface ConnectorSessionsOptions {
  launcher: ConnectorLauncher
  workspace: Workspace
  log: Logger
  allowPrivateNetwork?: boolean
  fileAccess?: FileAccess
  networkAccess?: NetworkAccess
  binding: HostBinding
  browserHosts: BrowserHosts
}

type ContextConnector = Pick<ConnectorInfo, 'id' | 'configFields'>

export function readsWholeSource(
  { sourceRead }: Pick<ConnectorInfo, 'sourceRead'>,
  config: Record<string, unknown>,
) {
  return sourceRead !== null && config[sourceRead.chosenBy.key] === sourceRead.chosenBy.value
}

export function runnable(entry: ConnectorEntry) {
  if (!entry.info) throw new Error(`Connector "${entry.id}" has errors: ${entry.errors.join('; ')}`)
  return entry.info
}

export const testPartition = (connectorId: string) => `${TEST_PARTITION_PREFIX}${connectorId}`

export const readsWebsite = (target: LaunchTarget) =>
  target.kind === 'declarative' && target.spec.transport === 'browser'

const targetOf = (entry: ConnectorEntry): LaunchTarget =>
  entry.spec
    ? { kind: 'declarative', spec: entry.spec, scripts: entry.scripts }
    : { kind: 'builtin', id: entry.id }

function approvedListed(target: LaunchTarget, access: SessionAccess) {
  const posts: Record<string, string[]> = {}
  if (target.kind !== 'declarative' || target.spec.transport !== 'browser') {
    return { scriptHosts: [], posts }
  }
  const { spec } = target
  const { approved } = access
  const byName = new Map(spec.streams.map((stream) => [stream.name, stream]))
  const ownApproved = (stream: StreamSpec) =>
    (stream.posts ?? [])
      .map((post) => post.path)
      .filter((path) => approves(approved.posts, stream.name, path))
  const reachable = (stream: StreamSpec, seen: Set<string>): string[] => {
    seen.add(stream.name)
    const parents = parentNames(stream)
      .filter((name) => !seen.has(name))
      .flatMap((name) => byName.get(name) ?? [])
    return [...ownApproved(stream), ...parents.flatMap((parent) => reachable(parent, seen))]
  }
  for (const stream of spec.streams) {
    const allowed = [...new Set(reachable(stream, new Set()))]
    if (allowed.length > 0) posts[stream.name] = allowed
  }
  return {
    scriptHosts: spec.browser.scriptHosts.filter((host) => approved.scriptHosts.includes(host)),
    posts,
  }
}

async function realFile(path: string) {
  const real = await realpath(path).catch(() => undefined)
  if (real !== undefined) return real
  const folder = await realpath(dirname(path)).catch(() => undefined)
  return folder === undefined ? path : join(folder, basename(path))
}

export class ConnectorSessions {
  private readonly launcher: ConnectorLauncher
  private readonly workspace: Workspace
  private readonly log: Logger
  private readonly fileAccess: FileAccess
  private readonly guard: GuardRules
  private readonly binding: HostBinding
  private readonly browserHosts: BrowserHosts

  constructor(options: ConnectorSessionsOptions) {
    this.launcher = options.launcher
    this.workspace = options.workspace
    this.log = options.log
    this.fileAccess = options.fileAccess ?? 'process'
    this.guard = {
      allowPrivateNetwork: options.allowPrivateNetwork ?? false,
      networkAccess: options.networkAccess ?? 'private',
    }
    this.binding = options.binding
    this.browserHosts = options.browserHosts
  }

  async open(entry: ConnectorEntry, options: SessionOptions) {
    const connector = runnable(entry)
    const { start, ctx } = await this.sessionStart(entry, options)
    const target = targetOf(entry)
    const page = this.pageFor({ ...connector, target }, start, options)
    const session = await this.launch(target, start, page)
    const readsSource = readsWholeSource(connector, start.config)
    const runs = { id: connector.id, version: connector.version }
    return { session, ctx, connector: runs, spec: entry.spec, readsSource }
  }

  async inSession<T>(
    connector: ConnectorInfo,
    options: SessionOptions,
    work: (session: ConnectorSession, ctx: CallContext) => Promise<T>,
  ) {
    const { start, ctx } = await this.sessionStart(connector, options)
    const page = this.pageFor(connector, start, options)
    return this.whileOpen(connector.target, start, page, (session) => work(session, ctx))
  }

  async showSignIn(connector: ConnectorInfo, options: SessionOptions) {
    const { target } = connector
    if (target.kind !== 'declarative' || target.spec.transport !== 'browser') {
      throw new Error(`${connector.name} reads no website, so there is nothing to sign in to`)
    }
    const { start } = await this.sessionStart(connector, options)
    const page = this.pageFor(connector, start, options)
    if (!page) throw new BrowserHostNeeded(connector.name)
    const closeEarly = () => void page.close()
    options.signal.addEventListener('abort', closeEarly, { once: true })
    try {
      const { startPageOf } = await loadDeclarativeSdk()
      await page.signIn(await startPageOf(target.spec, start))
    } finally {
      options.signal.removeEventListener('abort', closeEarly)
      await page.close()
    }
  }

  async inspectionPage(id: string, entry: ConnectorEntry | null, url: URL, config: Record<string, unknown>) {
    const name = entry?.info?.name ?? id
    if (!this.browserHosts.connected) throw new BrowserHostNeeded(name)
    let hosts: HostRule[] = [{ kind: 'fixed', host: url.hostname }]
    if (entry) {
      const connector = runnable(entry)
      if (!readsWebsite(connector.target)) {
        throw new Error(
          `${connector.name} reads an API, not a website: only a connector with transport "browser" opens a site.`,
        )
      }
      const secrets = secretsSavedIn(testSecretsScope(id))
      const access = await this.binding.access({ connector, config, secrets })
      hosts = access.hosts
    }
    const rules = { hosts, ...this.guard, scriptHosts: [], posts: {} }
    const page = this.browserHosts.page({ partition: testPartition(id), rules })
    return { page, hosts: hosts.map((allowed) => allowed.host) }
  }

  async plannedRequests(entry: ConnectorEntry, config: Record<string, unknown>) {
    const start: SessionStart = {
      config,
      secrets: {},
      hosts: [],
      hostKeys: {},
      guard: this.guard,
      fileAccess: this.fileAccess,
      limits: {},
    }
    return this.whileOpen(targetOf(entry), start, undefined, (session) => session.plannedRequests())
  }

  private async sessionStart(connector: ContextConnector, options: SessionOptions) {
    const { access } = options
    if (access.connectorId !== connector.id) {
      throw new Error(`An access released for connector "${access.connectorId}" can't open "${connector.id}"`)
    }
    const log = this.log.scoped(options.label)
    const credentials = this.runCredentials(access)
    const masked = credentials.secrets
    const config = await this.resolvePaths(connector, access.config)
    const limits = options.limits ?? {}
    const start: SessionStart = {
      config,
      secrets: masked,
      hosts: access.hosts,
      hostKeys: access.hostKeys,
      guard: this.guard,
      fileAccess: this.fileAccess,
      limits,
    }
    const ctx: CallContext = {
      ...credentials,
      log: (message) => log.info(redact(message, masked)),
      debug: (message) => log.debug(redact(message, masked)),
      signal: options.signal,
    }
    return { start, ctx }
  }

  private runCredentials(access: SessionAccess) {
    const secrets = { ...access.secrets }
    const keep = (value: string) => keepCredential(secrets, value)
    const secretReplaced = async (key: string, value: string) => {
      await access.replaceSecret(key, value)
      const old = secrets[key]
      if (old) keep(old)
      secrets[key] = value
    }
    return { secrets, credentialObtained: keep, secretReplaced }
  }

  private async resolvePaths(connector: ContextConnector, config: Record<string, unknown>) {
    if (this.fileAccess === 'process') return config
    const uploads = await realpath(this.workspace.uploadsDir).catch(() => resolve(this.workspace.uploadsDir))
    const resolved = { ...config }
    for (const field of connector.configFields) {
      if (field.type !== 'path') continue
      const value = config[field.key]
      if (value === undefined || value === null || value === '') continue
      const path = await realFile(resolve(uploads, String(value)))
      const inside = relative(uploads, path)
      const escapes = inside === '' || inside.startsWith('..') || isAbsolute(inside)
      if (escapes) {
        throw new Error(
          `${field.label} must be a file in the workspace's uploads folder: ` +
            `copy the file there and enter its name (${String(value)} is outside it)`,
        )
      }
      resolved[field.key] = path
    }
    return resolved
  }

  private pageFor(
    connector: Pick<ConnectorInfo, 'id' | 'name' | 'target'>,
    start: SessionStart,
    options: SessionOptions,
  ) {
    if (!readsWebsite(connector.target)) return undefined
    if (!this.browserHosts.connected) throw new BrowserHostNeeded(connector.name)
    const partition = options.browserPartition ?? testPartition(connector.id)
    const rules = { hosts: start.hosts, ...this.guard, ...approvedListed(connector.target, options.access) }
    return this.browserHosts.page({ partition, rules, sync: true })
  }

  private async launch(target: LaunchTarget, start: SessionStart, page: SessionPage | undefined) {
    const session = await this.launcher.open(target, start, page)
    if (!page || target.kind !== 'declarative') return session
    return readingStreams(session, page, checkStream(target.spec)?.name ?? null)
  }

  private async whileOpen<T>(
    target: LaunchTarget,
    start: SessionStart,
    page: SessionPage | undefined,
    work: (session: ConnectorSession) => Promise<T>,
  ) {
    const session = await this.launch(target, start, page)
    try {
      return await work(session)
    } finally {
      await session.close()
    }
  }
}
