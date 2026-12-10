import { errorMessage, redact } from '../connector.ts'
import type { SpecProblem } from '../declarative/interpreter.ts'
import {
  checkPublication,
  COMMUNITY_PREFIX,
  communityHandleKey,
  type CommunityIndex,
  type CommunityIndexEntry,
  communityKeys,
  HANDLES_PREFIX,
  type HeldConnector,
  parseCommunityIndex,
} from './formats.ts'
import {
  COMMUNITY_TOKEN_HASH_PATTERN,
  communityClaimProblem,
  isCommunityAuthor,
  isCommunityId,
  parseCommunityId,
} from './id.ts'
import { parseTableSnapshot } from './table-changes.ts'

interface CommunityBucketPutOptions {
  onlyIf?: { etagDoesNotMatch?: string }
}

export interface CommunityBucket {
  get(key: string): Promise<{ text(): Promise<string> } | null>
  put(key: string, value: string, options?: CommunityBucketPutOptions): Promise<unknown>
  delete(keys: string[]): Promise<void>
  list(options: { prefix: string; cursor?: string }): Promise<{
    objects: { key: string }[]
    truncated: boolean
    cursor?: string
  }>
}

type Command =
  | { action: 'claim-handle' }
  | { action: 'release-handle'; handle: string }
  | { id: string; author: string; action: 'publish' | 'remove' }

class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly problems: SpecProblem[],
  ) {
    super(problems.map((p) => p.message).join('; '))
  }
}

const refusal = (status: number, message: string, path: SpecProblem['path'] = []) =>
  new Refusal(status, [{ path, message }])

export async function handleCommunityRequest(request: Request, bucket: CommunityBucket, token: string) {
  const sent = bearerOf(request)
  try {
    if (token === '') {
      throw refusal(503, 'The community has no maintainer token set; nothing can be published.')
    }
    const command = commandOf(request)
    if (command.action === 'claim-handle') {
      return Response.json(await claimHandle(bucket, await bodyOf(request)), { status: 201 })
    }
    if (command.action === 'release-handle') {
      return Response.json(await releaseHandle(bucket, command.handle, sent, token))
    }
    await authenticate(bucket, sent, token, command)
    if (command.action === 'remove') return Response.json(await remove(bucket, command.id))
    const body = await bodyOf(request)
    return Response.json(await publish(bucket, command.id, body))
  } catch (error) {
    if (error instanceof Refusal) return Response.json({ problems: error.problems }, { status: error.status })
    const message = redact(errorMessage(error), sent ? { token, sent } : { token })
    return Response.json({ problems: [{ path: [], message }] }, { status: 500 })
  }
}

function bearerOf(request: Request) {
  const header = request.headers.get('authorization') ?? ''
  return header.startsWith('Bearer ') ? header.slice('Bearer '.length) : ''
}

const UTF8 = new TextEncoder()
const COMMUNITY_SCOPED_PATH = new RegExp(`^/${COMMUNITY_PREFIX}/(@[^/]+)/([^/]+)$`)
const COMMUNITY_PLAIN_PATH = new RegExp(`^/${COMMUNITY_PREFIX}/([^/]+)$`)
const HANDLE_PATH = new RegExp(`^/${HANDLES_PREFIX}/([^/]+)$`)

function decodeCommunityPath(pathname: string): string | null {
  const scoped = COMMUNITY_SCOPED_PATH.exec(pathname)
  const raw = scoped ? `${scoped[1]}/${scoped[2]}` : COMMUNITY_PLAIN_PATH.exec(pathname)?.[1]
  if (!raw) return null
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

function commandOf(request: Request): Command {
  const pathname = new URL(request.url).pathname
  if (request.method === 'POST' && pathname === `/${HANDLES_PREFIX}`) {
    return { action: 'claim-handle' }
  }
  const handleToRelease = request.method === 'DELETE' ? decodeHandlePath(pathname) : null
  if (handleToRelease !== null) return { action: 'release-handle', handle: handleToRelease }
  const id = decodeCommunityPath(pathname)
  const parsed = id ? parseCommunityId(id) : null
  const action = actionOf(request.method)
  if (!id || !parsed || !isCommunityId(id) || !action) {
    throw refusal(
      404,
      `Nothing is here; publish with PUT /${COMMUNITY_PREFIX}/@<author>/<slug>, remove with DELETE, or claim a handle with POST /${HANDLES_PREFIX}.`,
    )
  }
  return { id, author: parsed.author, action }
}

function decodeHandlePath(pathname: string): string | null {
  const match = HANDLE_PATH.exec(pathname)
  const raw = match?.[1]
  if (!raw) return null
  try {
    const decoded = decodeURIComponent(raw)
    return isCommunityAuthor(decoded) ? decoded : null
  } catch {
    return null
  }
}

function actionOf(method: string): 'publish' | 'remove' | null {
  if (method === 'PUT') return 'publish'
  if (method === 'DELETE') return 'remove'
  return null
}

async function authenticate(
  bucket: CommunityBucket,
  sent: string,
  maintainerToken: string,
  command: Extract<Command, { id: string }>,
) {
  if (sent !== '' && constantTimeEquals(sent, maintainerToken)) return
  if (sent !== '' && (await matchesHandleOwner(bucket, command.author, sent))) return
  throw refusal(
    401,
    `Not authorized to ${command.action === 'remove' ? 'remove' : 'publish'} under @${command.author}. Reset your handle in Settings to claim a new one.`,
  )
}

async function matchesHandleRecord(text: string, sentToken: string) {
  const parsed = parseHandleRecord(text)
  if (!parsed) return false
  const sentHash = await sha256Hex(sentToken)
  return constantTimeEquals(sentHash, parsed.tokenHash)
}

async function matchesHandleOwner(bucket: CommunityBucket, author: string, sentToken: string) {
  const object = await bucket.get(communityHandleKey(author))
  if (!object) return false
  return matchesHandleRecord(await object.text(), sentToken)
}

function parseHandleRecord(text: string): { handle: string; tokenHash: string } | null {
  try {
    const body = JSON.parse(text) as { handle?: unknown; tokenHash?: unknown } | null
    if (
      typeof body?.handle === 'string' &&
      typeof body.tokenHash === 'string' &&
      COMMUNITY_TOKEN_HASH_PATTERN.test(body.tokenHash)
    ) {
      return { handle: body.handle, tokenHash: body.tokenHash }
    }
    return null
  } catch {
    return null
  }
}

function parseClaimInput(body: unknown) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { handle: '', tokenHash: '' }
  }
  const input = body as { handle?: unknown; tokenHash?: unknown }
  return {
    handle: typeof input.handle === 'string' ? input.handle : '',
    tokenHash: typeof input.tokenHash === 'string' ? input.tokenHash : '',
  }
}

async function claimHandle(bucket: CommunityBucket, body: unknown) {
  const { handle, tokenHash } = parseClaimInput(body)
  const problem = communityClaimProblem(handle, tokenHash)
  if (problem) throw new Refusal(400, [problem])
  const key = communityHandleKey(handle)
  const record = { handle, tokenHash, claimedAt: new Date().toISOString() }
  const written = await bucket.put(key, JSON.stringify(record, null, 2), {
    onlyIf: { etagDoesNotMatch: '*' },
  })
  if (written === null) {
    throw refusal(409, `The handle "@${handle}" is already taken. Choose another.`, ['author'])
  }
  return { handle, claimed: true }
}

async function releaseHandle(bucket: CommunityBucket, handle: string, sent: string, maintainerToken: string) {
  const key = communityHandleKey(handle)
  const object = await bucket.get(key)
  if (!object) {
    throw refusal(404, `The handle "@${handle}" is not claimed.`, ['author'])
  }
  const isMaintainer = sent !== '' && constantTimeEquals(sent, maintainerToken)
  if (!isMaintainer) {
    const isOwner = sent !== '' && (await matchesHandleRecord(await object.text(), sent))
    if (!isOwner) {
      throw refusal(401, `Not authorized to release @${handle}.`, ['author'])
    }
    if (await handleHasPublishedConnectors(bucket, handle)) {
      throw refusal(409, `@${handle} has published connectors and can't be released while they are live.`, [
        'author',
      ])
    }
  }
  await bucket.delete([key])
  return { handle, released: true }
}

async function handleHasPublishedConnectors(bucket: CommunityBucket, handle: string) {
  const index = await readIndex(bucket)
  return index.connectors.some((entry) => parseCommunityId(entry.id)?.author === handle)
}

async function sha256Hex(value: string) {
  const bytes = UTF8.encode(value)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function constantTimeEquals(a: string, b: string) {
  const bytesA = UTF8.encode(a)
  const bytesB = UTF8.encode(b)
  let differ = bytesA.length ^ bytesB.length
  for (let i = 0; i < Math.max(bytesA.length, bytesB.length); i++) {
    differ |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0)
  }
  return differ === 0
}

async function bodyOf(request: Request): Promise<unknown> {
  try {
    return await request.json()
  } catch {
    throw refusal(
      400,
      'The body is not JSON; send the spec, the record and the table snapshot as one object.',
    )
  }
}

async function publish(bucket: CommunityBucket, id: string, body: unknown) {
  const index = await readIndex(bucket)
  const held = await heldConnector(bucket, index, id)
  const checked = checkPublication(id, body, held)
  if ('problems' in checked) {
    const onlyTheVersion = checked.problems.every((p) => p.path.join('.') === 'spec.version')
    throw new Refusal(onlyTheVersion ? 409 : 400, checked.problems)
  }
  const { spec, raw, record, tables } = checked.accepted
  const keys = communityKeys(id)
  const specText = JSON.stringify(raw, null, 2)
  await bucket.put(keys.specAt(spec.version), specText)
  await Promise.all([
    bucket.put(keys.spec, specText),
    bucket.put(keys.record, JSON.stringify(record, null, 2)),
    bucket.put(keys.tables, JSON.stringify(tables, null, 2)),
  ])
  const entry: CommunityIndexEntry = {
    id,
    name: spec.name,
    version: spec.version,
    category: spec.category ?? null,
    ...(spec.transport === 'browser' ? { transport: 'browser' as const } : {}),
    description: spec.description,
    publishedAt: new Date().toISOString(),
  }
  await writeIndex(bucket, [...index.connectors.filter((c) => c.id !== id), entry])
  return { id, version: spec.version }
}

async function remove(bucket: CommunityBucket, id: string) {
  const index = await readIndex(bucket)
  if (!index.connectors.some((c) => c.id === id)) {
    throw refusal(404, `The community holds no connector "${id}"; nothing was removed.`)
  }
  const keys = communityKeys(id)
  const [, versions] = await Promise.all([
    writeIndex(
      bucket,
      index.connectors.filter((c) => c.id !== id),
    ),
    keysUnder(bucket, keys.versions),
  ])
  await bucket.delete([keys.spec, keys.record, keys.tables, ...versions])
  return { id, removed: true }
}

async function keysUnder(bucket: CommunityBucket, prefix: string) {
  const keys: string[] = []
  let cursor: string | undefined
  do {
    const page = await bucket.list({ prefix, cursor })
    keys.push(...page.objects.map((object) => object.key))
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  return keys
}

async function readIndex(bucket: CommunityBucket): Promise<CommunityIndex> {
  const object = await bucket.get(communityKeys('').index)
  if (!object) return { connectors: [] }
  const parsed = parseCommunityIndex(JSON.parse(await object.text()))
  if ('problems' in parsed) throw new Error(`The held index doesn't parse: ${parsed.problems[0]?.message}`)
  return parsed.index
}

function writeIndex(bucket: CommunityBucket, connectors: CommunityIndexEntry[]) {
  const sorted = connectors.toSorted((a, b) => a.id.localeCompare(b.id))
  return bucket.put(communityKeys('').index, JSON.stringify({ connectors: sorted }, null, 2))
}

async function heldConnector(bucket: CommunityBucket, index: CommunityIndex, id: string) {
  const entry = index.connectors.find((c) => c.id === id)
  if (!entry) return null
  const object = await bucket.get(communityKeys(id).tables)
  const snapshot = object ? parseTableSnapshot(JSON.parse(await object.text())) : null
  const tables = snapshot && 'snapshot' in snapshot ? snapshot.snapshot.tables : {}
  const held: HeldConnector = { version: entry.version, tables }
  return held
}
