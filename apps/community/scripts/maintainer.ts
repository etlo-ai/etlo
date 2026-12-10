import {
  baseUrlOf,
  COMMUNITY_PREFIX,
  communityKeys,
  communitySlugOf,
  communityUrlPath,
  type CommunityWriter,
  DEFAULT_COMMUNITY_AUTHOR,
  errorMessage,
  formatCommunityId,
  type HeldConnector,
  isCommunityAuthor,
  isCommunityId,
  normalizeCommunityAuthor,
  redact,
  type SpecProblem,
} from '@etlo/connector-sdk'
import {
  parseCommunityIndex,
  parseTableSnapshot,
  problemsInAnswer,
  publishToCommunity,
} from '@etlo/connector-sdk/community'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

export type Maintainer = CommunityWriter

type Answer = { ok: true; body: unknown } | { ok: false; problems: SpecProblem[] }

export function maintainerFromEnv(): Maintainer {
  const url = process.env.ETLO_COMMUNITY_URL ?? ''
  const token = process.env.ETLO_COMMUNITY_TOKEN ?? ''
  if (!url || !token) {
    console.error(
      "Set ETLO_COMMUNITY_URL to the community Worker's URL and ETLO_COMMUNITY_TOKEN to its maintainer token.",
    )
    process.exit(2)
  }
  return { url: baseUrlOf(url), token }
}

export function bucketUrlFromEnv() {
  const url = process.env.ETLO_COMMUNITY_BUCKET_URL ?? ''
  if (url) return baseUrlOf(url)
  console.error(
    "ETLO_COMMUNITY_BUCKET_URL isn't set, so the checks run without what the community holds; the Worker refuses a version that isn't greater.",
  )
  return null
}

export function resolveCommunityId(raw: string, authorOption?: string): string {
  if (isCommunityId(raw)) return raw
  const author = normalizeCommunityAuthor(authorOption ?? DEFAULT_COMMUNITY_AUTHOR)
  if (!isCommunityAuthor(author)) {
    console.error(`Author "${author}" must be lowercase letters, digits, hyphens or underscores.`)
    process.exit(2)
  }
  return formatCommunityId(author, raw)
}

export async function connectorFolderIds(dir: string, authorOption?: string) {
  const entries = await readdir(dir, { withFileTypes: true })
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => resolveCommunityId(entry.name, authorOption))
    .sort()
}

export async function readCommunityIndex(bucketUrl: string): Promise<Map<string, { version: string }>> {
  const raw = await readBucketJson(bucketUrl, communityKeys('').index, { connectors: [] })
  const index = parseCommunityIndex(raw)
  if ('problems' in index) {
    throw new Error(`The community's index isn't readable: ${index.problems[0]?.message}`)
  }
  const byId = new Map<string, { version: string }>()
  for (const connector of index.index.connectors) byId.set(connector.id, { version: connector.version })
  return byId
}

async function heldInBucket(
  bucketUrl: string,
  id: string,
  indexById?: ReadonlyMap<string, { version: string }>,
): Promise<HeldConnector | null> {
  const entries = indexById ?? (await readCommunityIndex(bucketUrl))
  const entry = entries.get(id)
  if (!entry) return null
  const rawSnapshot = await readBucketJson(bucketUrl, communityKeys(id).tables, null)
  const snapshot = parseTableSnapshot(rawSnapshot)
  const tables = 'snapshot' in snapshot ? snapshot.snapshot.tables : {}
  return { version: entry.version, tables }
}

async function readBucketJson(bucketUrl: string, key: string, missing: unknown): Promise<unknown> {
  const url = `${bucketUrl}/${key}`
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) })
  if (response.status === 404) return missing
  if (!response.ok) throw new Error(`The community bucket answered ${response.status} for ${url}`)
  return response.json()
}

async function readPublication(
  dir: string,
  id: string,
): Promise<{ publication: unknown } | { problems: SpecProblem[] }> {
  const slug = communitySlugOf(id)
  const files = [
    ['spec', 'connector.json'],
    ['record', 'community.json'],
    ['tables', 'tables.json'],
  ] as const
  const publication: Record<'spec' | 'record' | 'tables', unknown> = {
    spec: null,
    record: null,
    tables: null,
  }
  const problems: SpecProblem[] = []
  await Promise.all(
    files.map(async ([key, file]) => {
      try {
        publication[key] = JSON.parse(await readFile(join(dir, slug, file), 'utf8'))
      } catch (error) {
        problems.push({ path: [key], message: `${file}: ${errorMessage(error)}` })
      }
    }),
  )
  return problems.length > 0 ? { problems } : { publication }
}

export async function publishConnector(
  maintainer: Maintainer,
  bucketUrl: string | null,
  dir: string,
  id: string,
  indexById?: ReadonlyMap<string, { version: string }>,
): Promise<SpecProblem[]> {
  const read = await readPublication(dir, id)
  if ('problems' in read) return read.problems
  const held = bucketUrl === null ? null : await heldInBucket(bucketUrl, id, indexById)
  const answer = await publishToCommunity(maintainer, id, read.publication, held)
  if ('problems' in answer) return answer.problems
  console.log(`Published ${id} ${answer.accepted.spec.version}`)
  return []
}

export async function unpublishConnector(maintainer: Maintainer, id: string): Promise<SpecProblem[]> {
  const answer = await remove(maintainer, id)
  if (!answer.ok) return answer.problems
  console.log(`Removed ${id}`)
  return []
}

export function printProblems(id: string, problems: SpecProblem[], maintainer: Maintainer) {
  for (const problem of problems) {
    const line = `${id}: ${problem.path.join('.') || 'publication'}: ${problem.message}`
    console.error(redact(line, { token: maintainer.token }))
  }
}

async function remove(maintainer: Maintainer, id: string): Promise<Answer> {
  const url = `${maintainer.url}/${communityUrlPath(COMMUNITY_PREFIX, id)}`
  let response: Response
  try {
    response = await fetch(url, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${maintainer.token}` },
      signal: AbortSignal.timeout(60_000),
    })
  } catch (error) {
    return {
      ok: false,
      problems: [{ path: [], message: `The Worker at ${url} didn't answer: ${errorMessage(error)}` }],
    }
  }
  const text = await response.text()
  if (response.ok) return { ok: true, body: JSON.parse(text) }
  return { ok: false, problems: problemsInAnswer(text, response.status, text) }
}
