import { createHash } from 'node:crypto'
import { expect, test } from 'bun:test'
import type { ConnectorSpecInput, HttpConnectorSpecInput } from '../declarative/interpreter.ts'
import { type CommunityBucket, handleCommunityRequest } from './handler.ts'
import { memoryBucket } from './memory-bucket.ts'

const TOKEN = 'maintainer-token-9f8e7d'

type StreamInput = ConnectorSpecInput['streams'][number]

const ticket: StreamInput = {
  name: 'ticket',
  path: '/tickets',
  records: 'tickets',
  primaryKey: ['id'],
  schema: {
    type: 'object',
    properties: { id: { type: 'integer' }, updated_at: { type: 'string', format: 'date-time' } },
  },
  incremental: { cursorField: 'updated_at', param: 'since' },
  schemaDrift: 'drop',
}

function spec(changes: Partial<HttpConnectorSpecInput> = {}): ConnectorSpecInput {
  return {
    id: 'helpdesk',
    name: 'Helpdesk',
    version: '1.0.0',
    description: 'Tickets from Helpdesk.',
    category: 'support',
    setup: { steps: [{ title: 'Create an API key', path: ['Settings', 'API'], fields: ['api_key'] }] },
    config: [{ key: 'api_key', label: 'API key', type: 'secret', required: true }],
    auth: { type: 'bearer', token: '{{ secrets.api_key }}' },
    hosts: ['api.helpdesk.test'],
    baseUrl: 'https://api.helpdesk.test',
    streams: [ticket],
    ...changes,
  }
}

const record = { sourceMaterial: [{ type: 'docs', url: 'https://helpdesk.test/docs' }] }
const ticketTable = { ticket: { id: 'BIGINT', updated_at: 'TIMESTAMP' } }

function publication(
  input: ConnectorSpecInput,
  tables: Record<string, Record<string, string>> = ticketTable,
) {
  return { spec: input, record, tables: { version: input.version ?? '0.1.0', tables } }
}

const publish = (bucket: CommunityBucket, id: string, body: unknown, token = TOKEN) =>
  handleCommunityRequest(
    new Request(`https://community.test/connectors/${id}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    bucket,
    TOKEN,
  )

const unpublish = (bucket: CommunityBucket, id: string, token = TOKEN) =>
  handleCommunityRequest(
    new Request(`https://community.test/connectors/${id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${token}` },
    }),
    bucket,
    TOKEN,
  )

async function refusedAt(response: Response) {
  const body = (await response.json()) as { problems: { path: (string | number)[]; message: string }[] }
  return body.problems.map((p) => p.path)
}

test('a publish lands the spec, record and snapshot under the author-scoped id, and the index lists it', async () => {
  const { bucket, json } = memoryBucket()
  const response = await publish(bucket, '@etlo/helpdesk', publication(spec()))
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ id: '@etlo/helpdesk', version: '1.0.0' })
  expect(json('connectors/@etlo/helpdesk/connector.json')).toEqual(spec())
  expect(json('connectors/@etlo/helpdesk/community.json')).toEqual(record)
  expect(json('connectors/@etlo/helpdesk/tables.json')).toEqual({ version: '1.0.0', tables: ticketTable })
  expect(json('connectors/index.json')).toEqual({
    connectors: [
      {
        id: '@etlo/helpdesk',
        name: 'Helpdesk',
        version: '1.0.0',
        category: 'support',
        description: 'Tickets from Helpdesk.',
        publishedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      },
    ],
  })
})

test('two authors can publish connectors with the same slug without colliding', async () => {
  const { bucket, json } = memoryBucket()
  expect((await publish(bucket, '@etlo/helpdesk', publication(spec()))).status).toBe(200)
  expect(
    (await publish(bucket, '@alice/helpdesk', publication(spec({ name: 'Alice Helpdesk' })))).status,
  ).toBe(200)
  const index = json('connectors/index.json') as { connectors: { id: string; name: string }[] }
  expect(index.connectors.map((c) => c.id)).toEqual(['@alice/helpdesk', '@etlo/helpdesk'])
})

test('a later version replaces the held one in the index; one that is not greater is refused and changes nothing', async () => {
  const { bucket, json } = memoryBucket()
  await publish(bucket, '@etlo/helpdesk', publication(spec()))
  const again = await publish(bucket, '@etlo/helpdesk', publication(spec()))
  expect(again.status).toBe(409)
  expect(await refusedAt(again)).toEqual([['spec', 'version']])

  const newer = await publish(bucket, '@etlo/helpdesk', publication(spec({ version: '1.0.1' })))
  expect(newer.status).toBe(200)
  expect(json('connectors/index.json')).toMatchObject({
    connectors: [{ id: '@etlo/helpdesk', version: '1.0.1' }],
  })
  expect(json('connectors/@etlo/helpdesk/connector.json')).toMatchObject({ version: '1.0.1' })
})

test('every version published is kept under versions/, so an update can tell an edited copy from the version it was added from', async () => {
  const { bucket, json, keys } = memoryBucket()
  await publish(bucket, '@etlo/helpdesk', publication(spec()))
  await publish(bucket, '@etlo/helpdesk', publication(spec({ version: '1.0.1' })))

  expect(json('connectors/@etlo/helpdesk/versions/1.0.0/connector.json')).toEqual(spec())
  expect(json('connectors/@etlo/helpdesk/versions/1.0.1/connector.json')).toEqual(spec({ version: '1.0.1' }))

  await unpublish(bucket, '@etlo/helpdesk')
  expect(keys()).toEqual(['connectors/index.json'])
})

test('a spec that breaks a community rule, or is not the id published, is refused at the path of the problem', async () => {
  const { bucket, keys } = memoryBucket()
  const keyless = spec({ streams: [{ ...ticket, primaryKey: [] }] })
  const refused = await publish(bucket, '@etlo/helpdesk', publication(keyless))
  expect(refused.status).toBe(400)
  expect(await refusedAt(refused)).toEqual([['spec', 'streams', 0, 'primaryKey']])

  const other = await publish(bucket, '@etlo/other', publication(spec()))
  expect(await refusedAt(other)).toEqual([['spec', 'id']])
  expect((await publish(bucket, 'helpdesk', publication(spec()))).status).toBe(404)
  expect((await publish(bucket, '@etlo/helpdesk', 'not json')).status).toBe(400)
  expect(keys()).toEqual([])
})

test('a table renamed since the held version is refused until a major version notes the change', async () => {
  const { bucket, json } = memoryBucket()
  await publish(bucket, '@etlo/helpdesk', publication(spec()))
  const renamed = { ...ticket, name: 'issue', records: 'issues' }
  const issueTable = { issue: ticketTable.ticket }
  const quiet = await publish(
    bucket,
    '@etlo/helpdesk',
    publication(spec({ version: '1.1.0', streams: [renamed] }), issueTable),
  )
  expect(quiet.status).toBe(400)
  expect(await refusedAt(quiet)).toEqual([['tables', 'ticket']])
  expect(json('connectors/@etlo/helpdesk/tables.json')).toEqual({ version: '1.0.0', tables: ticketTable })

  const noted = spec({
    version: '2.0.0',
    streams: [renamed],
    changeNotes: [{ version: '2.0.0', note: 'ticket is now issue.' }],
  })
  expect((await publish(bucket, '@etlo/helpdesk', publication(noted, issueTable))).status).toBe(200)
  expect(json('connectors/@etlo/helpdesk/tables.json')).toEqual({ version: '2.0.0', tables: issueTable })
})

test('a missing or wrong token is refused without the token, or the right one, in the answer', async () => {
  const { bucket, keys } = memoryBucket()
  const wrong = await publish(bucket, '@etlo/helpdesk', publication(spec()), 'guess-1234')
  expect(wrong.status).toBe(401)
  const wrongText = await wrong.text()
  expect(wrongText).not.toContain(TOKEN)
  expect(wrongText).not.toContain('guess-1234')
  expect([...wrong.headers.values()].join(' ')).not.toContain(TOKEN)

  const missing = await handleCommunityRequest(
    new Request('https://community.test/connectors/@etlo/helpdesk', { method: 'DELETE' }),
    bucket,
    TOKEN,
  )
  expect(missing.status).toBe(401)
  expect(keys()).toEqual([])
})

test('a Worker without a token set refuses everything, so a misdeployment can never be written to', async () => {
  const { bucket } = memoryBucket()
  const request = new Request('https://community.test/connectors/@etlo/helpdesk', {
    method: 'PUT',
    headers: { authorization: 'Bearer ' },
    body: JSON.stringify(publication(spec())),
  })
  expect((await handleCommunityRequest(request, bucket, '')).status).toBe(503)
})

test("a removal deletes the connector's folder and its index entry, and nothing else", async () => {
  const { bucket, json, keys } = memoryBucket({ 'connectors/@etlo/helpdesk/notes.txt': 'kept by hand' })
  await publish(bucket, '@etlo/helpdesk', publication(spec()))
  await publish(bucket, '@etlo/crm', publication(spec({ id: 'crm', name: 'CRM', category: 'crm' })))

  const removed = await unpublish(bucket, '@etlo/helpdesk')
  expect(removed.status).toBe(200)
  expect(await removed.json()).toEqual({ id: '@etlo/helpdesk', removed: true })
  expect(keys()).toEqual([
    'connectors/@etlo/crm/community.json',
    'connectors/@etlo/crm/connector.json',
    'connectors/@etlo/crm/tables.json',
    'connectors/@etlo/crm/versions/1.0.0/connector.json',
    'connectors/@etlo/helpdesk/notes.txt',
    'connectors/index.json',
  ])
  expect(json('connectors/index.json')).toMatchObject({ connectors: [{ id: '@etlo/crm', version: '1.0.0' }] })

  expect((await unpublish(bucket, '@etlo/helpdesk')).status).toBe(404)
})

const INDEX = 'connectors/index.json'

function recordingWrites(bucket: CommunityBucket) {
  const writes: string[] = []
  const recording: CommunityBucket = {
    ...bucket,
    put: (key, value) => {
      writes.push(`put ${key}`)
      return bucket.put(key, value)
    },
    delete: (keys) => {
      writes.push(...keys.map((key) => `delete ${key}`))
      return bucket.delete(keys)
    },
  }
  return { bucket: recording, writes }
}

test('a publish writes the index last, so a reader never sees an entry whose files are not there yet', async () => {
  const { bucket, writes } = recordingWrites(memoryBucket().bucket)
  await publish(bucket, '@etlo/helpdesk', publication(spec()))
  expect(writes.length).toBeGreaterThan(1)
  expect(writes.indexOf(`put ${INDEX}`)).toBe(writes.length - 1)
})

test('a removal drops the index entry first, so a reader never sees an entry whose files are gone', async () => {
  const { bucket } = memoryBucket()
  await publish(bucket, '@etlo/helpdesk', publication(spec()))
  const recording = recordingWrites(bucket)
  await unpublish(recording.bucket, '@etlo/helpdesk')
  expect(recording.writes.length).toBeGreaterThan(1)
  expect(recording.writes.indexOf(`put ${INDEX}`)).toBe(0)
})

test('a request for anything but a connector is not found', async () => {
  const { bucket } = memoryBucket()
  const request = new Request('https://community.test/themes/dark', {
    method: 'PUT',
    headers: { authorization: `Bearer ${TOKEN}` },
    body: '{}',
  })
  expect((await handleCommunityRequest(request, bucket, TOKEN)).status).toBe(404)
})

const hashOf = (secret: string) => createHash('sha256').update(secret).digest('hex')

const claim = (bucket: CommunityBucket, handle: string, tokenHash: string) =>
  handleCommunityRequest(
    new Request('https://community.test/handles', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle, tokenHash }),
    }),
    bucket,
    TOKEN,
  )

test('claiming a handle lets its owner publish only under @handle/* and blocks others', async () => {
  const { bucket, json } = memoryBucket()
  const alexToken = 'etlo_pub_alex_secret_key_1234567890'
  const bobToken = 'etlo_pub_bob_secret_key_0987654321'

  const claimed = await claim(bucket, 'alex', hashOf(alexToken))
  expect(claimed.status).toBe(201)
  expect(await claimed.json()).toEqual({ handle: 'alex', claimed: true })
  expect(json('handles/alex.json')).toMatchObject({ handle: 'alex', tokenHash: hashOf(alexToken) })

  expect((await claim(bucket, 'alex', hashOf(bobToken))).status).toBe(409)
  expect((await claim(bucket, 'etlo', hashOf(bobToken))).status).toBe(400)
  expect((await claim(bucket, '../bad', hashOf(bobToken))).status).toBe(400)

  expect((await publish(bucket, '@alex/helpdesk', publication(spec()), alexToken)).status).toBe(200)
  expect((await publish(bucket, '@etlo/helpdesk', publication(spec()), alexToken)).status).toBe(401)
  expect(
    (await publish(bucket, '@alex/helpdesk', publication(spec({ version: '1.0.1' })), bobToken)).status,
  ).toBe(401)
  expect((await unpublish(bucket, '@alex/helpdesk', bobToken)).status).toBe(401)
  expect((await unpublish(bucket, '@alex/helpdesk', alexToken)).status).toBe(200)
})

const release = (bucket: CommunityBucket, handle: string, token: string) =>
  handleCommunityRequest(
    new Request(`https://community.test/handles/${handle}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${token}` },
    }),
    bucket,
    TOKEN,
  )

test('releasing a handle frees it when no connectors are live, and blocks takeover while connectors exist', async () => {
  const { bucket } = memoryBucket()
  const alexToken = 'etlo_pub_alex_secret_key_1234567890'
  const bobToken = 'etlo_pub_bob_secret_key_0987654321'

  expect((await claim(bucket, 'alex', hashOf(alexToken))).status).toBe(201)
  expect((await release(bucket, 'alex', bobToken)).status).toBe(401)

  expect((await publish(bucket, '@alex/helpdesk', publication(spec()), alexToken)).status).toBe(200)
  expect((await release(bucket, 'alex', alexToken)).status).toBe(409)

  expect((await unpublish(bucket, '@alex/helpdesk', alexToken)).status).toBe(200)
  expect((await release(bucket, 'alex', alexToken)).status).toBe(200)
  expect((await claim(bucket, 'alex', hashOf(bobToken))).status).toBe(201)
})

test('a maintainer can release a handle even while its connectors are live', async () => {
  const { bucket } = memoryBucket()
  const alexToken = 'etlo_pub_alex_secret_key_1234567890'

  expect((await claim(bucket, 'alex', hashOf(alexToken))).status).toBe(201)
  expect((await publish(bucket, '@alex/helpdesk', publication(spec()), alexToken)).status).toBe(200)
  expect((await release(bucket, 'alex', TOKEN)).status).toBe(200)
  expect((await release(bucket, 'alex', TOKEN)).status).toBe(404)
})
