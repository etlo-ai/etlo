import { afterEach, describe, expect, test } from 'bun:test'
import { readFile, readdir, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { Engine } from '../engine.ts'
import { keyApi, localServer } from '../security/fixtures.ts'
import {
  cleanup,
  duckdbOf,
  openTestEngine,
  owner,
  saveSourceSecrets,
  workspaceOf,
  type TestEngineOptions,
} from '../testing/harness.ts'

afterEach(cleanup)

const ITEMS = [
  { id: 1, name: 'Bolt', updated: '2026-01-01T00:00:00.000Z' },
  { id: 2, name: 'Bear', updated: '2026-01-02T00:00:00.000Z' },
  { id: 3, name: 'Island', updated: '2026-01-03T00:00:00.000Z' },
]

function itemsApi(items = ITEMS) {
  const paths: string[] = []
  const reached = Promise.withResolvers<void>()
  const server = localServer((request) => {
    const url = new URL(request.url)
    paths.push(`${url.pathname}${url.search}`)
    reached.resolve()
    if (url.pathname === '/tags') return Response.json({ data: [{ id: 'red' }, { id: 'blue' }] })
    const page = Number(url.searchParams.get('page') ?? '1')
    const since = Date.parse(url.searchParams.get('since') ?? '1970-01-01T00:00:00Z')
    const found = items.filter((item) => Date.parse(item.updated) > since)
    return Response.json({ data: found.slice((page - 1) * 2, page * 2), more: page * 2 < found.length })
  })
  return { base: `http://127.0.0.1:${server.port}`, paths, reached: reached.promise }
}

const PAGING_SCRIPT = `
export default async function* read({ request, cursor }) {
  for (let page = 1; ; page++) {
    const params = cursor === null ? { page } : { page, since: cursor }
    const { body } = await request('GET', '/items', { params })
    yield body
    if (!body.more) return
  }
}
`

const itemStream = {
  name: 'item',
  script: 'item.js',
  records: 'data',
  primaryKey: ['id'],
  incremental: { cursorField: 'updated' },
  schema: {
    type: 'object',
    properties: {
      id: { type: 'integer' },
      name: { type: 'string' },
      updated: { type: 'string', format: 'date-time' },
    },
  },
}

const tagStream = {
  name: 'tag',
  path: '/tags',
  records: 'data',
  primaryKey: ['id'],
  schema: { type: 'object', properties: { id: { type: 'string' } } },
}

const specOf = (base: string, streams: unknown[] = [itemStream]) => ({
  id: 'items',
  name: 'Items',
  hosts: ['127.0.0.1'],
  baseUrl: base,
  streams,
})

async function withScriptedConnector(
  spec: unknown,
  scripts: Record<string, string>,
  limits: TestEngineOptions['limits'] = {},
) {
  const engine = await openTestEngine({
    allowPrivateNetwork: true,
    limits,
    subprocess: limits.graceMs !== undefined || limits.stallAfterMs !== undefined,
  })
  const workspace = workspaceOf(engine)
  await workspace.saveConnectorSpec('items', spec)
  await workspace.saveConnectorScripts('items', scripts)
  await workspace.saveSource({ id: 'shop', name: 'Shop', connector: 'items', config: {} })
  return engine
}

const rows = (engine: Engine, sql: string) => duckdbOf(engine).rows(sql)

async function streamErrors(engine: Engine) {
  const [run] = await engine.syncHistory(owner, 'shop', 1)
  return Object.fromEntries((run?.streams ?? []).map((stream) => [stream.stream, stream.error ?? null]))
}

describe('a project connector with a stream script', () => {
  test('syncs the rows its script reads, and a second sync reads only what is new', async () => {
    const api = itemsApi()
    const engine = await withScriptedConnector(specOf(api.base), { 'item.js': PAGING_SCRIPT })

    expect(await engine.sync(owner, 'shop')).toMatchObject({ status: 'succeeded', records: 3 })
    expect(await rows(engine, 'select id, name from shop.item order by id')).toEqual([
      { id: 1, name: 'Bolt' },
      { id: 2, name: 'Bear' },
      { id: 3, name: 'Island' },
    ])
    expect(api.paths).toEqual(['/items?page=1', '/items?page=2'])

    api.paths.length = 0
    expect(await engine.sync(owner, 'shop')).toMatchObject({ status: 'succeeded', records: 0 })
    expect(api.paths).toEqual([`/items?page=1&since=${encodeURIComponent('2026-01-03T00:00:00.000000Z')}`])
  })
})

describe("a connector's stream summaries", () => {
  test('name the script file of each stream that runs one', async () => {
    const api = itemsApi()
    const engine = await withScriptedConnector(specOf(api.base, [itemStream, tagStream]), {
      'item.js': PAGING_SCRIPT,
    })

    const [listed] = (await engine.connectorList(owner)).filter((connector) => connector.id === 'items')

    expect(listed?.streams).toMatchObject([
      { name: 'item', script: 'item.js', problems: [] },
      { name: 'tag', script: null, problems: [] },
    ])
  })

  test('of a stream named like an Object member, its script missing, list it with its own problem', async () => {
    const api = itemsApi()
    const named = { ...itemStream, name: 'constructor', script: 'constructor.js' }
    const engine = await withScriptedConnector(specOf(api.base, [named, tagStream]), {})

    const [listed] = (await engine.connectorList(owner)).filter((connector) => connector.id === 'items')

    expect(listed?.streams).toMatchObject([
      { name: 'constructor', problems: [expect.stringContaining('there is no constructor.js')] },
      { name: 'tag', problems: [] },
    ])
  })
})

describe('a hand-edited stream script', () => {
  test('is used by the next sync', async () => {
    const api = itemsApi()
    const engine = await withScriptedConnector(specOf(api.base), { 'item.js': PAGING_SCRIPT })
    await engine.sync(owner, 'shop')

    await workspaceOf(engine).saveConnectorScripts('items', {
      'item.js': PAGING_SCRIPT.replace('{ page }', "{ page, edited: 'yes' }"),
    })
    await rows(engine, 'delete from _sync.stream_state')
    api.paths.length = 0

    expect(await engine.sync(owner, 'shop')).toMatchObject({ status: 'succeeded', records: 3 })
    expect(api.paths).toEqual(['/items?page=1&edited=yes', '/items?page=2&edited=yes'])
  })

  test("that breaks the interface fails its own stream with the check's message, and the other streams sync", async () => {
    const api = itemsApi()
    const broken =
      'export default async function* read() {\n  yield await fetch("https://elsewhere.example")\n}\n'
    const engine = await withScriptedConnector(specOf(api.base, [itemStream, tagStream]), {
      'item.js': broken,
    })
    const message =
      'streams.item: item.js names fetch on line 2; a script sends requests with request, waits with wait and ' +
      'logs with log, all handed to it in its argument, and uses no fetch, import, require, process or Bun'

    const outcome = await engine.sync(owner, 'shop')

    expect(outcome).toMatchObject({ status: 'partial', records: 2 })
    expect(await streamErrors(engine)).toEqual({ item: message, tag: null })
    expect(await rows(engine, 'select id from shop.tag order by id')).toEqual([{ id: 'blue' }, { id: 'red' }])
    expect(api.paths).toEqual(['/tags'])
    const [listed] = (await engine.connectorList(owner)).filter((connector) => connector.id === 'items')
    expect(listed).toMatchObject({
      errors: [],
      streams: [
        { name: 'item', problems: [message] },
        { name: 'tag', problems: [] },
      ],
    })
  })

  test('naming a file that is not there fails its stream saying so', async () => {
    const api = itemsApi()
    const engine = await withScriptedConnector(specOf(api.base, [itemStream, tagStream]), {})

    expect(await engine.sync(owner, 'shop')).toMatchObject({ status: 'partial', records: 2 })
    expect(await streamErrors(engine)).toEqual({
      item:
        "streams.item: there is no item.js beside connector.json; write the stream's script there, or name the " +
        'file it is in',
      tag: null,
    })
  })
})

describe("a connector's check", () => {
  test('passes over a script stream, so a source of a connector whose first stream runs a script is created', async () => {
    const api = itemsApi()
    const engine = await withScriptedConnector(specOf(api.base, [itemStream, tagStream]), {
      'item.js': PAGING_SCRIPT,
    })

    const created = await engine.createSource(owner, { name: 'Store', connector: 'items', config: {} })

    expect(created.result).toMatchObject({ connector: 'items' })
    expect(api.paths).toEqual(['/tags'])
  })
})

describe('a script that fails', () => {
  test('fails only its own stream, with what went wrong and on which line, and the run ends partial', async () => {
    const api = itemsApi()
    const throwing = [
      'export default async function* read({ request }) {',
      "  const { body } = await request('GET', '/items', { params: { page: 1 } })",
      '  yield body',
      "  throw new Error('the export never finished')",
      '}',
    ].join('\n')
    const engine = await withScriptedConnector(specOf(api.base, [itemStream, tagStream]), {
      'item.js': throwing,
    })

    const outcome = await engine.sync(owner, 'shop')

    expect(outcome).toMatchObject({ status: 'partial' })
    expect(await streamErrors(engine)).toEqual({
      item: 'streams.item: item.js:4: the export never finished',
      tag: null,
    })
    expect(await rows(engine, 'select id from shop.tag order by id')).toEqual([{ id: 'blue' }, { id: 'red' }])
  })
})

describe('Fix with agent on a failing script stream', () => {
  test("opens with the script's text, with saved secrets masked in it", async () => {
    const secret = 'SUPERSECRETKEY123'
    const { spec } = keyApi(secret)
    const { path: _path, ...declared } = spec().streams[0]!
    const engine = await openTestEngine({ allowPrivateNetwork: true, blank: true })
    const workspace = workspaceOf(engine)
    await workspace.saveConnectorSpec('keyed', { ...spec(), streams: [{ ...declared, script: 'items.js' }] })
    const script = [
      'export default async function* read({ request }) {',
      `  const pasted = '${secret}'`,
      "  yield (await request('GET', '/items')).body",
      "  throw new Error('the export never finished')",
      '}',
    ].join('\n')
    await workspace.saveConnectorScripts('keyed', { 'items.js': script })
    await workspace.saveSource({ id: 'keyed', name: 'Keyed', connector: 'keyed', config: {} })
    await saveSourceSecrets(engine, 'keyed', { key: secret })
    expect(await engine.sync(owner, 'keyed')).toMatchObject({ status: 'failed' })

    const { message } = await engine.repairRequest(owner, 'keyed', 'items')

    expect(message).toContain('the export never finished')
    expect(message).toContain(`The stream runs the script items.js, beside the connector's spec:`)
    expect(message).toContain(script.replace(secret, '***'))
    expect(message).not.toContain(secret)
  })
})

const STALL_AFTER_MS = 250

describe('a script that waits', () => {
  test('reads as waiting, not as a stall', async () => {
    const api = itemsApi()
    const waiting = [
      'export default async function* read({ request, wait }) {',
      "  yield (await request('GET', '/items', { params: { page: 1 } })).body",
      `  await wait(${STALL_AFTER_MS * 2})`,
      "  yield (await request('GET', '/items', { params: { page: 2 } })).body",
      '}',
    ].join('\n')
    const limits = { stallAfterMs: STALL_AFTER_MS, checkEveryMs: 20 }
    const engine = await withScriptedConnector(specOf(api.base), { 'item.js': waiting }, limits)

    expect(await engine.sync(owner, 'shop')).toMatchObject({ status: 'succeeded', records: 3 })
  }, 15_000)
})

describe('stopping a sync', () => {
  const STUCK_SCRIPT = [
    'export default async function* read({ request }) {',
    "  yield (await request('GET', '/items', { params: { page: 1 } })).body",
    '  for (;;) {}',
    '}',
  ].join('\n')

  test('stops a script stuck in a loop within the grace period', async () => {
    const api = itemsApi()
    const graceMs = 300
    const engine = await withScriptedConnector(specOf(api.base), { 'item.js': STUCK_SCRIPT }, { graceMs })
    const run = engine.sync(owner, 'shop')
    await api.reached

    const started = performance.now()
    const stopped = await engine.stopSync(owner, 'shop')

    expect(performance.now() - started).toBeLessThan(graceMs + 1000)
    expect(stopped).toMatchObject({ status: 'stopped' })
    expect(await run).toEqual(stopped!)
  })

  test('ends a download whose body the file host holds open within the grace period', async () => {
    const reached = Promise.withResolvers<void>()
    const server = localServer(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"id": 1}\n'))
              reached.resolve()
            },
          }),
        ),
    )
    const download = {
      name: 'card',
      path: '/cards.jsonl',
      file: { format: 'jsonl' },
      primaryKey: ['id'],
      schema: { type: 'object', properties: { id: { type: 'integer' } } },
    }
    const graceMs = 300
    const spec = specOf(`http://127.0.0.1:${server.port}`, [download])
    const engine = await withScriptedConnector(spec, {}, { graceMs })
    const run = engine.sync(owner, 'shop')
    await reached.promise

    const started = performance.now()
    const stopped = await engine.stopSync(owner, 'shop')

    expect(performance.now() - started).toBeLessThan(graceMs + 1000)
    expect(stopped).toMatchObject({ status: 'stopped' })
    expect(await run).toEqual(stopped!)
  })
})

describe('saving a connector that has a stream script', () => {
  test('checks the script beside it: one that passes is kept, one that fails the check is refused', async () => {
    const api = itemsApi()
    const engine = await withScriptedConnector(specOf(api.base), { 'item.js': PAGING_SCRIPT })

    const saved = await engine.saveConnector(owner, specOf(api.base, [itemStream, tagStream]))
    expect(saved.result).toMatchObject({ saved: true })
    expect(await engine.sync(owner, 'shop')).toMatchObject({ status: 'succeeded', records: 5 })

    await workspaceOf(engine).saveConnectorScripts('items', {
      'item.js': 'export default async function* read() { process.exit(1) }',
    })
    const refused = await engine.saveConnector(owner, specOf(api.base))
    expect(refused.result).toMatchObject({
      saved: false,
      errors: [expect.stringContaining('item.js names process on line 1')],
    })
  })

  const filesOf = async (engine: Engine) =>
    (await readdir(join(workspaceOf(engine).root, 'connectors/items'))).toSorted()

  test('saving the stream again without its script removes the file, and so does removing the stream', async () => {
    const api = itemsApi()
    const engine = await openTestEngine({ allowPrivateNetwork: true, blank: true })
    await engine.saveConnector(owner, specOf(api.base, [tagStream]))
    const { script: _file, ...declared } = itemStream
    await engine.saveConnectorStream(owner, 'items', { stream: declared, scriptText: PAGING_SCRIPT })
    expect(await filesOf(engine)).toEqual(['connector.json', 'item.js'])

    const paged = { ...declared, path: '/items' }
    const saved = await engine.saveConnectorStream(owner, 'items', { stream: paged, scriptText: null })

    expect(saved.result).toMatchObject({ saved: true })
    expect(await filesOf(engine)).toEqual(['connector.json'])

    await engine.saveConnectorStream(owner, 'items', { stream: declared, scriptText: PAGING_SCRIPT })
    const removed = await engine.removeConnectorStream(owner, 'items', 'item')

    expect(removed.result).toMatchObject({ saved: true })
    expect(await filesOf(engine)).toEqual(['connector.json'])
  })

  test('a script that fails to be written leaves connector.json as it was', async () => {
    const api = itemsApi()
    const engine = await openTestEngine({ allowPrivateNetwork: true, blank: true })
    await engine.saveConnector(owner, specOf(api.base, [tagStream]))
    const root = workspaceOf(engine).root
    await symlink(join(root, 'elsewhere.js'), join(root, 'connectors/items/item.js'))
    const { script: _file, ...declared } = itemStream

    await expect(
      engine.saveConnectorStream(owner, 'items', { stream: declared, scriptText: PAGING_SCRIPT }),
    ).rejects.toThrow('connectors/items/item.js is a link, not a file')

    const specs = await workspaceOf(engine).connectorSpecs()
    expect(specs).toMatchObject([{ id: 'items', spec: { streams: [tagStream] } }])
  })

  test("a link in a later script's place leaves the scripts written before it as they were", async () => {
    const api = itemsApi()
    const engine = await withScriptedConnector(specOf(api.base), { 'item.js': PAGING_SCRIPT })
    const root = workspaceOf(engine).root
    await symlink(join(root, 'elsewhere.js'), join(root, 'connectors/items/order.js'))
    const order = { ...itemStream, name: 'order', script: 'order.js' }
    const edited = PAGING_SCRIPT.replace('page++', 'page += 1')
    const scriptTexts = { item: edited, order: edited }

    await expect(
      engine.saveConnector(owner, specOf(api.base, [itemStream, order]), { scriptTexts }),
    ).rejects.toThrow('connectors/items/order.js is a link, not a file')

    expect(await readFile(join(root, 'connectors/items/item.js'), 'utf8')).toBe(PAGING_SCRIPT)
  })

  test('saving it whole keeps the files its streams still name, and refuses a stream naming a file that is not there', async () => {
    const api = itemsApi()
    const engine = await withScriptedConnector(specOf(api.base), { 'item.js': PAGING_SCRIPT })
    const order = { ...itemStream, name: 'order', script: 'order.js' }

    const refused = await engine.saveConnector(owner, specOf(api.base, [itemStream, order]))

    expect(refused.result).toEqual({
      saved: false,
      errors: [
        "streams.order: there is no order.js beside connector.json; write the stream's script there, or name the " +
          'file it is in',
      ],
    })
    expect(await filesOf(engine)).toEqual(['connector.json', 'item.js'])

    const kept = await engine.saveConnector(owner, specOf(api.base, [itemStream, tagStream]))

    expect(kept.result).toMatchObject({ saved: true })
    expect(await filesOf(engine)).toEqual(['connector.json', 'item.js'])
    expect(await engine.sync(owner, 'shop')).toMatchObject({ status: 'succeeded', records: 5 })

    await engine.saveConnector(owner, specOf(api.base, [tagStream]))

    expect(await filesOf(engine)).toEqual(['connector.json'])
  })
})

describe('removing a stream of a connector with a script stream', () => {
  test('is refused while another stream reads it as its parent, naming that stream', async () => {
    const api = itemsApi()
    const tagItem = {
      name: 'tag_item',
      path: '/tags/{{ partition.tag }}/items',
      partition: { type: 'parent', stream: 'tag', values: { tag: 'id' } },
      records: 'data',
      primaryKey: ['id'],
      schema: { type: 'object', properties: { id: { type: 'integer' } } },
    }
    const engine = await withScriptedConnector(specOf(api.base, [itemStream, tagStream, tagItem]), {
      'item.js': PAGING_SCRIPT,
    })

    await expect(engine.removeConnectorStream(owner, 'items', 'tag')).rejects.toThrow(
      'Streams of items read tag as their parent; remove or change them first: tag_item',
    )
  })
})

describe("a source's settings", () => {
  test("list a stream's script problem", async () => {
    const api = itemsApi()
    const engine = await withScriptedConnector(specOf(api.base, [itemStream, tagStream]), {})

    const settings = await engine.sourceSettings(owner, 'shop')

    expect(settings.streams).toMatchObject([
      { name: 'item', problems: [expect.stringContaining('there is no item.js')] },
      { name: 'tag', problems: [] },
    ])
  })
})

describe('saving a connector whole with scripts', () => {
  test("gives no script to a stream named like an Object member that the scripts don't name", async () => {
    const api = itemsApi()
    const engine = await openTestEngine({ allowPrivateNetwork: true, blank: true })
    const constructorTags = { ...tagStream, name: 'constructor' }

    const saved = await engine.saveConnector(owner, specOf(api.base, [itemStream, constructorTags]), {
      scriptTexts: { item: PAGING_SCRIPT },
    })

    expect(saved.result).toMatchObject({ saved: true })
    expect(await readdir(join(workspaceOf(engine).root, 'connectors/items'))).toEqual(
      expect.arrayContaining(['connector.json', 'item.js']),
    )
    const specs = await workspaceOf(engine).connectorSpecs()
    expect(specs).toMatchObject([{ id: 'items', spec: { streams: [{ name: 'item' }, constructorTags] } }])
  })
})
