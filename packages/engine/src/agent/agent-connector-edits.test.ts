import { afterEach, describe, expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MockLanguageModelV4 } from 'ai/test'
import { SCHEDULER } from '../db/meta/index.ts'
import type { Engine } from '../engine.ts'
import { connectorFormatValue } from './connector-reference.ts'
import {
  communityFixture,
  cleanup,
  duckdbOf,
  heldOut,
  holdOut,
  metaOf,
  openTestEngine,
  owner,
  streamRecordsOf,
  workspaceOf,
} from '../testing/harness.ts'
import { localServer } from '../security/fixtures.ts'
import {
  converse,
  type FakedStream,
  githubFixtureConnector,
  publishedSpecs,
  scriptedModel,
  step,
  toolOutput,
  toolResults,
  user,
} from './agent-fixtures.ts'

afterEach(cleanup)

test('get_connector reads a connector as an outline of its streams, and get_stream one stream whole', async () => {
  const { model, prompts } = scriptedModel([
    step({ tool: 'get_connector', input: { id: 'github' } }),
    step({ tool: 'get_stream', input: { connector: 'github', stream: 'pull_request' } }),
    step({ tool: 'get_stream', input: { connector: 'github', stream: 'pulls' } }),
    step({ text: 'Read it.' }),
  ])
  const engine = await openTestEngine({ blank: true, languageModel: async () => model })
  const github = githubFixtureConnector()
  await engine.saveConnector(owner, github)

  await converse(engine, { messages: [user('Look at the pull requests of my GitHub connector')] })

  const { streams, ...shared } = github
  const outline = toolOutput(prompts[1], 'get_connector').value as { streams: unknown[] }
  expect(outline).toMatchObject({
    id: 'github',
    name: 'GitHub',
    version: '1.0.1',
    origin: 'project',
    hosts: ['api.github.com'],
  })
  expect(outline).toHaveProperty('spec', shared)
  expect(outline.streams).toHaveLength(25)
  expect(outline.streams).toContainEqual({
    name: 'pull_request',
    syncMode: 'incremental',
    primaryKey: ['id'],
    method: 'GET',
    path: '/repos/{{ partition.repository }}/pulls',
    parent: 'repository',
  })
  expect(outline.streams).toContainEqual({
    name: 'viewer',
    hidden: true,
    primaryKey: [],
    method: 'GET',
    path: '/user',
  })
  expect(JSON.stringify(outline)).not.toContain('"properties"')
  expect(JSON.stringify(outline)).not.toContain('"pagination"')

  const pullRequest = streams.find((stream) => stream.name === 'pull_request')
  expect(toolOutput(prompts[2], 'get_stream')).toEqual({
    type: 'json',
    value: { connector: 'github', stream: pullRequest, test: null },
  })
  const names = streams.map((stream) => stream.name).join(', ')
  expect(toolOutput(prompts[3], 'get_stream')).toEqual({
    type: 'error-text',
    value: `Error: Unknown stream "pulls" in github. Streams: ${names}`,
  })
})

describe('the agent edits a connector a stream at a time', () => {
  const format = connectorFormatValue()

  async function githubFile(engine: Engine) {
    return readFile(join(workspaceOf(engine).root, 'connectors/github/connector.json'), 'utf8')
  }

  const fileOf = (spec: unknown) => JSON.stringify(spec, null, 2)

  function lockReasonAdded(stream: FakedStream) {
    const properties = { ...stream.schema?.properties, lock_reason: { type: ['string', 'null'] } }
    return { ...stream, schema: { ...stream.schema, properties } }
  }

  test('get_connector, get_stream and save_stream change one stream of GitHub and leave every other as written', async () => {
    const prompts: unknown[] = []
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt)
        if (prompts.length === 1) return step({ tool: 'get_connector', input: { id: 'github' } })
        if (prompts.length === 2) {
          return step({ tool: 'get_stream', input: { connector: 'github', stream: 'pull_request' } })
        }
        if (prompts.length === 3) {
          const read = toolOutput(options.prompt, 'get_stream').value as { stream: FakedStream }
          const stream = lockReasonAdded(read.stream)
          return step({ tool: 'save_stream', input: { connector: 'github', stream, format } })
        }
        return step({ text: 'Added the lock reason to pull requests.' })
      },
    })
    const engine = await openTestEngine({ blank: true, languageModel: async () => model })
    const github = githubFixtureConnector()
    await engine.saveConnector(owner, github)

    await converse(engine, { messages: [user('Add the lock reason to my GitHub pull requests')] })

    expect(toolOutput(prompts[3], 'save_stream').value).toMatchObject({ saved: true, id: 'github' })
    const streams = github.streams.map((stream) =>
      stream.name === 'pull_request' ? lockReasonAdded(stream) : stream,
    )
    expect(await githubFile(engine)).toBe(fileOf({ ...github, streams }))
  })

  async function withGithub(script: ReturnType<typeof step>[]) {
    const { model, prompts } = scriptedModel(script)
    const engine = await openTestEngine({ blank: true, languageModel: async () => model })
    const github = githubFixtureConnector()
    await engine.saveConnector(owner, github)
    return { engine, prompts, github }
  }

  test('a stream valid alone but not in its connector is refused, naming the stream and the field, and nothing changes', async () => {
    const github = githubFixtureConnector()
    const pullRequest = github.streams.find((stream) => stream.name === 'pull_request')!
    const orphan = { ...pullRequest, partition: { ...pullRequest.partition, stream: 'repo' } }
    const unsetting = {
      ...pullRequest,
      params: { ...pullRequest.params, label: '{{ config.label }}' },
    }
    const keyless = { ...pullRequest, primaryKey: 'id' }
    const { engine, prompts } = await withGithub([
      step({ tool: 'save_stream', input: { connector: 'github', stream: orphan, format } }),
      step({ tool: 'save_stream', input: { connector: 'github', stream: unsetting, format } }),
      step({ tool: 'save_stream', input: { connector: 'github', stream: keyless, format } }),
      step({ text: 'Could not save it.' }),
    ])
    const before = await githubFile(engine)
    const entries = (await engine.historyEntries(owner)).length

    await converse(engine, { messages: [user('Change my GitHub pull requests')] })

    const errorsOf = (prompt: unknown) =>
      (toolOutput(prompt, 'save_stream').value as { saved: boolean; errors: string[] }).errors
    expect(toolOutput(prompts[1], 'save_stream').value).toMatchObject({ saved: false })
    expect(errorsOf(prompts[1])).toContainEqual(
      expect.stringMatching(/^streams\.pull_request: .*"repo" isn't a stream in this spec/),
    )
    expect(errorsOf(prompts[2])).toEqual([
      'streams.pull_request.params.label: "{{ config.label }}" uses config.label, which isn\'t in config',
    ])
    expect(errorsOf(prompts[3])).toContainEqual(expect.stringMatching(/^streams\.pull_request\.primaryKey: /))
    expect(await githubFile(engine)).toBe(before)
    expect(await engine.historyEntries(owner)).toHaveLength(entries)
  })

  test('remove_stream is refused while a stream reads it as a parent or a source syncs it, and removes it once neither does', async () => {
    const { engine, prompts, github } = await withGithub([
      step({ tool: 'remove_stream', input: { connector: 'github', stream: 'workflow_run' } }),
      step({ tool: 'remove_stream', input: { connector: 'github', stream: 'workflow_job' } }),
      step({ text: 'GitHub syncs workflow jobs; shall I turn them off first?' }),
      step({ tool: 'remove_stream', input: { connector: 'github', stream: 'workflow_job' } }),
      step({ text: 'Removed workflow jobs.' }),
    ])
    const source = { id: 'github', name: 'GitHub', connector: 'github', config: {} }
    await workspaceOf(engine).saveSource(source)
    const { syncRuns } = metaOf(engine)
    const stats = { records: 0, pages: 0, seconds: 0 }
    syncRuns.startRun('r1', 'github', SCHEDULER)
    syncRuns.finishRun('r1', 'github', {
      status: 'partial',
      error: 'workflow_job failed',
      failure: 'repair',
      records: 0,
      changedTables: [],
      warnings: null,
      notes: null,
      streams: [
        { stream: 'pull_request', status: 'succeeded', ...stats },
        { stream: 'workflow_job', status: 'failed', error: 'no rows', failure: 'repair', ...stats },
      ],
      changeNotes: null,
      syncedWith: null,
      peakMemoryBytes: null,
    })

    await converse(engine, { messages: [user('Remove the workflow jobs stream')] })
    await workspaceOf(engine).saveSource({ ...source, streams: { workflow_job: { enabled: false } } })
    const turn = await converse(engine, { messages: [user('Now remove it')] })

    expect(toolOutput(prompts[1], 'remove_stream')).toEqual({
      type: 'error-text',
      value:
        'Error: Streams of github read workflow_run as their parent; remove or change them first: workflow_job',
    })
    expect(toolOutput(prompts[2], 'remove_stream')).toEqual({
      type: 'error-text',
      value:
        'Error: Sources sync workflow_job; turn it off in them first (set_source_streams), once the user agrees: GitHub',
    })
    expect(toolOutput(prompts[4], 'remove_stream').value).toEqual({
      removed: true,
      id: 'github',
      stream: 'workflow_job',
    })
    const streams = github.streams.filter((stream) => stream.name !== 'workflow_job')
    expect(await githubFile(engine)).toBe(fileOf({ ...github, streams }))
    const [entry] = await engine.historyEntries(owner)
    expect(entry).toMatchObject({ turnId: turn.turnId })
    const records = streamRecordsOf(engine).of('github')
    expect(records.map((record) => record.stream)).toEqual(['pull_request'])
  })

  test("remove_stream is refused for a connector's last stream, saying to delete the connector instead", async () => {
    const { model, prompts } = scriptedModel([
      step({ tool: 'remove_stream', input: { connector: 'tracker', stream: 'issue' } }),
      step({ text: 'It is the last one.' }),
    ])
    const engine = await openTestEngine({ blank: true, languageModel: async () => model })
    await engine.saveConnector(owner, publishedSpecs().tracker)

    await converse(engine, { messages: [user('Remove the issues stream of Tracker')] })

    expect(toolOutput(prompts[1], 'remove_stream')).toEqual({
      type: 'error-text',
      value:
        'Error: issue is the last stream of tracker, and a connector needs one. Delete the connector instead.',
    })
  })

  test('a stream added to a community copy makes it edited, so an update is refused, and undo takes the stream back', async () => {
    const github = githubFixtureConnector()
    const label = github.streams.find((stream) => stream.name === 'label')!
    const topic = { ...label, name: 'topic', path: '/repos/{{ partition.repository }}/topics' }
    const { model, prompts } = scriptedModel([
      step({ tool: 'save_stream', input: { connector: 'github', stream: topic, format } }),
      step({ text: 'Added topics.' }),
    ])
    const community = await communityFixture([github])
    const engine = await openTestEngine({
      allowPrivateNetwork: true,
      community: { baseUrl: community.url },
      languageModel: async () => model,
    })
    await engine.saveConnector(owner, github)
    await workspaceOf(engine).saveAddedFrom('github', { connector: '@etlo/github', version: '1.0.1' })

    const turn = await converse(engine, { messages: [user('Sync the topics of my repositories too')] })

    expect(toolOutput(prompts[1], 'save_stream').value).toMatchObject({ saved: true, stream: 'topic' })
    expect(await githubFile(engine)).toBe(fileOf({ ...github, streams: [...github.streams, topic] }))
    await community.publish({ ...github, version: '1.0.2' })
    await expect(engine.updateFromCommunity(owner, 'github')).rejects.toThrow(
      'Your copy of GitHub was edited since it was added from the community at 1.0.1.',
    )

    await engine.undo(owner, { turnId: turn.turnId })

    expect(await githubFile(engine)).toBe(fileOf(github))
  })

  test('save_stream is refused, as a step, without the format value, and nothing changes', async () => {
    const github = githubFixtureConnector()
    const label = github.streams.find((stream) => stream.name === 'label')!
    const topic = { ...label, name: 'topic' }
    const { engine, prompts } = await withGithub([
      step({ tool: 'save_stream', input: { connector: 'github', stream: topic } }),
      step({ tool: 'save_stream', input: { connector: 'github', stream: topic, format: 'v1' } }),
      step({ text: 'Load the format first.' }),
    ])
    const before = await githubFile(engine)

    await converse(engine, { messages: [user('Sync the topics of my repositories too')] })

    expect(toolOutput(prompts[1], 'save_stream')).toEqual({
      type: 'json',
      value: { saved: false, needsFormat: expect.stringContaining('connector_reference first') },
    })
    expect(toolOutput(prompts[2], 'save_stream')).toEqual({
      type: 'json',
      value: { saved: false, needsFormat: expect.stringContaining('format has changed') },
    })
    expect(await githubFile(engine)).toBe(before)
  })

  test('a stream saved is a fix: every source of the connector holding it out syncs it on schedule again', async () => {
    const github = githubFixtureConnector()
    const pullRequest = github.streams.find((stream) => stream.name === 'pull_request')!
    const { engine, prompts } = await withGithub([
      step({
        tool: 'save_stream',
        input: { connector: 'github', stream: lockReasonAdded(pullRequest), format },
      }),
      step({ text: 'Added the lock reason to pull requests.' }),
    ])
    const sources = { acme: 'github', globex: 'github', shop: 'demo' }
    for (const [id, connector] of Object.entries(sources)) {
      await workspaceOf(engine).saveSource({ id, name: id, connector, config: {} })
      await holdOut(engine, id, 'pull_request')
    }
    await holdOut(engine, 'acme', 'issue')

    await converse(engine, { messages: [user('Fix my GitHub pull requests')] })

    expect(toolOutput(prompts[1], 'save_stream').value).toMatchObject({ saved: true })
    expect(heldOut(streamRecordsOf(engine))).toEqual(['acme.issue', 'shop.pull_request'])
  })

  test('save_connector without streams replaces the shared parts and keeps the streams as written', async () => {
    const github = githubFixtureConnector()
    const { streams, ...shared } = github
    const described = { ...shared, description: 'Issues, pull requests and workflows of our repositories.' }
    const { engine, prompts } = await withGithub([
      step({ tool: 'save_connector', input: { spec: described, format } }),
      step({ text: 'Described it.' }),
    ])

    await converse(engine, { messages: [user('Describe my GitHub connector better')] })

    expect(toolOutput(prompts[1], 'save_connector').value).toMatchObject({ saved: true, id: 'github' })
    expect(await githubFile(engine)).toBe(fileOf({ ...described, streams }))
  })
})

test('save_connector is refused, as a step, without the format value connector_reference returns, and goes through with it', async () => {
  const spec = {
    id: 'notes',
    name: 'Notes',
    hosts: ['api.example.com'],
    baseUrl: 'https://api.example.com',
    streams: [
      { name: 'note', path: '/notes', schema: { type: 'object', properties: { id: { type: 'string' } } } },
    ],
  }
  const prompts: unknown[] = []
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      if (prompts.length === 1) return step({ tool: 'save_connector', input: { spec } })
      if (prompts.length === 2) return step({ tool: 'save_connector', input: { spec, format: 'v1' } })
      if (prompts.length === 3) return step({ tool: 'connector_reference', input: {} })
      if (prompts.length === 4) {
        const { format } = toolOutput(options.prompt, 'connector_reference').value as { format: string }
        return step({ tool: 'save_connector', input: { spec, format } })
      }
      return step({ text: 'Saved Notes.' })
    },
  })
  const engine = await openTestEngine({ blank: true, languageModel: async () => model })

  await converse(engine, { messages: [user('Write a Notes connector')] })

  const saves = toolResults(prompts.at(-1))
    .filter(({ toolName }) => toolName === 'save_connector')
    .map(({ output }) => output)
  expect(saves.map((output) => output.type)).toEqual(['json', 'json', 'json'])
  const [blind, other, current] = saves.map((output) => output.value as Record<string, unknown>)
  expect(blind).toEqual({ saved: false, needsFormat: expect.stringContaining('connector_reference first') })
  expect(other).toEqual({ saved: false, needsFormat: expect.stringContaining('format has changed') })
  expect(current).toMatchObject({ saved: true, id: 'notes' })

  const { format } = toolOutput(prompts.at(-1), 'connector_reference').value as { format: string }
  const later = scriptedModel([
    step({ tool: 'save_connector', input: { spec: { ...spec, name: 'Notes app' }, format } }),
    step({ text: 'Renamed it.' }),
  ])
  const restarted = await openTestEngine({ languageModel: async () => later.model })
  await converse(restarted, { messages: [user('Rename it')] })
  expect(toolOutput(later.prompts[1], 'save_connector').value).toMatchObject({ saved: true })
})

describe('the agent saves and reads a stream script with its stream', () => {
  const format = connectorFormatValue()

  const ITEMS_SCRIPT =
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
    schema: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' } } },
  }

  const itemsSpec = (baseUrl = 'http://127.0.0.1:9') => ({
    id: 'items',
    name: 'Items',
    hosts: ['127.0.0.1'],
    baseUrl,
    streams: [tagStream],
  })

  async function withItems(script: ReturnType<typeof step>[], baseUrl?: string) {
    const { model, prompts } = scriptedModel(script)
    const engine = await openTestEngine({
      allowPrivateNetwork: true,
      blank: true,
      languageModel: async () => model,
    })
    await engine.saveConnector(owner, itemsSpec(baseUrl))
    return { engine, prompts }
  }

  const folderOf = (engine: Engine) => join(workspaceOf(engine).root, 'connectors/items')
  const filesOf = (engine: Engine) => readdirSync(folderOf(engine)).toSorted()
  const specFile = async (engine: Engine) =>
    JSON.parse(await readFile(join(folderOf(engine), 'connector.json'), 'utf8')) as { streams: unknown[] }

  test("save_stream with a script writes the file named after the stream beside the spec, in the turn's one history entry, and undo removes both", async () => {
    const { engine, prompts } = await withItems([
      step({
        tool: 'save_stream',
        input: { connector: 'items', stream: itemStream, script: ITEMS_SCRIPT, format },
      }),
      step({ text: 'Added items.' }),
    ])
    const entries = (await engine.historyEntries(owner)).length

    const turn = await converse(engine, { messages: [user('Sync the items too')] })

    expect(toolOutput(prompts[1], 'save_stream').value).toMatchObject({ saved: true, stream: 'item' })
    expect(filesOf(engine)).toEqual(['connector.json', 'item.js'])
    expect(await readFile(join(folderOf(engine), 'item.js'), 'utf8')).toBe(ITEMS_SCRIPT)
    expect((await specFile(engine)).streams).toEqual([tagStream, { ...itemStream, script: 'item.js' }])
    const history = await engine.historyEntries(owner)
    expect(history).toHaveLength(entries + 1)
    expect(history[0]).toMatchObject({ turnId: turn.turnId })

    await engine.undo(owner, { turnId: turn.turnId })

    expect(filesOf(engine)).toEqual(['connector.json'])
    expect((await specFile(engine)).streams).toEqual([tagStream])
  })

  test("a script that fails the check is refused at save with the check's problems, and nothing is written", async () => {
    const fetching =
      "export default async function* read() {\n  yield await (await fetch('/items')).json()\n}\n"
    const { engine, prompts } = await withItems([
      step({
        tool: 'save_stream',
        input: { connector: 'items', stream: itemStream, script: fetching, format },
      }),
      step({ text: 'Could not save it.' }),
    ])
    const before = await readFile(join(folderOf(engine), 'connector.json'), 'utf8')
    const entries = (await engine.historyEntries(owner)).length

    await converse(engine, { messages: [user('Sync the items too')] })

    expect(toolOutput(prompts[1], 'save_stream').value).toEqual({
      saved: false,
      errors: [expect.stringMatching(/^streams\.item: item\.js .*fetch/)],
    })
    expect(filesOf(engine)).toEqual(['connector.json'])
    expect(await readFile(join(folderOf(engine), 'connector.json'), 'utf8')).toBe(before)
    expect(await engine.historyEntries(owner)).toHaveLength(entries)
  })
  test("get_stream answers a stream's script with it, as written by hand, and get_connector's outline names the file", async () => {
    const { engine, prompts } = await withItems([
      step({ tool: 'get_stream', input: { connector: 'items', stream: 'item' } }),
      step({ tool: 'get_stream', input: { connector: 'items', stream: 'tag' } }),
      step({ tool: 'get_connector', input: { id: 'items' } }),
      step({ text: 'Read it.' }),
    ])
    await engine.saveConnectorStream(owner, 'items', { stream: itemStream, scriptText: ITEMS_SCRIPT })
    const edited = ITEMS_SCRIPT.replace('/items', '/v2/items')
    await workspaceOf(engine).saveConnectorScripts('items', { 'item.js': edited })

    await converse(engine, { messages: [user('What does the items stream read?')] })

    expect(toolOutput(prompts[1], 'get_stream').value).toEqual({
      connector: 'items',
      stream: { ...itemStream, script: 'item.js' },
      script: edited,
      test: null,
    })
    expect(toolOutput(prompts[2], 'get_stream').value).toEqual({
      connector: 'items',
      stream: tagStream,
      test: null,
    })
    const outline = toolOutput(prompts[3], 'get_connector').value as { streams: unknown[] }
    expect(outline.streams).toEqual([
      { name: 'tag', syncMode: 'snapshot', primaryKey: ['id'], method: 'GET', path: '/tags' },
      { name: 'item', syncMode: 'snapshot', primaryKey: ['id'], script: 'item.js' },
    ])
    expect(outline).not.toHaveProperty('scripts')
  })

  test('a new connector whose one stream runs a script, saved by the agent with save_connector, syncs', async () => {
    const api = localServer((request) =>
      new URL(request.url).pathname === '/items'
        ? Response.json({ data: [{ id: 1, name: 'Bolt' }] })
        : new Response('not found', { status: 404 }),
    )
    const spec = { ...itemsSpec(`http://127.0.0.1:${api.port}`), streams: [itemStream] }
    const { model, prompts } = scriptedModel([
      step({ tool: 'save_connector', input: { spec, scripts: { item: ITEMS_SCRIPT }, format } }),
      step({ text: 'Saved it.' }),
    ])
    const engine = await openTestEngine({
      allowPrivateNetwork: true,
      blank: true,
      languageModel: async () => model,
    })

    await converse(engine, { messages: [user('Build me a connector for my items')] })

    expect(toolOutput(prompts[1], 'save_connector').value).toMatchObject({ saved: true, id: 'items' })
    expect(filesOf(engine)).toEqual(['connector.json', 'item.js'])
    await workspaceOf(engine).saveSource({ id: 'shop', name: 'Shop', connector: 'items', config: {} })
    expect(await engine.sync(owner, 'shop')).toMatchObject({ status: 'succeeded', records: 1 })
    expect(await duckdbOf(engine).rows('select id, name from shop.item')).toEqual([{ id: 1, name: 'Bolt' }])
  })

  test('save_connector refuses a script for a stream the spec does not have, and writes nothing', async () => {
    const { engine, prompts } = await withItems([
      step({
        tool: 'save_connector',
        input: { spec: itemsSpec(), scripts: { order: ITEMS_SCRIPT }, format },
      }),
      step({ text: 'There is no orders stream.' }),
    ])

    await converse(engine, { messages: [user('Read orders with a script')] })

    expect(toolOutput(prompts[1], 'save_connector').value).toEqual({
      saved: false,
      errors: ['scripts.order: the spec has no stream order to run it; its streams: tag'],
    })
    expect(filesOf(engine)).toEqual(['connector.json'])
  })
})
