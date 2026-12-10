import {
  addressName,
  dialed,
  dialRouteOf,
  hostName,
  normalizeHost,
  errorMessage,
  hostNames,
  type HostRule,
  type Connector,
  type ReplicationApproval,
  type ReplicationNames,
  type SourceRead,
} from '@etlo/connector-sdk'
import { loadDeclarativeSdk } from '../shared/lazy-sdk.ts'
import { assertPublicHost } from '../shared/net.ts'
import type { SecretStore } from '../workspace/secrets.ts'
import type { Workspace } from '../workspace/workspace.ts'
import type { NetworkAccess } from '../connector-side/session-start.ts'
import { ScopedSecretIndex } from './secret-keys-index.ts'
import {
  approves,
  bindOrFindUnboundHosts,
  deleteStoredApprovals,
  joinedApprovals,
  keysForHosts,
  NO_APPROVALS,
  readBoundHosts,
  readBrowserApprovals,
  readHostKeys,
  writeBoundHosts,
  writeBrowserApprovals,
  writeHostKeys,
  type BrowserApprovals,
  type HostKeys,
} from './approval-store.ts'
import {
  databaseIdentity,
  deleteReplicationApproval,
  readReplicationApproval,
  readStoredReplicationNames,
  replicationApproved,
  writeReplicationApproval,
  type DatabaseIdentity,
} from './replication-binding.ts'

export interface HostBindingOptions {
  secrets: SecretStore
  workspace: Workspace
  networkAccess: NetworkAccess
  allowPrivateNetwork: boolean
}

type BindingConnector = Pick<Connector, 'id' | 'hosts' | 'configFields'> & {
  sourceRead?: Pick<SourceRead, 'databaseBy'> | null
}

export type SecretsFrom =
  | { kind: 'saved'; scope: string }
  | { kind: 'kept'; scope: string; keep: string[]; typed: Record<string, string> }
  | { kind: 'entered'; typed: Record<string, string> }
  | { kind: 'borrowed'; borrow: string[]; typed: Record<string, string>; from?: string }

export const secretsSavedIn = (scope: string) => ({ kind: 'saved' as const, scope })

export interface AccessRequest {
  connector: BindingConnector
  config: Record<string, unknown>
  secrets: SecretsFrom
  confirmedHosts?: string[]
  acceptedHostKeys?: HostKeys
  approved?: BrowserApprovals
  approvedReplication?: ReplicationNames
  replicationWithdrawn?: boolean
}

export { approves, type BrowserApprovals }

async function resolveConnectorHosts(hosts: string[], config: Record<string, unknown>) {
  if (hosts.length === 0) return []
  const { resolveHosts } = await loadDeclarativeSdk()
  return resolveHosts(hosts, config)
}

const released = Symbol('released by host binding')

export interface SessionAccess {
  readonly [released]: true
  readonly connectorId: string
  readonly config: Record<string, unknown>
  readonly hosts: HostRule[]
  readonly hostKeys: HostKeys
  readonly secrets: Record<string, string>
  readonly approved: BrowserApprovals
  readonly replication: ReplicationApproval
  replaceSecret(key: string, value: string): Promise<void>
}

interface Release {
  secrets: Record<string, string>
  stored: string[]
}

interface SecretsRules {
  scope?: string
  confirms: 'typed' | 'dialed'
  confirmed: string[]
  refuse: (unconfirmed: string[]) => Error
  release: (hosts: string[]) => Promise<Release>
  approved: BrowserApprovals
  hostKeys: HostKeys
  replication: ReplicationApproval
}

interface AccessRecord {
  fields: string[]
  scope?: string
  database: DatabaseIdentity | null
}

export class UnconfirmedHosts extends Error {
  constructor(readonly hosts: string[]) {
    super(
      `This source would send requests and credentials to ${hosts.join(', ')}, typed into its settings. ` +
        'Nothing is sent there until the user confirms the host on the Data page.',
    )
    this.name = 'UnconfirmedHosts'
  }
}

export const testSecretsScope = (id: string) => `connector:${id}`

const boundToAll = (bound: string[], reaching: string[]) => reaching.every((host) => bound.includes(host))

export const secretKeys = (connector: Pick<Connector, 'configFields'>) =>
  connector.configFields.filter((field) => field.type === 'secret').map((field) => field.key)

export function secretKeysDropped(declared: {
  was: Pick<Connector, 'configFields'>
  now: Pick<Connector, 'configFields'>
}) {
  const kept = secretKeys(declared.now)
  return secretKeys(declared.was).filter((key) => !kept.includes(key))
}

const picked = (secrets: Record<string, string>, keys: string[]) =>
  Object.fromEntries(Object.entries(secrets).filter(([key]) => keys.includes(key)))

export class HostBinding {
  private readonly records = new WeakMap<SessionAccess, AccessRecord>()
  private readonly keyIndex: ScopedSecretIndex

  constructor(private readonly options: HostBindingOptions) {
    this.keyIndex = new ScopedSecretIndex(options.secrets)
  }

  async sourceHosts(connector: Pick<Connector, 'hosts'>, config: Record<string, unknown>) {
    const hosts = await resolveConnectorHosts(connector.hosts, config)
    await this.requirePublicTyped(hosts, config)
    return hosts
  }

  async access(request: AccessRequest) {
    const { connector, config } = request
    const hosts = await resolveConnectorHosts(connector.hosts, config)
    const rules = await this.rulesFor(request)
    requireConfirmed(rules, hosts)
    await this.requirePublicTyped(hosts, config)
    const release = await rules.release(hostNames(hosts))
    return this.releasedAccess(request, rules, hosts, release)
  }

  async save(access: SessionAccess, scope: string) {
    const record = this.records.get(access)
    if (!record) {
      throw new Error(
        'Only an access from HostBinding.access can be saved, not a copy of one; nothing was saved',
      )
    }
    if (record.scope !== undefined && record.scope !== scope) {
      throw new Error(
        `This access holds the secrets of "${record.scope}", which can't be saved under "${scope}"; nothing was saved`,
      )
    }
    await this.keyIndex.saveScope(scope, record.fields, access.secrets, () =>
      writeBoundHosts(this.options.secrets, scope, hostNames(access.hosts)),
    )
    await writeBrowserApprovals(this.options.secrets, scope, access.approved)
    await writeHostKeys(this.options.secrets, scope, access.hostKeys)
    await writeReplicationApproval(this.options.secrets, scope, access.replication, record.database)
  }

  approvedReplication(
    scope: string,
    target: { connector: BindingConnector; config: Record<string, unknown> },
  ) {
    return readReplicationApproval(
      this.options.secrets,
      scope,
      databaseIdentity(target.connector, target.config),
    )
  }

  storedReplicationNames(scope: string) {
    return readStoredReplicationNames(this.options.secrets, scope)
  }

  async confirmedHosts(sourceId: string) {
    const bound = await readBoundHosts(this.options.secrets, sourceId)
    return bound ?? []
  }

  async saved(scope: string, connector: Pick<BindingConnector, 'configFields'>) {
    const keys = secretKeys(connector)
    const secrets = await this.storedSecrets(scope, keys)
    return Object.fromEntries(keys.map((key) => [key, key in secrets]))
  }

  forMasking(scope: string, connector: Pick<BindingConnector, 'configFields'> | null) {
    return this.keyIndex.forMasking(scope, connector ? secretKeys(connector) : [])
  }

  trackedScopes() {
    return this.keyIndex.trackedScopes()
  }

  async deleteSecrets(scopes: string[], keys: string[]) {
    for (const scope of scopes) await this.keyIndex.deleteKeys(scope, keys)
  }

  async delete(scope: string, connector: Pick<BindingConnector, 'configFields'> | null) {
    const store = this.options.secrets
    await this.keyIndex.deleteAll(scope, connector ? secretKeys(connector) : [])
    await deleteStoredApprovals(store, scope)
    await deleteReplicationApproval(store, scope)
  }

  async saveTestSecrets(connector: BindingConnector, secrets: Record<string, string>) {
    const hosts = await this.testHosts(connector)
    const names = hostNames(hosts)
    await this.saveSecrets(testSecretsScope(connector.id), names, secrets)
    await this.rebindHeldBack(connector, names, secrets)
  }

  private async rulesFor(request: AccessRequest) {
    const { connector, config, secrets: from, confirmedHosts = [], approved = NO_APPROVALS } = request
    const accepted = request.acceptedHostKeys ?? {}
    const replication = replicationApproved(request.approvedReplication)
    const database = databaseIdentity(connector, config)
    if (from.kind === 'saved') return this.savedRules(connector, from.scope, database)
    if (from.kind === 'kept') {
      const rules = await this.keptRules(connector, from, confirmedHosts, approved, replication, database)
      const kept = request.replicationWithdrawn ? { ...rules, replication } : rules
      return { ...kept, hostKeys: { ...(await readHostKeys(this.options.secrets, from.scope)), ...accepted } }
    }
    if (from.kind === 'entered') {
      return { ...enteredRules(from.typed, confirmedHosts, approved, replication), hostKeys: accepted }
    }
    return {
      ...this.borrowedRules(connector, from, confirmedHosts, approved, replication),
      hostKeys: accepted,
    }
  }

  private async savedRules(
    connector: BindingConnector,
    scope: string,
    database: DatabaseIdentity | null,
  ): Promise<SecretsRules> {
    const test = scope === testSecretsScope(connector.id)
    const confirmed = test ? [] : await this.confirmedHosts(scope)
    const refuse = test ? unconfirmableInTest : unconfirmedInSource(scope)
    const release = async (hosts: string[]) => {
      const secrets = await this.boundSecrets(scope, connector, hosts)
      return { secrets, stored: Object.keys(secrets) }
    }
    const confirms = test ? ('dialed' as const) : ('typed' as const)
    const hostKeys = test ? {} : await readHostKeys(this.options.secrets, scope)
    const [approved, replication] = [
      await readBrowserApprovals(this.options.secrets, scope),
      await readReplicationApproval(this.options.secrets, scope, database),
    ]
    return { scope, confirms, confirmed, refuse, release, approved, replication, hostKeys }
  }

  private async keptRules(
    connector: BindingConnector,
    from: Extract<SecretsFrom, { kind: 'kept' }>,
    confirmedHosts: string[],
    approved: BrowserApprovals,
    replication: ReplicationApproval,
    database: DatabaseIdentity | null,
  ): Promise<Omit<SecretsRules, 'hostKeys'>> {
    const before = await this.confirmedHosts(from.scope)
    const confirmed = [...before, ...confirmedHosts]
    const release = async (hosts: string[]) => {
      const kept = await this.keptSecrets(from.scope, connector, hosts, from.keep)
      return { secrets: { ...kept, ...from.typed }, stored: Object.keys(kept) }
    }
    const approvedNow = joinedApprovals(
      await readBrowserApprovals(this.options.secrets, from.scope),
      approved,
    )
    return {
      scope: from.scope,
      confirms: 'typed',
      confirmed,
      refuse: unconfirmedHosts,
      release,
      approved: approvedNow,
      replication:
        replication.status === 'approved'
          ? replication
          : await readReplicationApproval(this.options.secrets, from.scope, database),
    }
  }

  private borrowedRules(
    connector: BindingConnector,
    from: Extract<SecretsFrom, { kind: 'borrowed' }>,
    confirmedHosts: string[],
    approved: BrowserApprovals,
    replication: ReplicationApproval,
  ): Omit<SecretsRules, 'hostKeys'> {
    const release = async (hosts: string[]) => {
      const borrowed = await this.borrowedSecrets(connector, hosts, from.borrow, from.from)
      return { secrets: { ...borrowed, ...from.typed }, stored: [] }
    }
    return {
      confirms: 'typed',
      confirmed: confirmedHosts,
      refuse: unconfirmedHosts,
      release,
      approved,
      replication,
    }
  }

  private async keptSecrets(scope: string, connector: BindingConnector, hosts: string[], keep: string[]) {
    if (keep.length === 0) return {}
    const saved = await this.boundSecrets(scope, connector, hosts)
    return picked(saved, keep)
  }

  private async borrowedSecrets(
    connector: BindingConnector,
    hosts: string[],
    borrow: string[],
    from?: string,
  ) {
    if (borrow.length === 0) return {}
    const fromId = from ?? connector.id
    const fromConnector = fromId === connector.id ? connector : { ...connector, id: fromId }
    const testHosts = await this.testHosts(fromConnector)
    const scope = testSecretsScope(fromId)
    const test = await this.boundSecrets(scope, fromConnector, hostNames(testHosts))
    const bound = await readBoundHosts(this.options.secrets, scope)
    if (bound && boundToAll(bound, hosts)) return picked(test, borrow)
    const unbound = hosts.filter((host) => !bound?.includes(host))
    throw new Error(
      `The credentials saved with connector "${fromId}"'s test settings weren't entered for ` +
        `${unbound.join(', ')}, which this source reaches, so they weren't sent. Re-enter the credentials ` +
        'for this source.',
    )
  }

  private releasedAccess(request: AccessRequest, rules: SecretsRules, hosts: HostRule[], release: Release) {
    const keys = secretKeys(request.connector)
    const access: SessionAccess = {
      [released]: true,
      connectorId: request.connector.id,
      config: request.config,
      hosts,
      hostKeys: keysForHosts(rules.hostKeys, hosts),
      secrets: { ...release.secrets },
      approved: rules.approved,
      replication: rules.replication,
      replaceSecret: async (key, value) => {
        if (!keys.includes(key)) {
          throw new Error(`"${key}" is not one of the connector's secret settings, so it wasn't replaced`)
        }
        access.secrets[key] = value
        const { scope } = rules
        if (scope !== undefined && release.stored.includes(key)) {
          await this.keyIndex.replaceIfPresent(scope, key, value)
        }
      },
    }
    this.records.set(access, {
      fields: keys,
      scope: rules.scope,
      database: databaseIdentity(request.connector, request.config),
    })
    return access
  }

  private storedSecrets(scope: string, keys: string[]) {
    return this.keyIndex.readValues(scope, keys)
  }

  private async boundSecrets(scope: string, connector: BindingConnector, hosts: string[]) {
    const secrets = await this.storedSecrets(scope, secretKeys(connector))
    if (Object.keys(secrets).length === 0) return secrets
    const added = await bindOrFindUnboundHosts(this.options.secrets, scope, hosts)
    if (added.length > 0) {
      throw new Error(
        `Connector "${connector.id}" now also reaches ${added.join(', ')}, which its saved credentials weren't entered for, ` +
          `so they weren't sent. Re-enter the credentials in the connector's settings to use them with these hosts.`,
      )
    }
    return secrets
  }

  private saveSecrets(scope: string, hosts: string[], secrets: Record<string, string>) {
    return this.keyIndex.writeScope(scope, secrets, () => writeBoundHosts(this.options.secrets, scope, hosts))
  }

  private async testHosts(connector: Pick<BindingConnector, 'id' | 'hosts'>) {
    if (connector.hosts.length === 0) return []
    const { hostShape, resolveHosts } = await loadDeclarativeSdk()
    const config = await this.options.workspace.connectorTestConfig(connector.id)
    const resolved = await resolveHosts(connector.hosts, config).catch(() => null)
    if (resolved) return resolved
    const fixed = connector.hosts.filter((host) => {
      const shape = hostShape(host)
      return !('error' in shape) && shape.kind === 'fixed'
    })
    return resolveHosts(fixed, {})
  }

  private async rebindHeldBack(
    connector: BindingConnector,
    hosts: string[],
    secrets: Record<string, string>,
  ) {
    const sources = await this.options.workspace.sources()
    for (const source of sources) {
      if (source.connector !== connector.id) continue
      const reached = await resolveConnectorHosts(connector.hosts, source.config).catch(() => null)
      if (!reached) continue
      const confirmed = await this.confirmedHosts(source.id)
      const typed = reached.filter((allowed) => allowed.kind === 'typed')
      if (hostNames(typed).some((name) => !confirmed.includes(name))) continue
      const names = hostNames(reached)
      const unbound = await bindOrFindUnboundHosts(this.options.secrets, source.id, names)
      const heldBack = unbound.length > 0
      if (!heldBack || !boundToAll(hosts, names)) continue
      await this.saveSecrets(source.id, names, secrets)
    }
  }

  private async requirePublicTyped(hosts: HostRule[], config: Record<string, unknown>) {
    if (this.options.networkAccess === 'private' || this.options.allowPrivateNetwork) return
    const typed = hosts.filter(
      (allowed) => allowed.kind === 'typed' && !forwardedByTheBastion(allowed, config),
    )
    for (const { host } of typed) await this.requirePublic(host)
  }

  private async requirePublic(host: string) {
    try {
      await assertPublicHost(host)
    } catch (error) {
      throw new Error(
        `${errorMessage(error)}. This engine is served to other machines, so a host typed into a ` +
          "source's settings must be on the public internet.",
        { cause: error },
      )
    }
  }
}

function forwardedByTheBastion(allowed: HostRule, config: Record<string, unknown>) {
  if (!dialed(allowed)) return false
  const route = (() => {
    try {
      return dialRouteOf(config)
    } catch {
      return null
    }
  })()
  if (route?.kind !== 'tunnel') return false
  const { bastion } = route.tunnel
  return hostName(allowed) !== addressName(normalizeHost(bastion.host), bastion.port)
}

function enteredRules(
  typed: Record<string, string>,
  confirmedHosts: string[],
  approved: BrowserApprovals,
  replication: ReplicationApproval,
): Omit<SecretsRules, 'hostKeys'> {
  const release = async () => ({ secrets: { ...typed }, stored: [] })
  return {
    confirms: 'typed',
    confirmed: confirmedHosts,
    refuse: unconfirmedHosts,
    release,
    approved,
    replication,
  }
}

const unconfirmedHosts = (hosts: string[]) => new UnconfirmedHosts(hosts)

const unconfirmedInSource = (scope: string) => (unconfirmed: string[]) =>
  new Error(
    `Source "${scope}" reaches ${unconfirmed.join(', ')}, typed into its settings but not ` +
      "confirmed, so nothing was sent. Confirm the host in the source's settings on the Data page.",
  )

const unconfirmableInTest = (unconfirmed: string[]) =>
  new Error(
    `A connector test doesn't connect to ${unconfirmed.join(', ')}, the host and port in its test settings: ` +
      "only the user confirms a host and port, in a source's settings. To try the connection, add a source " +
      'on the Data page.',
  )

function requireConfirmed(rules: SecretsRules, hosts: HostRule[]) {
  const confirming = hosts.filter(
    (allowed) => allowed.kind === 'typed' && (rules.confirms === 'typed' || dialed(allowed)),
  )
  const unconfirmed = hostNames(confirming).filter((host) => !rules.confirmed.includes(host))
  if (unconfirmed.length > 0) throw rules.refuse(unconfirmed)
}
