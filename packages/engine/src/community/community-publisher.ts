import { createHash, randomBytes } from 'node:crypto'
import {
  type AcceptedPublication,
  baseUrlOf,
  communityHandleProblem,
  type CommunityRecord,
  communitySlugProblem,
  DEFAULT_COMMUNITY_AUTHOR,
  formatCommunityId,
  normalizeCommunityAuthor,
  normalizeCommunitySlug,
  parseCommunityId,
  type SpecProblem,
} from '@etlo/connector-sdk'
import { z } from 'zod'
import { loadCommunitySdk, loadDeclarativeSdk } from '../shared/lazy-sdk.ts'
import { APP_SECRET_SCOPE, type SecretStore } from '../workspace/secrets.ts'
import type { CommunityClient } from './community-client.ts'
import { pinnedFetch } from './pinned-fetch.ts'

export const DEFAULT_COMMUNITY_WORKER_URL = 'https://etlo-community.collie-rubies9v.workers.dev'

export const COMMUNITY_TOKEN_SECRET_KEY = 'communityToken'
const COMMUNITY_HANDLE_SECRET_KEY = 'communityHandle'

export interface CommunityPublisherOptions {
  workerUrl: string
  secrets: SecretStore
  client: CommunityClient
  maintainerToken?: string | (() => Promise<string | null>)
  allowPrivateNetwork?: boolean
}

export const publishConnectorInputSchema = z.object({
  version: z.string().min(1).optional(),
  author: z.string().min(1).optional(),
  slug: z.string().min(1).optional(),
})

export type PublishConnectorInput = z.infer<typeof publishConnectorInputSchema>

export interface Publishable {
  id: string
  requestedAuthor: string | undefined
  requestedSlug: string | undefined
  spec: unknown
  addedFrom: { connector: string; version: string } | null
}

export interface Published {
  published: true
  communityId: string
  accepted: AcceptedPublication
}

export interface Refused {
  published: false
  problems: SpecProblem[]
}

export type ClaimHandleOutcome =
  | { claimed: true; handle: string }
  | { claimed: false; problems: SpecProblem[] }

export class CommunityPublisher {
  private readonly workerUrl: string
  private readonly reach: ReturnType<typeof pinnedFetch>
  private readonly secrets: SecretStore
  private readonly client: CommunityClient
  private readonly maintainerToken: CommunityPublisherOptions['maintainerToken']

  constructor(options: CommunityPublisherOptions) {
    this.workerUrl = baseUrlOf(options.workerUrl)
    this.reach = pinnedFetch({
      baseUrl: this.workerUrl,
      relation: 'published to',
      allowPrivateNetwork: options.allowPrivateNetwork ?? false,
    })
    this.secrets = options.secrets
    this.client = options.client
    this.maintainerToken = options.maintainerToken
  }

  async handle(): Promise<string | null> {
    if (await this.resolvedMaintainerToken()) return DEFAULT_COMMUNITY_AUTHOR
    const [handle, token] = await Promise.all([
      this.secrets.get(APP_SECRET_SCOPE, COMMUNITY_HANDLE_SECRET_KEY),
      this.secrets.get(APP_SECRET_SCOPE, COMMUNITY_TOKEN_SECRET_KEY),
    ])
    return handle && token ? handle : null
  }

  private async resolvedMaintainerToken(): Promise<string | null> {
    if (this.maintainerToken === undefined) return null
    const raw =
      typeof this.maintainerToken === 'function' ? await this.maintainerToken() : this.maintainerToken
    const trimmed = raw?.trim() ?? ''
    return trimmed || null
  }

  async claimHandle(rawHandle: string): Promise<ClaimHandleOutcome> {
    const handle = normalizeCommunityAuthor(rawHandle)
    const problem = communityHandleProblem(handle)
    if (problem) return { claimed: false, problems: [problem] }
    const token = `etlo_pub_${randomBytes(32).toString('base64url')}`
    const tokenHash = createHash('sha256').update(token).digest('hex')
    const { claimCommunityHandle } = await loadCommunitySdk()
    const answer = await claimCommunityHandle(this.workerUrl, handle, tokenHash, {
      fetch: this.reach.fetch,
    })
    if ('problems' in answer) return { claimed: false, problems: answer.problems }
    await this.secrets.set(APP_SECRET_SCOPE, COMMUNITY_TOKEN_SECRET_KEY, token)
    await this.secrets.set(APP_SECRET_SCOPE, COMMUNITY_HANDLE_SECRET_KEY, handle)
    return { claimed: true, handle }
  }

  async forgetHandle(): Promise<{ released: true } | { released: false; problems: SpecProblem[] }> {
    const [handle, token] = await Promise.all([
      this.secrets.get(APP_SECRET_SCOPE, COMMUNITY_HANDLE_SECRET_KEY),
      this.secrets.get(APP_SECRET_SCOPE, COMMUNITY_TOKEN_SECRET_KEY),
    ])
    if (handle && token) {
      const { releaseCommunityHandle } = await loadCommunitySdk()
      const answer = await releaseCommunityHandle({ url: this.workerUrl, token }, handle, {
        fetch: this.reach.fetch,
      })
      if ('problems' in answer && answer.status !== 404 && answer.status !== 401) {
        return { released: false, problems: answer.problems }
      }
    }
    await Promise.all([
      this.secrets.delete(APP_SECRET_SCOPE, COMMUNITY_HANDLE_SECRET_KEY),
      this.secrets.delete(APP_SECRET_SCOPE, COMMUNITY_TOKEN_SECRET_KEY),
    ])
    return { released: true }
  }

  async publish(connector: Publishable): Promise<Published | Refused> {
    const identity = await this.plannedAuthor(connector.requestedAuthor)
    if ('problems' in identity) return { published: false, problems: identity.problems }
    const slug = this.resolveSlug(connector, identity.author)
    if (typeof slug !== 'string') return { published: false, problems: slug.problems }
    const communityId = formatCommunityId(identity.author, slug)
    const spec = withSlug(connector.spec, slug)
    const held = await this.client.held(communityId)
    const record = await this.recordFor(connector, communityId)
    const [{ checkPublication, publishToCommunity, tableSnapshot }, { parseConnectorSpec }] =
      await Promise.all([loadCommunitySdk(), loadDeclarativeSdk()])
    const parsedSpec = parseConnectorSpec(spec)
    const tables = 'spec' in parsedSpec ? tableSnapshot(parsedSpec.spec, parsedSpec.facts) : null
    const publication = { spec, record, tables }
    const localCheck = checkPublication(communityId, publication, held)
    if ('problems' in localCheck) return { published: false, problems: localCheck.problems }

    const token = await this.ensureToken(identity)
    if (typeof token !== 'string') return { published: false, problems: token.problems }
    const answer = await publishToCommunity({ url: this.workerUrl, token }, communityId, publication, held, {
      fetch: this.reach.fetch,
    })
    if ('problems' in answer) return { published: false, problems: answer.problems }
    await this.client.keepSpec(communityId, answer.accepted.spec.version, answer.accepted.raw)
    return { published: true, communityId, accepted: answer.accepted }
  }

  private async plannedAuthor(
    requestedAuthor: string | undefined,
  ): Promise<{ author: string; token: string | null } | { problems: SpecProblem[] }> {
    const maintainer = await this.resolvedMaintainerToken()
    if (maintainer !== null) {
      return fixedAuthor(DEFAULT_COMMUNITY_AUTHOR, maintainer, requestedAuthor, '')
    }
    const [storedHandle, storedToken] = await Promise.all([
      this.secrets.get(APP_SECRET_SCOPE, COMMUNITY_HANDLE_SECRET_KEY),
      this.secrets.get(APP_SECRET_SCOPE, COMMUNITY_TOKEN_SECRET_KEY),
    ])
    if (storedHandle && storedToken) {
      return fixedAuthor(
        storedHandle,
        storedToken,
        requestedAuthor,
        ' Reset your handle in Settings to switch.',
      )
    }
    if (requestedAuthor === undefined || requestedAuthor.trim() === '') {
      return {
        problems: [{ path: ['author'], message: 'Choose a community handle to publish under.' }],
      }
    }
    const handle = normalizeCommunityAuthor(requestedAuthor)
    const problem = communityHandleProblem(handle)
    if (problem) return { problems: [problem] }
    return { author: handle, token: null }
  }

  private async ensureToken(identity: {
    author: string
    token: string | null
  }): Promise<string | { problems: SpecProblem[] }> {
    if (identity.token !== null) return identity.token
    const claimed = await this.claimHandle(identity.author)
    if (!claimed.claimed) return { problems: claimed.problems }
    const token = await this.secrets.get(APP_SECRET_SCOPE, COMMUNITY_TOKEN_SECRET_KEY)
    if (!token) {
      return {
        problems: [{ path: [], message: 'The publishing key could not be read back from the keychain.' }],
      }
    }
    return token
  }

  private resolveSlug(connector: Publishable, author: string): string | { problems: SpecProblem[] } {
    if (connector.requestedSlug !== undefined) {
      const slug = normalizeCommunitySlug(connector.requestedSlug)
      const problem = communitySlugProblem(slug)
      if (problem) return { problems: [problem] }
      return slug
    }
    const fromParsed = connector.addedFrom ? parseCommunityId(connector.addedFrom.connector) : null
    return fromParsed && fromParsed.author === author ? fromParsed.slug : connector.id
  }

  private async recordFor(connector: Publishable, communityId: string): Promise<CommunityRecord> {
    const empty: CommunityRecord = { sourceMaterial: [] }
    const existing = await this.client.record(communityId)
    if (existing) return existing
    if (!connector.addedFrom) return empty
    const record = await this.client.record(connector.addedFrom.connector)
    return record ?? empty
  }
}

function fixedAuthor(author: string, token: string, requestedAuthor: string | undefined, suffix: string) {
  if (requestedAuthor !== undefined && normalizeCommunityAuthor(requestedAuthor) !== author) {
    return { problems: [{ path: ['author'], message: `This machine publishes as @${author}.${suffix}` }] }
  }
  return { author, token }
}

function withSlug(spec: unknown, slug: string) {
  if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) return spec
  return { ...(spec as Record<string, unknown>), id: slug }
}
