import { errorMessage, isCommunityId, type ResponseShape } from '@etlo/connector-sdk'
import type { z } from 'zod'
import { assertPermission, type Principal } from './auth/principal.ts'
import type { InspectionStep } from './browser/site-inspection.ts'
import { communityDetail, communityIcon, type HeldUnderId } from './community/community-detail.ts'
import type { PublishConnectorInput } from './community/community-publisher.ts'
import { type CommunityQuery, searchCommunity } from './community/community-search.ts'
import { newerVersionOf } from './connectors/community-update.ts'
import type { ScriptTextsByStream, StreamSave } from './connectors/lifecycle.ts'
import {
  type ConnectorEntry,
  type connectorTestSettingsSchema,
  testPartition,
} from './connectors/registry.ts'
import type { AddFromCommunityInput } from './engine.ts'
import { EngineAgentBase } from './engine-agent.ts'
import { connectorTestConfig } from './sources/source-config.ts'
import { type ChangeOptions, unchanged } from './workspace/project-change.ts'

type ConnectorSaveOptions = ChangeOptions & { scriptTexts?: ScriptTextsByStream }
type ConnectorTestSettings = z.infer<typeof connectorTestSettingsSchema>

export class EngineConnectorsBase extends EngineAgentBase {
  async openSite(principal: Principal, thread: string, connector: string, url: string) {
    assertPermission(principal, 'manage')
    if (!URL.canParse(url)) throw new Error(`${url} isn't an address: give the page's full URL.`)
    const target = new URL(url)
    const entry = await this.connectors.findEntry(connector)
    const saved = await this.workspace.connectorTestConfig(connector)
    const config = entry ? connectorTestConfig(entry.configFields, saved) : {}
    const { page, hosts } = await this.connectors.inspectionPage(connector, target, config)
    const secrets = await this.connectors.secretsForMasking(connector)
    const start = { partition: testPartition(connector), page, hosts, secrets }
    return this.parts.inspections.open({ user: principal.subject.id, thread }, start, target.href)
  }

  async inspectSite<S extends InspectionStep>(
    principal: Principal,
    thread: string,
    step: S,
    signal?: AbortSignal,
  ) {
    assertPermission(principal, 'manage')
    return this.parts.inspections.step({ user: principal.subject.id, thread }, step, signal)
  }

  async connectorList(principal: Principal) {
    assertPermission(principal, 'read')
    const [listed, held] = await Promise.all([this.connectors.list(), this.heldByCommunity()])
    return listed.map((connector) => ({
      ...connector,
      newerVersion: newerVersionOf(connector.addedFrom, held),
    }))
  }

  private async heldByCommunity() {
    if (!this.parts.community) return new Map<string, string>()
    return this.parts.community.heldVersions()
  }

  async connectorIcon(principal: Principal, id: string) {
    assertPermission(principal, 'read')
    const entry = await this.connectorOrCommunity(id)
    return { svg: entry.icon }
  }

  protected async connectorOrCommunity(id: string): Promise<ConnectorEntry> {
    if (!isCommunityId(id)) {
      const own = await this.connectors.findEntry(id)
      if (own) return own
      throw new Error(`Unknown connector "${id}"`)
    }
    if (!this.parts.community) throw new Error(`Unknown connector "${id}"`)
    try {
      const fetched = await this.parts.community.connector(id)
      return this.connectors.communityEntry(fetched)
    } catch (error: unknown) {
      throw new Error(
        `Unknown connector "${id}": not in this project; the community: ${errorMessage(error)}`,
        {
          cause: error,
        },
      )
    }
  }

  async searchCommunity(principal: Principal, query: CommunityQuery) {
    assertPermission(principal, 'manage')
    const listed = await this.communityClient().list()
    return searchCommunity(listed.connectors, query)
  }

  async communityList(principal: Principal) {
    assertPermission(principal, 'read')
    return this.communityClient().list()
  }

  async communityConnector(principal: Principal, id: string) {
    assertPermission(principal, 'read')
    const connector = await this.communityClient().connector(id)
    return communityDetail(connector, await this.heldUnderId(id))
  }

  private async heldUnderId(id: string): Promise<HeldUnderId | null> {
    const copy = await this.connectors.findByAddedFrom(id)
    if (!copy) return null
    return { localId: copy.id, version: copy.from.version, edited: copy.edited }
  }

  async communityIcon(principal: Principal, id: string) {
    assertPermission(principal, 'read')
    const connector = await this.communityClient().connector(id)
    return communityIcon(connector)
  }

  async addFromCommunity(
    principal: Principal,
    id: string,
    input: AddFromCommunityInput,
    { changes = this.direct }: ChangeOptions = {},
  ) {
    assertPermission(principal, 'manage')
    const fetched = await this.communityClient().connector(id)
    const adding = await this.parts.connectorLifecycle.copyFromCommunity(fetched)
    return this.parts.sources.create(
      { ...input, connector: adding.connector.id },
      { by: principal.subject, changes },
      adding,
    )
  }

  async updateFromCommunity(principal: Principal, id: string, { changes = this.direct }: ChangeOptions = {}) {
    assertPermission(principal, 'manage')
    const client = this.communityClient()
    const reads = {
      latest: (connector: string) => client.latest(connector),
      specAt: (connector: string, version: string) => client.specAt(connector, version),
    }
    return this.parts.connectorLifecycle.update(id, reads, { by: principal.subject, changes })
  }

  private communityClient() {
    if (!this.parts.community) {
      throw new Error('This engine was started without a community to read; give it the community URL')
    }
    return this.parts.community
  }

  async publishConnector(
    principal: Principal,
    id: string,
    input: PublishConnectorInput,
    { changes = this.direct }: ChangeOptions = {},
  ) {
    assertPermission(principal, 'manage')
    const specs = await this.workspace.connectorSpecs()
    const own = specs.find((s) => s.id === id)
    if (!own) throw new Error(`"${id}" is not a project connector; only the project's own connectors publish`)
    const spec = input.version === undefined ? own.spec : atVersion(own.spec, input.version)
    const addedFrom = await this.connectors.addedFrom(id)
    const outcome = await this.communityPublisher().publish({
      id,
      requestedAuthor: input.author,
      requestedSlug: input.slug,
      spec,
      addedFrom,
    })
    if (!outcome.published) return unchanged({ published: false as const, problems: outcome.problems })
    this.parts.log.info(
      `published connector ${outcome.communityId} ${outcome.accepted.spec.version} to the community`,
    )
    return this.parts.connectorLifecycle.recordPublished(id, outcome.communityId, outcome.accepted, {
      by: principal.subject,
      changes,
    })
  }

  async setCommunityHandle(principal: Principal, handle: string | null) {
    assertPermission(principal, 'manage')
    const publisher = this.communityPublisher()
    const trimmed = handle?.trim() ?? ''
    if (trimmed === '') {
      const released = await publisher.forgetHandle()
      if (!released.released) return { claimed: false as const, problems: released.problems }
      return { claimed: true as const, settings: await this.agentSettings(principal) }
    }
    const outcome = await publisher.claimHandle(trimmed)
    if (!outcome.claimed) return { claimed: false as const, problems: outcome.problems }
    return { claimed: true as const, settings: await this.agentSettings(principal) }
  }

  private communityPublisher() {
    if (!this.parts.publisher) {
      throw new Error('This engine was started without a community to publish to; give it the community URL')
    }
    return this.parts.publisher
  }

  async connectorDetail(principal: Principal, id: string) {
    assertPermission(principal, 'read')
    const entry = await this.connectorOrCommunity(id)
    const [detail, held] = await Promise.all([this.connectors.detail(entry), this.heldByCommunity()])
    return { ...detail, newerVersion: newerVersionOf(detail.addedFrom, held) }
  }

  async testConnector(
    principal: Principal,
    id: string,
    signal?: AbortSignal,
    progress?: (line: string) => void,
  ) {
    assertPermission(principal, 'manage')
    const entry = await this.connectorOrCommunity(id)
    const saved = await this.workspace.connectorTestConfig(id)
    const config = connectorTestConfig(entry.configFields, saved)
    const shapes = (found: Map<string, ResponseShape>) => this.meta.responseShapes.save(id, found)
    return this.connectors.test(entry, { config, signal, progress, shapes })
  }

  async saveConnectorTestSettings(principal: Principal, id: string, input: ConnectorTestSettings) {
    assertPermission(principal, 'manage')
    return this.connectors.saveTestSettings(await this.connectorOrCommunity(id), input)
  }

  async saveConnector(
    principal: Principal,
    spec: unknown,
    { changes = this.direct, scriptTexts = {} }: ConnectorSaveOptions = {},
  ) {
    assertPermission(principal, 'manage')
    return this.parts.connectorLifecycle.save(spec, scriptTexts, { by: principal.subject, changes })
  }

  async saveConnectorStream(
    principal: Principal,
    id: string,
    save: StreamSave,
    { changes = this.direct }: ChangeOptions = {},
  ) {
    assertPermission(principal, 'manage')
    const saved = await this.parts.connectorLifecycle.saveStream(id, save, { by: principal.subject, changes })
    if (saved.result.saved) this.meta.streamRecords.fixed(await this.sourceIdsOf(id), save.stream.name)
    return saved
  }

  async removeConnectorStream(
    principal: Principal,
    id: string,
    name: string,
    { changes = this.direct }: ChangeOptions = {},
  ) {
    assertPermission(principal, 'manage')
    const removed = await this.parts.connectorLifecycle.removeStream(id, name, {
      by: principal.subject,
      changes,
    })
    if (removed.result.saved) this.meta.streamRecords.removed(await this.sourceIdsOf(id), name)
    return removed
  }

  private async sourceIdsOf(connector: string) {
    const sources = await this.workspace.sources()
    return sources.filter((source) => source.connector === connector).map((source) => source.id)
  }

  async deleteConnector(principal: Principal, id: string, { changes = this.direct }: ChangeOptions = {}) {
    assertPermission(principal, 'manage')
    const deleted = await this.parts.connectorLifecycle.delete(id, { by: principal.subject, changes })
    const partition = testPartition(id)
    await this.parts.inspections.closeFor(partition)
    await this.browserHosts.forget(partition)
    return deleted
  }
}

function atVersion(spec: unknown, version: string) {
  if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) return spec
  return { ...spec, version }
}
