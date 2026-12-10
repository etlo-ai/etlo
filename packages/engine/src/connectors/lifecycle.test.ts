import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cleanup, communityFixture, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'
import type { ProjectChanges } from '../workspace/project-change.ts'
import { memorySecrets } from '../testing/memory-secrets.ts'
import { testSecretsScope } from './host-binding.ts'

let api: ReturnType<typeof Bun.serve>
beforeAll(() => {
  api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => Response.json({ notes: [], issues: [] }),
  })
})
afterAll(() => api.stop(true))

afterEach(cleanup)

const stream = (name: string) => ({
  name,
  path: `/${name}`,
  records: name,
  primaryKey: ['id'],
  schema: { type: 'object', properties: { id: { type: 'integer' } } },
})

const notesSpec = () => ({
  id: 'notes',
  name: 'Notes',
  description: 'Notes',
  hosts: ['127.0.0.1'],
  baseUrl: `http://127.0.0.1:${api.port}`,
  config: [{ key: 'team', label: 'Team', type: 'string' }],
  auth: { type: 'none' },
  streams: [stream('notes')],
})

const trackerSpec = () => ({
  id: 'tracker',
  name: 'Tracker',
  version: '1.0.0',
  description: 'Issues from Tracker.',
  hosts: ['127.0.0.1'],
  baseUrl: `http://127.0.0.1:${api.port}`,
  config: [],
  auth: { type: 'none' },
  streams: [stream('issues')],
})

const helpdeskSpec = () => ({
  ...trackerSpec(),
  id: 'helpdesk',
  name: 'Helpdesk',
  version: '2.3.0',
  description: 'Tickets from Helpdesk.',
  streams: [stream('tickets')],
})

async function open() {
  const secrets = memorySecrets()
  const community = await communityFixture([helpdeskSpec()])
  const engine = await openTestEngine({
    allowPrivateNetwork: true,
    secrets,
    community: { baseUrl: community.url },
  })
  return { engine, secrets, community }
}

const titles = async (engine: Awaited<ReturnType<typeof open>>['engine']) =>
  (await engine.historyEntries(owner)).map((entry) => entry.title)

const secretField = (key: string) => ({ key, label: key, type: 'secret' })

const declaring = (...secretKeys: string[]) => ({
  ...notesSpec(),
  config: [...notesSpec().config, ...secretKeys.map(secretField)],
})

describe('saving a connector', () => {
  test('a spec with errors is answered with them, and leaves no history entry', async () => {
    const { engine } = await open()
    const before = await titles(engine)

    const saved = await engine.saveConnector(owner, {
      ...notesSpec(),
      id: 'demo',
    })

    expect(saved).toEqual({
      result: {
        saved: false,
        errors: ['"demo" is a built-in connector; pick another id'],
      },
      commit: null,
      head: null,
    })
    expect(await titles(engine)).toEqual(before)
    expect((await engine.connectorList(owner)).filter((c) => c.origin === 'project')).toEqual([])
  })

  test('a valid spec is written as one project change over its folder', async () => {
    const { engine } = await open()

    const saved = await engine.saveConnector(owner, notesSpec())

    expect(saved.result).toEqual({
      saved: true,
      id: 'notes',
      streams: [{ name: 'notes', columns: 1, syncMode: 'snapshot' }],
    })
    const [entry] = await engine.historyEntries(owner)
    expect(entry).toMatchObject({
      id: saved.commit,
      title: 'Saved connector Notes',
    })
    expect(saved.head).toBe(entry!.id)
    const changed = await engine.historyDiff(owner, entry!.id)
    expect(changed.map((file) => [file.path, file.change])).toEqual([
      ['connectors/notes/connector.json', 'added'],
    ])
    expect(await engine.connectorDetail(owner, 'notes')).toMatchObject({
      origin: 'project',
      name: 'Notes',
    })
  })

  test('a secret under a key the saved connector no longer declares is deleted, for each of its sources and its test; a key it still declares stays', async () => {
    const { engine, secrets } = await open()
    await engine.saveConnector(owner, declaring('token', 'password'))
    for (const id of ['first', 'second']) {
      await engine.createSource(owner, {
        id,
        name: id,
        connector: 'notes',
        config: { team: 'support', token: `${id}-t0ken`, password: `${id}-pa55` },
      })
      await engine.sync(owner, id)
    }
    await engine.saveConnectorTestSettings(owner, 'notes', {
      secrets: { token: 'test-t0ken', password: 'test-pa55' },
    })

    const saved = await engine.saveConnector(owner, declaring('api_token', 'password'))

    expect(saved).toMatchObject({ result: { saved: true } })
    const stored = async (scope: string) => ({
      token: await secrets.get(scope, 'token'),
      password: await secrets.get(scope, 'password'),
    })
    expect(await stored('first')).toEqual({ token: null, password: 'first-pa55' })
    expect(await stored('second')).toEqual({ token: null, password: 'second-pa55' })
    expect(await stored(testSecretsScope('notes'))).toEqual({ token: null, password: 'test-pa55' })
  })

  test("a save that drops a secret field while a source file can't be read writes nothing, so the save after it still deletes the secret", async () => {
    const { engine, secrets } = await open()
    await engine.saveConnector(owner, declaring('token'))
    await engine.createSource(owner, {
      id: 'first',
      name: 'first',
      connector: 'notes',
      config: { team: 'support', token: 'first-t0ken' },
    })
    await engine.sync(owner, 'first')
    const unparseable = join(workspaceOf(engine).root, 'sources', 'half-written.json')
    await writeFile(unparseable, '{')

    await expect(engine.saveConnector(owner, declaring('api_token'))).rejects.toThrow('JSON')
    await rm(unparseable)
    await engine.saveConnector(owner, declaring('api_token'))

    expect(await secrets.get('first', 'token')).toBeNull()
  })

  test("a save that drops no secret field goes through while a source file can't be read", async () => {
    const { engine } = await open()
    await engine.saveConnector(owner, declaring('token'))
    await writeFile(join(workspaceOf(engine).root, 'sources', 'half-written.json'), '{')

    const saved = await engine.saveConnector(owner, { ...declaring('token'), description: 'Notes, again' })

    expect(saved).toMatchObject({ result: { saved: true } })
  })

  test('saving shared parts without streams keeps existing streamTemplates as well as streams', async () => {
    const { engine } = await open()
    const initial = {
      ...notesSpec(),
      streams: [{ ...stream('workspace_table'), hidden: true }],
      streamTemplates: [
        {
          id: 'table',
          from: { type: 'stream', stream: 'workspace_table' },
          defaultSelected: false,
          name: '{{ item.name }}',
          sourceId: '{{ item.id }}',
          path: '/tables/{{ item.id }}',
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
        },
      ],
    }
    expect((await engine.saveConnector(owner, initial)).result).toMatchObject({ saved: true })

    const { streams: _streams, streamTemplates: _templates, ...shared } = initial
    const updated = await engine.saveConnector(owner, { ...shared, description: 'Updated notes.' })

    expect(updated.result).toMatchObject({ saved: true })
    const detail = await engine.connectorDetail(owner, 'notes')
    const savedSpec = detail.spec as { description?: string; streamTemplates?: unknown[] }
    expect(savedSpec.description).toBe('Updated notes.')
    expect(savedSpec.streamTemplates).toHaveLength(1)
  })

  test('a stream save over a connector file that changed since it was read is refused, and undoes nothing', async () => {
    const { engine } = await open()
    await engine.saveConnector(owner, notesSpec())
    const direct = engine['direct']
    const meanwhile: ProjectChanges = {
      make: async (change) => {
        await engine.saveConnectorStream(owner, 'notes', { stream: stream('comments'), scriptText: null })
        return direct.make(change)
      },
    }

    const saving = engine.saveConnectorStream(
      owner,
      'notes',
      { stream: stream('labels'), scriptText: null },
      { changes: meanwhile },
    )

    await expect(saving).rejects.toThrow('notes changed while this was saved; read it again and retry')
    const written = await workspaceOf(engine).connectorSpecs()
    const notes = written.find((connector) => connector.id === 'notes')?.spec as {
      streams: { name: string }[]
    }
    expect(notes.streams.map((written) => written.name)).toEqual(['notes', 'comments'])
  })
})

describe('adding from the community', () => {
  test('lands the connector, where it came from and the source in one change, which one Undo removes together', async () => {
    const { engine } = await open()

    const added = await engine.addFromCommunity(owner, '@etlo/helpdesk', { name: 'Tickets', config: {} })

    expect(added.result).toMatchObject({ id: 'tickets', name: 'Tickets', connector: 'helpdesk' })
    const [entry] = await engine.historyEntries(owner)
    expect(entry).toMatchObject({
      id: added.commit,
      title: 'Added source Tickets with connector Helpdesk from the community',
    })
    const changed = await engine.historyDiff(owner, entry!.id)
    const byPath = [...changed].sort((a, b) => a.path.localeCompare(b.path))
    expect(byPath.map((file) => [file.path, file.change])).toEqual([
      ['connectors/helpdesk/added-from.json', 'added'],
      ['connectors/helpdesk/connector.json', 'added'],
      ['sources/tickets.json', 'added'],
    ])
    expect(await engine.connectorDetail(owner, 'helpdesk')).toMatchObject({
      origin: 'project',
      name: 'Helpdesk',
      version: '2.3.0',
      addedFrom: { connector: '@etlo/helpdesk', version: '2.3.0', baseHash: expect.any(String) },
      editedFromCommunity: false,
      sources: ['tickets'],
      spec: helpdeskSpec(),
    })

    await engine.undo(owner, { id: entry!.id })

    expect((await engine.connectorList(owner)).map((c) => c.id)).not.toContain('helpdesk')
    await expect(engine.source(owner, 'tickets')).rejects.toThrow('Unknown source "tickets"')
  })

  test('the form’s reads and a test take a community connector before it is added; only the add writes', async () => {
    const { engine } = await open()
    const before = await titles(engine)

    expect(await engine.connectorDetail(owner, '@etlo/helpdesk')).toMatchObject({
      origin: 'community',
      id: '@etlo/helpdesk',
      name: 'Helpdesk',
      version: '2.3.0',
      hosts: ['127.0.0.1'],
      configFields: [],
      sources: [],
      addedFrom: null,
      streams: [{ name: 'tickets', syncMode: 'snapshot' }],
      spec: helpdeskSpec(),
      testSettings: { config: {}, credentials: {} },
    })
    expect(await engine.connectorIcon(owner, '@etlo/helpdesk')).toEqual({ svg: null })
    expect(await engine.sourceHosts(owner, { connector: '@etlo/helpdesk', config: {} })).toEqual({
      hosts: [{ host: '127.0.0.1', kind: 'fixed', name: '127.0.0.1' }],
      scriptHosts: [],
      posts: [],
    })
    const tested = await engine.testConnector(owner, '@etlo/helpdesk')
    expect(tested.status).toBe('tested')
    expect((await engine.connectorList(owner)).map((c) => c.id)).not.toContain('helpdesk')
    expect(await titles(engine)).toEqual(before)
    expect(await workspaceOf(engine).connectorSpecs()).toEqual([])
    await expect(engine.connectorDetail(owner, 'nope')).rejects.toThrow('Unknown connector "nope"')
  })

  test('coexists with a project connector or built-in of the same slug by picking an unused local id, while refusing duplicate copies of the same community connector', async () => {
    const community = await communityFixture([
      helpdeskSpec(),
      { ...helpdeskSpec(), id: 'demo', name: 'Community Demo' },
    ])
    const engine = await openTestEngine({ allowPrivateNetwork: true, community: { baseUrl: community.url } })
    await engine.saveConnector(owner, { ...helpdeskSpec(), name: 'Our helpdesk', version: '0.1.0' })

    const addedOwnCollision = await engine.addFromCommunity(owner, '@etlo/helpdesk', {
      name: 'Community Tickets',
      config: {},
    })
    expect(addedOwnCollision.result).toMatchObject({ connector: 'helpdesk_etlo' })
    expect(await engine.connectorDetail(owner, 'helpdesk')).toMatchObject({
      name: 'Our helpdesk',
      version: '0.1.0',
      addedFrom: null,
    })
    expect(await engine.connectorDetail(owner, 'helpdesk_etlo')).toMatchObject({
      name: 'Helpdesk',
      version: '2.3.0',
      addedFrom: { connector: '@etlo/helpdesk', version: '2.3.0' },
    })

    const addedBuiltinCollision = await engine.addFromCommunity(owner, '@etlo/demo', {
      name: 'Community Demo Source',
      config: {},
    })
    expect(addedBuiltinCollision.result).toMatchObject({ connector: 'demo_etlo' })

    await expect(
      engine.addFromCommunity(owner, '@etlo/helpdesk', { name: 'Second', config: {} }),
    ).rejects.toThrow(
      'Community connector "@etlo/helpdesk" is already in this project as "helpdesk_etlo"; add a source using "helpdesk_etlo" instead.',
    )
  })

  test('a copy an earlier version made, with customized-from.json beside it, still says where it came from', async () => {
    const { engine } = await open()
    const folder = join(workspaceOf(engine).root, 'connectors', 'helpdesk')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'connector.json'), JSON.stringify(helpdeskSpec()))
    await writeFile(
      join(folder, 'customized-from.json'),
      JSON.stringify({ connector: '@etlo/helpdesk', version: '2.0.0' }),
    )

    expect(await engine.connectorDetail(owner, 'helpdesk')).toMatchObject({
      origin: 'project',
      addedFrom: { connector: '@etlo/helpdesk', version: '2.0.0' },
    })
  })

  test('a source whose check fails leaves neither the source nor the connector in the project', async () => {
    const unreachable = { ...helpdeskSpec(), baseUrl: 'http://127.0.0.1:9' }
    const community = await communityFixture([unreachable])
    const engine = await openTestEngine({ allowPrivateNetwork: true, community: { baseUrl: community.url } })
    const before = await titles(engine)

    const refused = engine.addFromCommunity(owner, '@etlo/helpdesk', { name: 'Tickets', config: {} })

    await expect(refused).rejects.toThrow()
    expect(await titles(engine)).toEqual(before)
    expect(await workspaceOf(engine).connectorSpecs()).toEqual([])
    await expect(engine.source(owner, 'tickets')).rejects.toThrow('Unknown source "tickets"')
  })
})

describe('deleting a connector', () => {
  test('is refused while a source uses it, naming the sources', async () => {
    const { engine } = await open()
    await engine.saveConnector(owner, notesSpec())
    await engine.createSource(owner, {
      name: 'Team notes',
      connector: 'notes',
      config: {},
    })
    await engine.createSource(owner, {
      name: 'Other notes',
      connector: 'notes',
      config: {},
    })
    const before = await titles(engine)

    const refused = engine.deleteConnector(owner, 'notes')

    await expect(refused).rejects.toThrow('Remove the sources using it first: Other notes, Team notes')
    expect(await titles(engine)).toEqual(before)
    expect(await engine.connectorDetail(owner, 'notes')).toMatchObject({
      origin: 'project',
    })
  })

  test('removes its folder in one change, and its test settings and test secrets with it', async () => {
    const { engine, secrets } = await open()
    const token = { key: 'token', label: 'API token', type: 'secret' }
    await engine.saveConnector(owner, {
      ...notesSpec(),
      config: [...notesSpec().config, token],
    })
    await engine.saveConnectorTestSettings(owner, 'notes', {
      config: { team: 'support' },
      secrets: { token: 't0ken' },
    })
    expect(await secrets.get(testSecretsScope('notes'), 'token')).toBe('t0ken')

    const removed = await engine.deleteConnector(owner, 'notes')

    const [entry] = await engine.historyEntries(owner)
    expect(entry).toMatchObject({
      id: removed.commit,
      title: 'Removed connector notes',
    })
    const changed = await engine.historyDiff(owner, entry!.id)
    expect(changed.map((file) => [file.path, file.change])).toEqual([
      ['connectors/notes/connector.json', 'deleted'],
    ])
    await expect(engine.connectorDetail(owner, 'notes')).rejects.toThrow('Unknown connector "notes"')
    expect(await secrets.get(testSecretsScope('notes'), 'token')).toBeNull()
    await engine.saveConnector(owner, {
      ...notesSpec(),
      config: [...notesSpec().config, token],
    })
    const again = await engine.connectorDetail(owner, 'notes')
    expect(again.testSettings).toEqual({
      config: {},
      credentials: { token: false },
    })
  })
})
