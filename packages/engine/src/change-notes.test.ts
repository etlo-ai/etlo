import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { cleanup, openTestEngine, owner } from './testing/harness.ts'
import type { EngineEvent } from './shared/types.ts'

const ISSUES = [
  { id: 'a1', title: 'First', updated_at: '2026-10-01T00:00:00Z' },
  { id: 'a2', title: 'Second', updated_at: '2026-10-02T00:00:00Z' },
]

let api: ReturnType<typeof Bun.serve>
let apiRefuses = false
beforeAll(() => {
  api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      if (apiRefuses) return new Response('no', { status: 401 })
      if (request.headers.get('authorization') !== 'Bearer k3y') return new Response('no', { status: 401 })
      return Response.json({ issues: ISSUES })
    },
  })
})
afterAll(() => api.stop(true))

afterEach(() => {
  apiRefuses = false
  return cleanup()
})

const trackerSpec = (version: string, changeNotes?: { version: string; note: string }[]) => ({
  id: 'tracker',
  name: 'Tracker',
  version,
  description: 'Issues from Tracker.',
  hosts: ['127.0.0.1'],
  baseUrl: `http://127.0.0.1:${api.port}`,
  config: [{ key: 'api_key', label: 'API key', type: 'secret', required: true }],
  auth: { type: 'bearer', token: '{{ secrets.api_key }}' },
  ...(changeNotes ? { changeNotes } : {}),
  streams: [
    {
      name: 'issue',
      path: '/issues',
      records: 'issues',
      primaryKey: ['id'],
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          updated_at: { type: 'string', format: 'date-time' },
        },
      },
    },
  ],
})

async function trackerSource(version: string) {
  const engine = await openTestEngine({ allowPrivateNetwork: true })
  expect((await engine.saveConnector(owner, trackerSpec(version))).result).toMatchObject({ saved: true })
  const { result: source } = await engine.createSource(owner, {
    name: 'Issues',
    connector: 'tracker',
    config: { api_key: 'k3y' },
  })
  expect(await engine.sync(owner, source.id)).toMatchObject({ status: 'succeeded', records: 2 })
  const status = async () => (await engine.sourceStatuses(owner)).find((s) => s.id === source.id)
  return { engine, source, status }
}

test('a source records the connector version it synced with, and the next one once a sync of it succeeds', async () => {
  const { engine, source, status } = await trackerSource('1.0.0')
  expect(await status()).toMatchObject({
    connector: 'tracker',
    connectorOrigin: 'project',
    syncedWith: { connector: 'tracker', version: '1.0.0' },
  })

  await engine.saveConnector(owner, trackerSpec('1.1.0'))

  expect((await status())?.syncedWith).toEqual({ connector: 'tracker', version: '1.0.0' })
  expect(await engine.sync(owner, source.id)).toMatchObject({ status: 'succeeded' })
  expect((await status())?.syncedWith).toEqual({ connector: 'tracker', version: '1.1.0' })
})

test("the first sync after a connector's major version changed shows its change notes, once", async () => {
  const { engine, source, status } = await trackerSource('1.2.0')
  expect((await status())?.lastRun?.changeNotes).toBeUndefined()

  const changeNotes = [
    { version: '2.0.0', note: 'issue.title is now issue.name.' },
    { version: '3.0.0', note: 'The issue_label table is no longer synced.' },
    { version: '4.0.0', note: 'Not released yet.' },
  ]
  await engine.saveConnector(owner, trackerSpec('3.1.0', changeNotes))
  const events: EngineEvent[] = []
  engine.subscribe(owner, (event) => events.push(event))
  await engine.sync(owner, source.id)

  const notesUpToTheNewMajor = changeNotes.slice(0, 2)
  expect((await status())?.lastRun?.changeNotes).toEqual(notesUpToTheNewMajor)
  expect(events).toContainEqual(
    expect.objectContaining({ type: 'sync', status: 'succeeded', changeNotes: notesUpToTheNewMajor }),
  )

  await engine.sync(owner, source.id)
  expect((await status())?.lastRun?.changeNotes).toBeUndefined()
})

test('a change note keeps showing until a sync of the new major version succeeds', async () => {
  const { engine, source, status } = await trackerSource('1.0.0')
  const changeNotes = [{ version: '2.0.0', note: 'issue.title is now issue.name.' }]
  await engine.saveConnector(owner, trackerSpec('2.0.0', changeNotes))

  apiRefuses = true
  expect(await engine.sync(owner, source.id)).toMatchObject({ status: 'failed' })
  expect((await status())?.lastRun).toMatchObject({ status: 'failed', changeNotes })

  apiRefuses = false
  expect(await engine.sync(owner, source.id)).toMatchObject({ status: 'succeeded' })
  expect((await status())?.lastRun).toMatchObject({ status: 'succeeded', changeNotes })

  await engine.sync(owner, source.id)
  expect((await status())?.lastRun?.changeNotes).toBeUndefined()
})

test("a failed sync's report names the connector version that failed, though the source counts as synced with the one before", async () => {
  const { engine, source, status } = await trackerSource('1.0.0')
  await engine.saveConnector(owner, trackerSpec('2.0.0'))

  apiRefuses = true
  expect(await engine.sync(owner, source.id)).toMatchObject({ status: 'failed' })
  expect((await status())?.syncedWith).toEqual({ connector: 'tracker', version: '1.0.0' })
  const report = await engine.syncReport(owner, source.id, { appVersion: '0.1.0' })
  expect(report).toContain('Connector: tracker 2.0.0')
})
