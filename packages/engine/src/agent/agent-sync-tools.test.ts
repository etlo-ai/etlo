import { afterEach, expect, test } from 'bun:test'
import { MockLanguageModelV4 } from 'ai/test'
import { defineConnector } from '@etlo/connector-sdk'
import { cleanup, inProcess, onCleanup, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'
import { localTcpServer } from '../security/fixtures.ts'
import { allConnectors } from '../testing/connectors.ts'
import { converse, spacexEngine, step, toolOutput, user } from './agent-fixtures.ts'

afterEach(cleanup)

test('sync_source starts a background sync that stop_sync stops, and sync_status reports on it', async () => {
  const waiting = Promise.withResolvers<void>()
  const slow = defineConnector({
    id: 'slow',
    name: 'Slow',
    version: '0.0.0',
    description: 'test',
    hosts: [],
    configFields: [],
    discover: async () => [
      { name: 'events', syncMode: 'incremental', primaryKey: ['id'], columns: { id: 'BIGINT' } },
    ],
    async *read(ctx) {
      yield { type: 'records', records: [{ id: 1 }, { id: 2 }] }
      yield { type: 'checkpoint', state: { at: 2 } }
      waiting.resolve()
      await new Promise((_, reject) =>
        ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true }),
      )
    },
  })
  const engine = await openTestEngine({ ...inProcess([slow]), blank: true, languageModel: async () => model })
  await workspaceOf(engine).saveSource({ id: 'slow', name: 'Slow', connector: 'slow', config: {} })

  const script = [
    step({ tool: 'sync_source', input: { sourceId: 'slow' } }),
    step({ tool: 'sync_source', input: { sourceId: 'slow' } }),
    step({ tool: 'sync_status', input: { sourceId: 'slow' } }),
    step({ tool: 'stop_sync', input: { sourceId: 'slow' } }),
    step({ tool: 'sync_status', input: {} }),
    step({ tool: 'stop_sync', input: { sourceId: 'slow' } }),
    step({ text: 'Stopped the sync.' }),
  ]
  const prompts: unknown[] = []
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      const index = prompts.length - 1
      if (index === 3) await waiting.promise
      return script[index]!
    },
  })

  const turn = await converse(engine, { messages: [user('Sync, then stop')] })
  expect(turn.answer).toContain('Stopped the sync.')
  expect(prompts).toHaveLength(7)

  const outputOfStep = (stepNumber: number) => {
    const messages = prompts[stepNumber] as {
      role: string
      content: { type: string; output?: { value: unknown } }[]
    }[]
    return messages.at(-1)!.content.find((part) => part.type === 'tool-result')!.output!.value as Record<
      string,
      any
    >
  }
  expect(outputOfStep(1)).toMatchObject({ started: true })
  expect(outputOfStep(2)).toMatchObject({ started: false })
  expect(outputOfStep(3)).toMatchObject([
    {
      id: 'slow',
      syncing: true,
      progress: { streamsTotal: 1, stopping: false, elapsed: expect.any(String) },
      lastSync: null,
    },
  ])
  expect(outputOfStep(4)).toMatchObject({
    stopped: true,
    status: 'stopped',
    records: 2,
    changedTables: ['slow.events'],
  })
  const status = (outputOfStep(5) as Record<string, any>[]).find((s) => s.id === 'slow')!
  expect(status).toMatchObject({
    syncing: false,
    lastSync: { status: 'stopped', records: 2, streams: [{ stream: 'events', records: 2, pages: 1 }] },
    tables: [{ table: 'slow.events', rows: 2 }],
  })
  expect(status.progress).toBeUndefined()
  expect(outputOfStep(6)).toMatchObject({ stopped: false })
})

test('sync_history lists earlier syncs, and a run id reads one in full and gives sync_trace its trace', async () => {
  let syncs = 0
  const flaky = defineConnector({
    id: 'flaky',
    name: 'Flaky',
    version: '0.0.0',
    description: 'test',
    hosts: [],
    configFields: [],
    discover: async () => [
      { name: 'events', syncMode: 'snapshot', primaryKey: ['id'], columns: { id: 'BIGINT' } },
    ],
    async *read() {
      const failure = 'Request to https://api.example.com/events failed on all 6 attempts\nmore'
      if (++syncs === 1) throw new Error(failure)
      yield { type: 'records', records: [{ id: 1 }] }
    },
  })
  const engine = await openTestEngine({
    ...inProcess([flaky]),
    blank: true,
    languageModel: async () => model,
  })
  await workspaceOf(engine).saveSource({ id: 'flaky', name: 'Flaky', connector: 'flaky', config: {} })
  await engine.sync(owner, 'flaky')
  await engine.sync(owner, 'flaky')
  const [, failed] = await engine.syncHistory(owner, 'flaky', 2)

  const script = [
    step({ tool: 'sync_history', input: { sourceId: 'flaky' } }),
    step({ tool: 'sync_history', input: { sourceId: 'flaky', runId: failed!.id } }),
    step({ tool: 'sync_trace', input: { sourceId: 'flaky', runId: failed!.id } }),
    step({ text: 'It failed once.' }),
  ]
  const prompts: unknown[] = []
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      return script[prompts.length - 1]!
    },
  })
  await converse(engine, { messages: [user('Has this source failed before?')] })

  const outputOfStep = (stepNumber: number) => {
    const messages = prompts[stepNumber] as { content: { type: string; output?: { value: unknown } }[] }[]
    return messages.at(-1)!.content.find((part) => part.type === 'tool-result')!.output!.value as any
  }
  expect(outputOfStep(1)).toEqual([
    expect.objectContaining({ status: 'succeeded', records: 1 }),
    expect.objectContaining({
      id: failed!.id,
      status: 'failed',
      error: 'events failed: Request to https://api.example.com/events failed on all 6 attempts',
    }),
  ])
  expect(outputOfStep(1)[0].notes).toBeUndefined()
  expect(outputOfStep(2)).toMatchObject({
    id: failed!.id,
    status: 'failed',
    error: expect.stringContaining('\nmore'),
  })
  expect(outputOfStep(3)).toMatchObject({ streams: [expect.objectContaining({ stream: 'events' })] })
})

test('add_source syncs only the streams picked, and the chat follows the first sync while the tool waits', async () => {
  const FIRST_SYNC_LAUNCHES_READ = 2
  let release = () => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  let launchReads = 0
  const api = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (request) => {
      const path = new URL(request.url).pathname
      if (path === '/v4/launches' && ++launchReads === FIRST_SYNC_LAUNCHES_READ) await held
      return Response.json([{ id: `${path}-1` }])
    },
  })
  onCleanup(() => api.stop(true))

  const script = [
    step({ tool: 'add_source', input: { connector: 'spacex', name: 'SpaceX', streams: ['launches'] } }),
    step({ text: 'Added the launches; rockets is left off.' }),
  ]
  const prompts: unknown[] = []
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      return script[prompts.length - 1]!
    },
  })
  const engine = await spacexEngine(api.url, model)

  const turn = await engine.streamAgentTurn(owner, { messages: [user('Load the SpaceX launches')] })
  const chunks: string[] = []
  for await (const chunk of turn.stream) {
    const text = JSON.stringify(chunk)
    chunks.push(text)
    if (text.includes('"status":"syncing"')) release()
  }
  await turn.ended
  const answer = chunks.join('\n')

  expect(answer).toContain('"status":"syncing"')
  expect(answer).toContain('"stream":"launches"')
  expect(answer).toContain('"streamsOff":["rockets"]')
  expect(toolOutput(prompts[1], 'add_source').value).toMatchObject({
    status: 'added',
    id: 'spacex',
    streamsOff: ['rockets'],
    firstSync: { status: 'succeeded', tables: ['spacex.launches'] },
  })
  const source = await engine.source(owner, 'spacex')
  expect(source.streams).toEqual({ rockets: { enabled: false } })
})

test('set_source_streams turns a stream back on, and get_project stops listing it as off', async () => {
  const api = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json([{ id: '1' }]) })
  onCleanup(() => api.stop(true))
  const script = [
    step({ tool: 'get_project', input: {} }),
    step({ tool: 'set_source_streams', input: { sourceId: 'spacex', on: ['rockets'] } }),
    step({ tool: 'get_project', input: {} }),
    step({ text: 'Rockets is on; syncing it next.' }),
  ]
  const prompts: unknown[] = []
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      return script[prompts.length - 1]!
    },
  })
  const engine = await spacexEngine(api.url, model)
  await engine.createSource(owner, {
    name: 'SpaceX',
    connector: 'spacex',
    config: {},
    streams: { rockets: { enabled: false } },
  })
  await engine.sync(owner, 'spacex')

  const turn = await converse(engine, { messages: [user('I need the rockets too')] })

  const spacexIn = (n: number) => {
    const project = toolOutput(prompts[n], 'get_project').value as { sources: { id: string }[] }
    return project.sources.find((source) => source.id === 'spacex')
  }
  expect(spacexIn(1)).toMatchObject({ streamsOff: ['rockets'] })
  expect(toolOutput(prompts[2], 'set_source_streams').value).toMatchObject({ id: 'spacex', streamsOff: [] })
  expect(spacexIn(3)).not.toHaveProperty('streamsOff')
  expect(await engine.source(owner, 'spacex')).not.toHaveProperty('streams')
  expect(turn.answer).toContain('Rockets is on; syncing it next.')
})

test("a database source's tables: the agent lists them and turns them on and off, and can't add a source of them", async () => {
  const db = localTcpServer()
  const host = { host: '127.0.0.1', port: db.port }
  const script = [
    step({ tool: 'list_source_tables', input: { sourceId: 'shop' } }),
    step({
      tool: 'set_source_streams',
      input: { sourceId: 'shop', on: ['public.customers'], off: ['public.orders'] },
    }),
    step({ tool: 'set_source_streams', input: { sourceId: 'shop', off: ['public.customers'] } }),
    step({ tool: 'add_source', input: { connector: 'test_picking', name: 'Other', config: host } }),
    step({ text: 'Customers are read from the next sync.' }),
  ]
  const prompts: unknown[] = []
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      return script[prompts.length - 1]!
    },
  })
  const engine = await openTestEngine({
    connectors: allConnectors,
    networkAccess: 'private',
    languageModel: async () => model,
  })
  await engine.createSource(owner, {
    name: 'Shop',
    connector: 'test_picking',
    config: { ...host, tables: ['public.orders'] },
    confirmedHosts: [`127.0.0.1:${db.port}`],
  })

  await converse(engine, { messages: [user('Add the customers to the shop')] })

  const listed = toolOutput(prompts[1], 'list_source_tables').value as { tables: object[] }
  expect(listed.tables).toEqual([
    {
      table: 'public.orders',
      read: true,
      cursor: null,
      kind: 'table',
      estimatedRows: 1200,
      sizeBytes: 98_304,
      readable: true,
      hasPrimaryKey: true,
      replicaIdentity: 'carries the primary key',
      cursorCandidates: ['updated_at'],
    },
    {
      table: 'public.customers',
      read: false,
      cursor: null,
      kind: 'table',
      estimatedRows: 40,
      sizeBytes: 16_384,
      readable: true,
      hasPrimaryKey: true,
      replicaIdentity: 'carries the primary key',
      cursorCandidates: [],
    },
    {
      table: 'payroll.salaries',
      read: false,
      cursor: null,
      kind: 'table',
      estimatedRows: 'unknown',
      sizeBytes: 8192,
      readable: false,
      hasPrimaryKey: false,
      replicaIdentity: 'lacks the primary key',
      cursorCandidates: [],
    },
  ])
  expect(toolOutput(prompts[2], 'set_source_streams').value).toMatchObject({
    id: 'shop',
    tables: ['public.customers'],
  })
  expect(JSON.stringify(toolOutput(prompts[3], 'set_source_streams'))).toContain(
    'Keep at least one table of Shop',
  )
  expect((await engine.source(owner, 'shop')).config.tables).toEqual(['public.customers'])
  expect(JSON.stringify(toolOutput(prompts[4], 'add_source'))).toContain('Pick at least one table')
})

test("the agent proposes a database table's cursor column, says the user should confirm it is always set, and clears it", async () => {
  const db = localTcpServer()
  const host = { host: '127.0.0.1', port: db.port }
  const script = [
    step({
      tool: 'set_table_cursor',
      input: { sourceId: 'shop', table: 'public.orders', cursor: 'updated_at' },
    }),
    step({ tool: 'list_source_tables', input: { sourceId: 'shop' } }),
    step({ tool: 'set_table_cursor', input: { sourceId: 'shop', table: 'public.customers', cursor: 'id' } }),
    step({ tool: 'set_table_cursor', input: { sourceId: 'shop', table: 'public.orders', cursor: null } }),
    step({ text: 'Orders are read by snapshot again.' }),
  ]
  const prompts: unknown[] = []
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      return script[prompts.length - 1]!
    },
  })
  const engine = await openTestEngine({
    connectors: allConnectors,
    networkAccess: 'private',
    languageModel: async () => model,
  })
  await engine.createSource(owner, {
    name: 'Shop',
    connector: 'test_picking',
    config: { ...host, tables: ['public.orders'] },
    confirmedHosts: [`127.0.0.1:${db.port}`],
  })

  await converse(engine, { messages: [user('Sync only the orders that changed')] })

  const proposed = toolOutput(prompts[1], 'set_table_cursor').value as { note: string }
  expect(proposed).toMatchObject({ id: 'shop', table: 'public.orders', cursor: 'updated_at' })
  expect(proposed.note).toContain('Ask the user to confirm that every insert and update sets updated_at')
  const listed = toolOutput(prompts[2], 'list_source_tables').value as { tables: object[] }
  expect(listed.tables[0]).toMatchObject({ table: 'public.orders', read: true, cursor: 'updated_at' })
  expect(listed.tables[1]).toMatchObject({ table: 'public.customers', read: false, cursor: null })
  expect(JSON.stringify(toolOutput(prompts[3], 'set_table_cursor'))).toContain(
    "Shop doesn't read public.customers: turn it on with set_source_streams first",
  )
  expect(toolOutput(prompts[4], 'set_table_cursor').value).toMatchObject({
    table: 'public.orders',
    cursor: null,
  })
  expect((await engine.source(owner, 'shop')).config).not.toHaveProperty('cursors')
})

test('sync_status with waitSeconds returns when a running sync ends, and at the wait limit when it does not', async () => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let reads = 0
  const controlled = defineConnector({
    id: 'controlled',
    name: 'Controlled',
    version: '0.0.0',
    description: 'test',
    hosts: [],
    configFields: [],
    discover: async () => [
      { name: 'events', syncMode: 'incremental', primaryKey: ['id'], columns: { id: 'BIGINT' } },
    ],
    async *read(ctx) {
      const run = ++reads
      yield { type: 'records', records: [{ id: run }] }
      if (run === 1) {
        started.resolve()
        await release.promise
        return
      }
      await new Promise((_, reject) =>
        ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true }),
      )
    },
  })
  const prompts: unknown[] = []
  const script = [
    step({ tool: 'sync_source', input: { sourceId: 'controlled' } }),
    step({ tool: 'sync_status', input: { sourceId: 'controlled', waitSeconds: 30 } }),
    step({ tool: 'sync_source', input: { sourceId: 'controlled' } }),
    step({ tool: 'sync_status', input: { sourceId: 'controlled', waitSeconds: 0.05 } }),
    step({ tool: 'stop_sync', input: { sourceId: 'controlled' } }),
    step({ text: 'Done waiting.' }),
  ]
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      return script[prompts.length - 1]!
    },
  })
  const engine = await openTestEngine({
    ...inProcess([controlled]),
    blank: true,
    languageModel: async () => model,
  })
  await workspaceOf(engine).saveSource({
    id: 'controlled',
    name: 'Controlled',
    connector: 'controlled',
    config: {},
  })

  void started.promise.then(() => release.resolve())
  const turn = await converse(engine, { messages: [user('Sync and wait')] })

  expect(turn.answer).toContain('Done waiting.')
  const system = (prompts[0] as { role: string; content: string }[]).find((m) => m.role === 'system')!.content
  expect(system).toContain('waitSeconds')

  const waitedUntilDone = toolOutput(prompts[2], 'sync_status').value as Record<string, unknown>[]
  expect(waitedUntilDone).toEqual([
    expect.objectContaining({
      id: 'controlled',
      syncing: false,
      lastSync: expect.objectContaining({ status: 'succeeded', records: 1 }),
    }),
  ])

  const waitedUntilCap = toolOutput(prompts[4], 'sync_status').value as Record<string, unknown>[]
  expect(waitedUntilCap).toEqual([
    expect.objectContaining({
      id: 'controlled',
      syncing: true,
      progress: expect.objectContaining({ streamsTotal: 1 }),
    }),
  ])
})

test('stopping a turn ends a waiting sync_status immediately', async () => {
  const entered = Promise.withResolvers<void>()
  const held = defineConnector({
    id: 'held',
    name: 'Held',
    version: '0.0.0',
    description: 'test',
    hosts: [],
    configFields: [],
    discover: async () => [
      { name: 'events', syncMode: 'incremental', primaryKey: ['id'], columns: { id: 'BIGINT' } },
    ],
    async *read(ctx) {
      yield { type: 'records', records: [{ id: 1 }] }
      entered.resolve()
      await new Promise((_, reject) =>
        ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true }),
      )
    },
  })
  let calls = 0
  const script = [
    step({ tool: 'sync_status', input: { sourceId: 'held', waitSeconds: 60 } }),
    step({ text: 'Never reached.' }),
  ]
  const model = new MockLanguageModelV4({
    doStream: async () => script[calls++]!,
  })
  const engine = await openTestEngine({ ...inProcess([held]), blank: true, languageModel: async () => model })
  await workspaceOf(engine).saveSource({ id: 'held', name: 'Held', connector: 'held', config: {} })
  await engine.startSync(owner, 'held')
  await entered.promise

  const waitStarted = Promise.withResolvers<void>()
  const origWait = engine.waitForSync.bind(engine)
  engine.waitForSync = async (principal, sourceId, waitMs, signal) => {
    waitStarted.resolve()
    return origWait(principal, sourceId, waitMs, signal)
  }

  const stop = new AbortController()
  const startedAt = performance.now()
  const turn = await engine.streamAgentTurn(owner, {
    messages: [user('Wait for the sync')],
    signal: stop.signal,
  })
  const reading = Array.fromAsync(turn.stream)
  await waitStarted.promise
  stop.abort()
  await reading
  await turn.ended
  const elapsedMs = performance.now() - startedAt

  expect(elapsedMs).toBeLessThan(5_000)
  await engine.stopSync(owner, 'held')
})
