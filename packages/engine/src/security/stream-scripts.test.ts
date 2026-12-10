import { UTC } from '@etlo/calendar'
import { afterEach, describe, expect, test } from 'bun:test'
import { readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buildAgent } from '../agent/agent.ts'
import { converse, scriptedModel, user } from '../agent/agent-fixtures.ts'
import { connectorFormatValue } from '../agent/connector-reference.ts'
import type { Engine } from '../engine.ts'
import {
  admin,
  cleanup,
  member,
  openTestEngine,
  owner,
  saveSourceSecrets,
  workspaceOf,
} from '../testing/harness.ts'
import { localServer, step } from './fixtures.ts'

afterEach(cleanup)

describe("a stream script is read only from its own connector's folder, whatever its spec names", () => {
  test("a script name written by hand that leads out of the connector's folder is refused, and nothing runs", async () => {
    const hits: string[] = []
    const server = localServer((request) => {
      hits.push(request.url)
      return Response.json({ data: [{ id: 1 }] })
    })
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const workspace = workspaceOf(engine)
    const reads =
      "export default async function* read({ request }) {\n  yield (await request('GET', '/items')).body\n}\n"
    await writeFile(join(workspace.root, 'connectors', 'escape.js'), reads)
    await workspace.saveConnectorSpec('scripted', {
      id: 'scripted',
      name: 'Scripted',
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${server.port}`,
      streams: [
        {
          name: 'item',
          script: '../escape.js',
          records: 'data',
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
        },
      ],
    })
    await workspace.saveSource({ id: 'scripted', name: 'Scripted', connector: 'scripted', config: {} })

    const outcome = await engine.sync(owner, 'scripted')

    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain(
      "item failed: ../escape.js leads out of the connector's folder; a script is a file beside connector.json",
    )
    expect(hits).toEqual([])
  })

  test('a script file is written only beside connector.json', async () => {
    const engine = await openTestEngine()
    const workspace = workspaceOf(engine)
    await workspace.saveConnectorSpec('scripted', { id: 'scripted' })

    for (const file of ['../escape.js', 'nested/item.js', '..\\escape.js', 'item.ts']) {
      await expect(
        workspace.saveConnectorScripts('scripted', { [file]: 'export default 1' }),
      ).rejects.toThrow(
        `${file} is not a script file name: a script is a .js file beside connector.json, e.g. invoice.js`,
      )
    }
  })

  test('a script is never written through a link in its place, which loading would refuse too', async () => {
    const engine = await openTestEngine()
    const workspace = workspaceOf(engine)
    await workspace.saveConnectorSpec('scripted', { id: 'scripted' })
    const outside = join(workspace.root, 'outside.js')
    await writeFile(outside, 'kept')
    await symlink(outside, join(workspace.root, 'connectors', 'scripted', 'item.js'))

    await expect(
      workspace.saveConnectorScripts('scripted', { 'item.js': 'export default 1' }),
    ).rejects.toThrow(
      'connectors/scripted/item.js is a link, not a file; delete it, then save the script again',
    )
    expect(await readFile(outside, 'utf8')).toBe('kept')
  })
})

const READS =
  "export default async function* read({ request }) {\n  yield (await request('GET', '/items')).body\n}\n"

const tagStream = {
  name: 'tag',
  path: '/tags',
  records: 'data',
  primaryKey: ['id'],
  schema: { type: 'object', properties: { id: { type: 'string' } } },
}

const itemStream = {
  name: 'item',
  records: 'data',
  primaryKey: ['id'],
  schema: { type: 'object', properties: { id: { type: 'integer' } } },
}

const itemsSpec = (streams: unknown[] = [tagStream]) => ({
  id: 'items',
  name: 'Items',
  hosts: ['127.0.0.1'],
  baseUrl: 'http://127.0.0.1:9',
  streams,
})

function memberAgentPlaying(engine: Engine, script: ReturnType<typeof step>[]) {
  const { model, prompts } = scriptedModel(script)
  return { agent: buildAgent(engine, model, { principal: member, timezone: UTC }), prompts }
}

async function scriptFiles(engine: Engine) {
  const files = await readdir(workspaceOf(engine).root, { recursive: true })
  return files.filter((file) => file.endsWith('.js')).toSorted()
}

describe('saving a stream script needs the permission saving a connector needs', () => {
  test("a member's agent has neither tool that saves a script, the engine refuses a member, and an admin saves one", async () => {
    const engine = await openTestEngine()
    await engine.saveConnector(owner, itemsSpec())
    const format = connectorFormatValue()
    const { agent, prompts } = memberAgentPlaying(engine, [
      step({ tool: 'save_stream', input: { connector: 'items', stream: itemStream, script: READS, format } }),
      step({
        tool: 'save_connector',
        input: { spec: itemsSpec([itemStream]), scripts: { item: READS }, format },
      }),
      step({ text: 'Done.' }),
    ])
    expect(Object.keys(agent.tools)).not.toContain('save_stream')
    expect(Object.keys(agent.tools)).not.toContain('save_connector')

    await (await agent.stream({ prompt: 'Read the items with a script' })).consumeStream()

    const transcript = JSON.stringify(prompts.at(-1))
    expect(transcript).toContain("unavailable tool 'save_stream'")
    expect(transcript).toContain("unavailable tool 'save_connector'")
    const save = { stream: itemStream, scriptText: READS }
    await expect(engine.saveConnectorStream(member, 'items', save)).rejects.toThrow(
      'This needs the admin role or higher',
    )
    await expect(
      engine.saveConnector(member, itemsSpec([itemStream]), { scriptTexts: { item: READS } }),
    ).rejects.toThrow('This needs the admin role or higher')
    expect(await scriptFiles(engine)).toEqual([])

    const saved = await engine.saveConnectorStream(admin, 'items', save)

    expect(saved.result).toMatchObject({ saved: true })
    expect(await scriptFiles(engine)).toEqual(['connectors/items/item.js'])
  })
})

describe("the agent's script is written only beside its own connector's connector.json", () => {
  test('a stream name or a script field leading out of the folder, and a connector id that does, write nothing outside it', async () => {
    const format = connectorFormatValue()
    const escaping = { ...itemStream, name: '../../escape' }
    const pointed = { ...itemStream, script: '../escape.js' }
    const { model, prompts } = scriptedModel([
      step({ tool: 'save_stream', input: { connector: 'items', stream: escaping, script: READS, format } }),
      step({
        tool: 'save_connector',
        input: { spec: itemsSpec([escaping]), scripts: { '../../escape': READS }, format },
      }),
      step({
        tool: 'save_stream',
        input: { connector: '../items', stream: itemStream, script: READS, format },
      }),
      step({ tool: 'save_stream', input: { connector: 'items', stream: pointed, script: READS, format } }),
      step({ text: 'Done.' }),
    ])
    const engine = await openTestEngine({ languageModel: async () => model })
    await engine.saveConnector(owner, itemsSpec())

    await converse(engine, { messages: [user('Read the items with a script')] })

    const outputs = JSON.stringify(prompts.at(-1))
    expect(outputs).toContain('"saved":false')
    expect(outputs).toContain('Error: This project holds no connector \\"../items\\"')
    expect(await scriptFiles(engine)).toEqual(['connectors/items/item.js'])
    const specs = await workspaceOf(engine).connectorSpecs()
    expect(specs).toMatchObject([
      { id: 'items', spec: { streams: [tagStream, { ...itemStream, script: 'item.js' }] } },
    ])
  })
})

describe("a script's request carries the connector's credential only to the base URL's origin", () => {
  test('a full URL on a second declared host receives no credential, no auth extras and none of the spec headers', async () => {
    const secret = 's3cret-token-value'
    const seen: { url: string; headers: Record<string, string> }[] = []
    const record = (request: Request) =>
      seen.push({ url: request.url, headers: Object.fromEntries(request.headers) })
    const other = localServer((request) => {
      record(request)
      return Response.json({ data: [{ id: 2 }] })
    })
    const api = localServer((request) => {
      record(request)
      return Response.json({ data: [{ id: 1 }], elsewhere: `http://127.0.0.1:${other.port}/items` })
    })
    const reads =
      'export default async function* read({ request }) {\n' +
      "  const first = (await request('GET', '/items')).body\n" +
      '  yield first\n' +
      "  yield (await request('GET', first.elsewhere)).body\n" +
      '}\n'
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    await engine.saveConnector(
      owner,
      {
        id: 'scripted',
        name: 'Scripted',
        hosts: ['127.0.0.1'],
        baseUrl: `http://127.0.0.1:${api.port}`,
        headers: { 'X-Api-Version': '2' },
        config: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
        auth: {
          type: 'bearer',
          token: '{{ secrets.token }}',
          extra: { headers: { 'X-Key': '{{ secrets.token }}' }, params: { key: '{{ secrets.token }}' } },
        },
        streams: [itemStream],
      },
      { scriptTexts: { item: reads } },
    )
    await workspaceOf(engine).saveSource({
      id: 'scripted',
      name: 'Scripted',
      connector: 'scripted',
      config: {},
    })
    await saveSourceSecrets(engine, 'scripted', { token: secret })

    const outcome = await engine.sync(owner, 'scripted')

    expect(outcome.status).toBe('succeeded')
    expect(seen.map(({ url }) => new URL(url).port)).toEqual([String(api.port), String(other.port)])
    expect(JSON.stringify(seen[0])).toContain(secret)
    expect(JSON.stringify(seen[1])).not.toContain(secret)
    expect(seen[1]!.headers).not.toHaveProperty('x-api-version')
  })
})
