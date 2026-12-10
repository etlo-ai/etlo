import {
  communityHandleKey,
  communityKeys,
  communitySlugOf,
  type CommunityRecord,
  DEFAULT_COMMUNITY_AUTHOR,
  formatCommunityId,
  HANDLES_PREFIX,
  isCommunityId,
  type SpecProblem,
  type TableSnapshot,
} from '@etlo/connector-sdk'
import { handleCommunityRequest } from '@etlo/connector-sdk/community-handler'
import { memoryBucket } from '@etlo/connector-sdk/testing/memory-bucket'

const DEFAULT_FIXTURE_TOKEN = 'fixture-maintainer-token'

export interface FixtureConnector {
  id: string
  author?: string
  version?: string
  record?: CommunityRecord
  [field: string]: unknown
}

export interface CommunityFixtureOptions {
  token?: string
  refuse?: SpecProblem[]
  takenHandles?: string[]
}

function communityIdOf(spec: FixtureConnector) {
  if (isCommunityId(spec.id)) return spec.id
  return formatCommunityId(spec.author ?? DEFAULT_COMMUNITY_AUTHOR, spec.id)
}

function specFileOf({ record: _record, author: _author, ...spec }: FixtureConnector, communityId: string) {
  return { ...spec, id: communitySlugOf(communityId) }
}

function indexEntryOf(id: string, spec: FixtureConnector, version: string) {
  return {
    id,
    name: typeof spec.name === 'string' ? spec.name : id,
    version,
    category: typeof spec.category === 'string' ? spec.category : null,
    ...(spec.transport === 'browser' ? { transport: 'browser' as const } : {}),
    description: typeof spec.description === 'string' ? spec.description : '',
    publishedAt: new Date().toISOString(),
  }
}

export async function startCommunityFixture(
  specs: FixtureConnector[],
  options: CommunityFixtureOptions,
  registerCleanup: (task: () => void | Promise<void>) => void,
) {
  const { bucket, json } = memoryBucket()
  const indexKey = communityKeys('').index
  const token = options.token ?? DEFAULT_FIXTURE_TOKEN

  const publish = async (connector: FixtureConnector, tables?: TableSnapshot) => {
    const id = communityIdOf(connector)
    const keys = communityKeys(id)
    const version = connector.version ?? '1.0.0'
    const spec = specFileOf(connector, id)
    const current = json(indexKey) as { connectors?: { id: string }[] } | undefined
    const existing = Array.isArray(current?.connectors) ? current.connectors : []
    const connectors = [
      ...existing.filter((entry) => entry.id !== id),
      indexEntryOf(id, connector, version),
    ].toSorted((a, b) => a.id.localeCompare(b.id))
    await bucket.put(keys.spec, JSON.stringify(spec))
    await bucket.put(keys.specAt(version), JSON.stringify(spec))
    await bucket.put(keys.record, JSON.stringify(connector.record ?? { sourceMaterial: [] }))
    await bucket.put(keys.tables, JSON.stringify(tables ?? { version, tables: {} }))
    await bucket.put(indexKey, JSON.stringify({ connectors }))
  }

  await bucket.put(indexKey, JSON.stringify({ connectors: [] }))
  for (const spec of specs) await publish(spec)
  for (const handle of options.takenHandles ?? []) {
    await bucket.put(
      communityHandleKey(handle),
      JSON.stringify({ handle, tokenHash: '0'.repeat(64), claimedAt: new Date().toISOString() }, null, 2),
    )
  }

  const publishes: string[] = []
  const claims: string[] = []
  const reads: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (request.method === 'GET') {
        reads.push(path)
        const object = await bucket.get(path.slice(1))
        if (!object) return new Response('Not found', { status: 404 })
        return new Response(await object.text(), { headers: { 'content-type': 'application/json' } })
      }
      if (request.method === 'POST' && path === `/${HANDLES_PREFIX}`) claims.push(path)
      if (request.method === 'PUT') {
        publishes.push(path)
        if (options.refuse) return Response.json({ problems: options.refuse }, { status: 400 })
      }
      return handleCommunityRequest(request, bucket, token)
    },
  })
  registerCleanup(() => server.stop(true))
  const stop = async () => {
    await server.stop(true)
  }
  const put = async (key: string, text: string) => {
    await bucket.put(key, text)
  }
  return { url: `http://127.0.0.1:${server.port}`, publish, publishes, claims, reads, stop, json, put }
}
