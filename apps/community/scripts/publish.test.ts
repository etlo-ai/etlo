import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handleCommunityRequest } from '@etlo/connector-sdk/community-handler'
import { memoryBucket } from '@etlo/connector-sdk/testing/memory-bucket'

const TOKEN = 'maintainer-token-9f8e7d'

let held = memoryBucket()
let puts: string[] = []
let server: ReturnType<typeof Bun.serve>
beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      if (request.method !== 'GET') {
        puts.push(new URL(request.url).pathname)
        return handleCommunityRequest(request, held.bucket, TOKEN)
      }
      const object = await held.bucket.get(new URL(request.url).pathname.slice(1))
      if (!object) return new Response('Not found', { status: 404 })
      return new Response(await object.text(), { headers: { 'content-type': 'application/json' } })
    },
  })
})
afterAll(() => server.stop(true))
afterEach(() => {
  held = memoryBucket()
  puts = []
})

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function run(script: 'publish' | 'unpublish', args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn(['bun', join(import.meta.dir, `${script}.ts`), ...args], {
    env: {
      ...process.env,
      ETLO_COMMUNITY_URL: `http://127.0.0.1:${server.port}`,
      ETLO_COMMUNITY_BUCKET_URL: `http://127.0.0.1:${server.port}`,
      ETLO_COMMUNITY_TOKEN: TOKEN,
      ...env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, code }
}

const helpdesk = {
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
  streams: [
    {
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
    },
  ],
}
const record = { sourceMaterial: [{ type: 'docs', url: 'https://helpdesk.test/docs' }] }
const tables = { version: '1.0.0', tables: { ticket: { id: 'BIGINT', updated_at: 'TIMESTAMP' } } }

async function connectorFolder(connectors: { spec: { id: string }; record?: unknown; tables?: unknown }[]) {
  const dir = await mkdtemp(join(tmpdir(), 'etlo-connectors-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  for (const connector of connectors) {
    await mkdir(join(dir, connector.spec.id))
    await writeFile(join(dir, connector.spec.id, 'connector.json'), JSON.stringify(connector.spec))
    await writeFile(
      join(dir, connector.spec.id, 'community.json'),
      JSON.stringify(connector.record ?? record),
    )
    await writeFile(join(dir, connector.spec.id, 'tables.json'), JSON.stringify(connector.tables ?? tables))
  }
  return dir
}

test('`publish <id>` sends the folder to the community, and the index lists it', async () => {
  const dir = await connectorFolder([{ spec: helpdesk }])
  const published = await run('publish', ['helpdesk', '--connectors', dir])
  expect(published.stderr).toBe('')
  expect(published.code).toBe(0)
  expect(published.stdout).toContain('Published @etlo/helpdesk 1.0.0')
  expect(held.json('connectors/index.json')).toMatchObject({
    connectors: [{ id: '@etlo/helpdesk', version: '1.0.0' }],
  })
  expect(held.json('connectors/@etlo/helpdesk/connector.json')).toEqual(helpdesk)
})

test('a folder with a build script and a mock sends only the spec, the record and the snapshot; the checked entry travels in the record', async () => {
  const checked = { against: 'real', date: '2026-11-02', empty: ['payout'] }
  const dir = await connectorFolder([{ spec: helpdesk, record: { ...record, checked } }])
  await writeFile(join(dir, 'helpdesk', 'build.ts'), 'export {}\n')
  await writeFile(join(dir, 'helpdesk', 'mock.ts'), 'export function mock() {}\n')

  const published = await run('publish', ['@alice/helpdesk', '--connectors', dir])

  expect(published.code).toBe(0)
  expect(held.keys().sort()).toEqual([
    'connectors/@alice/helpdesk/community.json',
    'connectors/@alice/helpdesk/connector.json',
    'connectors/@alice/helpdesk/tables.json',
    'connectors/@alice/helpdesk/versions/1.0.0/connector.json',
    'connectors/index.json',
  ])
  expect(held.json('connectors/@alice/helpdesk/community.json')).toEqual({ ...record, checked })
})

test('`publish --all --connectors <dir>` publishes every connector folder into the index', async () => {
  const crm = { ...helpdesk, id: 'crm', name: 'CRM' }
  const dir = await connectorFolder([{ spec: helpdesk }, { spec: crm }])
  const published = await run('publish', ['--all', '--connectors', dir])
  expect(published.stderr).toBe('')
  expect(published.code).toBe(0)
  const index = held.json('connectors/index.json') as { connectors: { id: string }[] }
  expect(index.connectors.map((entry) => entry.id).sort()).toEqual(['@etlo/crm', '@etlo/helpdesk'])
  expect(index.connectors).toContainEqual(expect.objectContaining({ id: '@etlo/crm', name: 'CRM' }))
  for (const id of ['@etlo/crm', '@etlo/helpdesk']) {
    expect(held.keys()).toContain(`connectors/${id}/tables.json`)
  }
})

test('a connector the checks refuse is not sent, and the refusal names the path', async () => {
  const keyless = { ...helpdesk, streams: [{ ...helpdesk.streams[0], primaryKey: [] }] }
  const dir = await connectorFolder([{ spec: keyless }])
  const refused = await run('publish', ['helpdesk', '--connectors', dir])
  expect(refused.code).toBe(1)
  expect(refused.stderr).toContain(
    '@etlo/helpdesk: spec.streams.0.primaryKey: connector.json: streams.ticket: ',
  )
  expect(held.keys()).toEqual([])
})

test('the checks run here against what the bucket holds: a version not greater is refused before anything is sent', async () => {
  const dir = await connectorFolder([{ spec: helpdesk }])
  expect((await run('publish', ['helpdesk', '--connectors', dir])).code).toBe(0)
  puts = []

  const again = await run('publish', ['helpdesk', '--connectors', dir])

  expect(again.code).toBe(1)
  expect(again.stderr).toContain(
    '@etlo/helpdesk: spec.version: connector.json: version 1.0.0 is not greater than the 1.0.0',
  )
  expect(puts).toEqual([])
})

test('without the bucket URL the command says so and publishes with nothing held, leaving the version rule to the Worker', async () => {
  const dir = await connectorFolder([{ spec: helpdesk }])

  const published = await run('publish', ['helpdesk', '--connectors', dir], {
    ETLO_COMMUNITY_BUCKET_URL: '',
  })

  expect(published.code).toBe(0)
  expect(published.stderr).toContain('ETLO_COMMUNITY_BUCKET_URL')
  expect(published.stdout).toContain('Published @etlo/helpdesk 1.0.0')
})

test("the Worker's refusal is printed with its path, and `--all` goes on to the next connector", async () => {
  const dir = await connectorFolder([{ spec: helpdesk }, { spec: { ...helpdesk, id: 'crm', name: 'CRM' } }])
  expect((await run('publish', ['helpdesk', '--connectors', dir])).code).toBe(0)
  const again = await run('publish', ['--all', '--connectors', dir], { ETLO_COMMUNITY_BUCKET_URL: '' })
  expect(again.code).toBe(1)
  expect(again.stderr).toContain(
    '@etlo/helpdesk: spec.version: connector.json: version 1.0.0 is not greater than the 1.0.0',
  )
  expect(again.stdout).toContain('Published @etlo/crm 1.0.0')
  expect(again.stderr).not.toContain(TOKEN)
})

test('`unpublish <id>` removes the connector and its index entry', async () => {
  const dir = await connectorFolder([{ spec: helpdesk }])
  await run('publish', ['helpdesk', '--connectors', dir])
  const removed = await run('unpublish', ['@etlo/helpdesk'])
  expect(removed.code).toBe(0)
  expect(removed.stdout).toContain('Removed @etlo/helpdesk')
  expect(held.keys()).toEqual(['connectors/index.json'])
  expect(held.json('connectors/index.json')).toEqual({ connectors: [] })
})

test('without the Worker URL and token in the environment, the commands say which variables to set', async () => {
  const dir = await connectorFolder([{ spec: helpdesk }])
  const unset = await run('publish', ['helpdesk', '--connectors', dir], { ETLO_COMMUNITY_TOKEN: '' })
  expect(unset.code).toBe(2)
  expect(unset.stderr).toContain('ETLO_COMMUNITY_TOKEN')
  expect(held.keys()).toEqual([])
})
