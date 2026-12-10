import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { cleanup, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'

let api: ReturnType<typeof Bun.serve>
beforeAll(() => {
  api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/a') return Response.json([{ id: 1 }, { id: 2 }])
      if (url.pathname === '/b') return Response.json([{ id: 10 }])
      return new Response('not found', { status: 404 })
    },
  })
})
afterAll(() => api.stop(true))
afterEach(cleanup)

const stream = (name: string) => ({
  name,
  path: `/${name}`,
  primaryKey: ['id'],
  schema: { type: 'object', properties: { id: { type: 'integer' } } },
})

async function pairEngine() {
  const engine = await openTestEngine({ allowPrivateNetwork: true })
  const saved = await engine.saveConnector(owner, {
    id: 'pair',
    name: 'Pair',
    hosts: ['127.0.0.1'],
    baseUrl: `http://127.0.0.1:${api.port}`,
    auth: { type: 'none' },
    streams: [stream('a'), stream('b')],
  })
  expect(saved.result.saved).toBe(true)
  return engine
}

async function tablesOf(engine: Awaited<ReturnType<typeof pairEngine>>, id: string) {
  const statuses = await engine.sourceStatuses(owner)
  const source = statuses.find((status) => status.id === id)
  return source?.tables.map((table) => table.name).sort() ?? []
}

test('a source added with a stream off syncs only the others, and its settings say which is off', async () => {
  const engine = await pairEngine()
  const input = {
    id: 'pair',
    name: 'Pair',
    connector: 'pair',
    config: {},
    streams: { b: { enabled: false } },
  }
  await engine.createSource(owner, input)
  expect((await workspaceOf(engine).source('pair'))?.streams).toEqual({ b: { enabled: false } })

  expect((await engine.sync(owner, 'pair')).status).toBe('succeeded')
  expect(await tablesOf(engine, 'pair')).toEqual(['pair.a'])

  const settings = await engine.sourceSettings(owner, 'pair')
  expect(settings.streams).toMatchObject([
    { name: 'a', enabled: true },
    { name: 'b', enabled: false },
  ])
})

test('a stream the connector has not, or turning every stream off, is refused and nothing is saved', async () => {
  const engine = await pairEngine()
  const add = (streams: Record<string, { enabled: boolean }>) =>
    engine.createSource(owner, { name: 'Pair', connector: 'pair', config: {}, streams })
  await expect(add({ c: { enabled: false } })).rejects.toThrow('Pair has no stream "c". Its streams: a, b')
  await expect(add({ a: { enabled: false }, b: { enabled: false } })).rejects.toThrow(
    'Turn on at least one stream of Pair.',
  )
  expect(await workspaceOf(engine).source('pair')).toBeUndefined()
})

test('an edit changes only the streams named, keeps a mode the file holds, and leaves no empty settings', async () => {
  const engine = await pairEngine()
  await engine.createSource(owner, { id: 'pair', name: 'Pair', connector: 'pair', config: {} })
  await engine.sync(owner, 'pair')
  const workspace = workspaceOf(engine)
  const saved = (await workspace.source('pair'))!
  await workspace.saveSource({ ...saved, streams: { a: { mode: 'overwrite' } } })

  const edit = (streams: Record<string, { enabled: boolean }>) =>
    engine.editSource(owner, 'pair', { config: {}, streams })
  await edit({ b: { enabled: false } })
  expect((await workspace.source('pair'))?.streams).toEqual({
    a: { mode: 'overwrite' },
    b: { enabled: false },
  })
  await expect(edit({ a: { enabled: false } })).rejects.toThrow('Turn on at least one stream of Pair.')
  await edit({ b: { enabled: true }, a: { enabled: false } })
  expect((await workspace.source('pair'))?.streams).toEqual({ a: { mode: 'overwrite', enabled: false } })
  await edit({ a: { enabled: true } })
  expect((await workspace.source('pair'))?.streams).toEqual({ a: { mode: 'overwrite' } })
  await expect(edit({ c: { enabled: true } })).rejects.toThrow('Pair has no stream "c". Its streams: a, b')

  await workspace.saveSource({ ...saved, streams: { b: { enabled: false } } })
  await edit({ b: { enabled: true } })
  expect(await workspace.source('pair')).not.toHaveProperty('streams')
})

test("an edit of the settings alone keeps the streams as they are, and a turned-off stream's table stays", async () => {
  const engine = await pairEngine()
  await engine.createSource(owner, { id: 'pair', name: 'Pair', connector: 'pair', config: {} })
  expect((await engine.sync(owner, 'pair')).status).toBe('succeeded')
  await engine.editSource(owner, 'pair', { config: {}, streams: { b: { enabled: false } } })
  await engine.editSource(owner, 'pair', { config: {} })
  expect((await workspaceOf(engine).source('pair'))?.streams).toEqual({ b: { enabled: false } })

  expect((await engine.sync(owner, 'pair')).status).toBe('succeeded')
  expect(await tablesOf(engine, 'pair')).toEqual(['pair.a', 'pair.b'])
})

test('a built-in connector, whose streams only a session knows, offers no choice', async () => {
  const engine = await openTestEngine({ blank: false })
  const input = { name: 'Demo 2', connector: 'demo', config: {}, streams: { deal: { enabled: false } } }
  await expect(engine.createSource(owner, input)).rejects.toThrow(
    'Demo CRM has no stream list to choose from; every stream of it syncs.',
  )
  expect((await engine.sourceSettings(owner, 'demo')).streams).toBeNull()
})

test('a newly created source defaults to deletes remove, accepts per-stream deletes mark, and preserves it across edits', async () => {
  const engine = await pairEngine()
  await engine.createSource(owner, {
    id: 'pair',
    name: 'Pair',
    connector: 'pair',
    config: {},
    streams: { a: { deletes: 'mark' } },
  })
  const saved = await workspaceOf(engine).source('pair')
  expect(saved?.deletes).toBe('remove')
  expect(saved?.streams).toEqual({ a: { deletes: 'mark' } })

  await engine.editSource(owner, 'pair', { config: {}, streams: { b: { enabled: false } } })
  expect((await workspaceOf(engine).source('pair'))?.streams).toEqual({
    a: { deletes: 'mark' },
    b: { enabled: false },
  })

  await engine.editSource(owner, 'pair', { config: {}, streams: { a: { enabled: true } } })
  expect((await workspaceOf(engine).source('pair'))?.streams).toEqual({
    a: { deletes: 'mark' },
    b: { enabled: false },
  })
})
