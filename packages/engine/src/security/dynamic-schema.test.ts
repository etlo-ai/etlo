import { afterEach, describe, expect, test } from 'bun:test'
import { defineConnector, type StreamSchema } from '@etlo/connector-sdk'
import {
  cleanup,
  duckdbOf,
  inProcess,
  metaOf,
  openTestEngine,
  owner,
  recordingLogger,
  saveSourceSecrets,
  workspaceOf,
} from '../testing/harness.ts'
import { localServer } from './fixtures.ts'

afterEach(cleanup)

describe('dynamic schema security', () => {
  test('a metadata endpoint returning a column named with a secret (raw, mixed-case, lowercased, or normalized) fails before reading data and masks the secret', async () => {
    const secret = 'mySecretToken99'
    const cases = [
      { id: 'raw', fieldName: `field_${secret}` },
      { id: 'lower', fieldName: `field_${secret.toLowerCase()}` },
      { id: 'upper', fieldName: `field_${secret.toUpperCase()}` },
      { id: 'mixed', fieldName: 'field_MySecretToken99' },
      { id: 'snake', fieldName: 'field_my_secret_token99' },
    ]
    for (const { id, fieldName } of cases) {
      const { log, lines } = recordingLogger()
      const engine = await openTestEngine({ allowPrivateNetwork: true, log })
      let dataReads = 0
      const server = localServer((request) => {
        const url = new URL(request.url)
        if (url.pathname === '/fields') return Response.json([{ name: fieldName, type: 'string' }])
        dataReads++
        return Response.json([{ id: 1 }])
      })
      await engine.saveConnector(owner, {
        id,
        name: id,
        hosts: ['127.0.0.1'],
        baseUrl: `http://127.0.0.1:${server.port}`,
        config: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
        auth: { type: 'bearer', token: '{{ secrets.token }}' },
        streams: [
          {
            name: 'field_meta',
            hidden: true,
            path: '/fields',
            schema: { type: 'object', properties: { name: { type: 'string' } } },
          },
          {
            name: 'item',
            path: '/items',
            schema: { type: 'object', properties: { id: { type: 'integer' } } },
            schemaFrom: {
              stream: 'field_meta',
              name: '{{ record.name }}',
              type: '{{ record.type }}',
            },
          },
        ],
      })
      await workspaceOf(engine).saveSource({ id, name: id, connector: id, config: {} })
      await saveSourceSecrets(engine, id, { token: secret })

      const outcome = await engine.sync(owner, id)
      expect(outcome).toMatchObject({ status: 'failed', records: 0 })
      expect(dataReads).toBe(0)
      expect(outcome.error).toContain('secret value')
      const stored = metaOf(engine).syncRuns.latestRuns()
      for (const text of [outcome.error ?? '', JSON.stringify(stored), ...lines.map((l) => l.message)]) {
        expect(text.toLowerCase()).not.toContain(secret.toLowerCase())
        expect(text.toLowerCase()).not.toContain('my_secret_token99')
      }
    }
  })

  test('the runner refuses any connector that discovers a column named with a secret value', async () => {
    const secret = 'DISCOVEREDCOLSECRET77'
    const { log, lines } = recordingLogger()
    let readCalled = false
    const leaky = defineConnector({
      id: 'leaky_col',
      name: 'Leaky Column',
      version: '0.0.0',
      description: 'test',
      hosts: [],
      configFields: [{ key: 'token', label: 'Token', type: 'secret' }],
      discover: async (ctx): Promise<StreamSchema[]> => [
        {
          name: 'items',
          primaryKey: ['id'],
          columns: { id: 'BIGINT', [`col_${String(ctx.secrets.token).toLowerCase()}`]: 'VARCHAR' },
          syncMode: 'snapshot',
        },
      ],
      async *read() {
        readCalled = true
        yield { type: 'records', records: [{ id: 1 }] }
      },
    })
    const engine = await openTestEngine({ ...inProcess([leaky]), log })
    await workspaceOf(engine).saveSource({
      id: 'leaky_col',
      name: 'Leaky Column',
      connector: 'leaky_col',
      config: {},
    })
    await saveSourceSecrets(engine, 'leaky_col', { token: secret })

    const outcome = await engine.sync(owner, 'leaky_col')
    expect(outcome).toMatchObject({ status: 'failed', records: 0 })
    expect(readCalled).toBe(false)
    expect(outcome.error).toContain('col_***')
    const stored = metaOf(engine).syncRuns.latestRuns()
    for (const text of [outcome.error ?? '', JSON.stringify(stored), ...lines.map((l) => l.message)]) {
      expect(text).not.toContain(secret)
      expect(text).not.toContain(secret.toLowerCase())
    }
  })

  test('saveConnector refuses secrets in schemaFrom expressions and schemaFrom on browser transport', async () => {
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const secretInFrom = await engine.saveConnector(owner, {
      id: 'bad_from',
      name: 'Bad From',
      hosts: ['127.0.0.1'],
      baseUrl: 'http://127.0.0.1',
      config: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
      auth: { type: 'bearer', token: '{{ secrets.token }}' },
      streams: [
        {
          name: 'item',
          path: '/items',
          schema: { type: 'object', properties: {} },
          schemaFrom: { from: '{{ [secrets.token] }}', name: '{{ record }}' },
        },
      ],
    })
    expect(secretInFrom.result).toEqual({
      saved: false,
      errors: [expect.stringContaining('reads secrets')],
    })

    const browserSchemaFrom = await engine.saveConnector(owner, {
      id: 'bad_browser',
      name: 'Bad Browser',
      transport: 'browser',
      hosts: ['example.com'],
      baseUrl: 'https://example.com',
      browser: { startPage: 'https://example.com' },
      streams: [
        {
          name: 'fields',
          hidden: true,
          path: '/fields',
          schema: { type: 'object', properties: { name: { type: 'string' } } },
        },
        {
          name: 'item',
          path: '/items',
          schema: { type: 'object', properties: {} },
          schemaFrom: { stream: 'fields', name: '{{ record.name }}' },
        },
      ],
    })
    expect(browserSchemaFrom.result).toEqual({
      saved: false,
      errors: [expect.stringContaining('transport "http"')],
    })
  })
})

describe('evolved column security', () => {
  test('an evolved column name containing a source secret is refused, lands no secret column, and leaks nothing', async () => {
    const secret = 'MySecretKey123'
    const lower = secret.toLowerCase()
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const server = localServer(() => Response.json([{ id: 1, [`token_${lower}`]: 'val' }]))
    await engine.saveConnector(owner, {
      id: 'echoing_evolve',
      name: 'Echoing Evolve',
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${server.port}`,
      config: [{ key: 'key', label: 'API key', type: 'secret', required: true }],
      streams: [
        {
          name: 'item',
          path: '/items',
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
          schemaDrift: 'evolve',
        },
      ],
    })
    await workspaceOf(engine).saveSource({
      id: 'echoing_evolve',
      name: 'Echoing Evolve',
      connector: 'echoing_evolve',
      config: {},
    })
    await saveSourceSecrets(engine, 'echoing_evolve', { key: secret })

    const outcome = await engine.sync(owner, 'echoing_evolve')
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('secret')
    expect(outcome.error).not.toContain(secret)
    expect(outcome.error?.toLowerCase()).not.toContain(lower)

    const columns = await duckdbOf(engine).select(
      `select column_name from information_schema.columns where table_schema = 'echoing_evolve' and table_name = 'item'`,
      100,
    )
    expect(JSON.stringify(columns.rows).toLowerCase()).not.toContain(lower)

    const trace = metaOf(engine).syncRuns.trace('echoing_evolve')
    expect(JSON.stringify(trace).toLowerCase()).not.toContain(lower)
    const history = await engine.syncHistory(owner, 'echoing_evolve', 1)
    expect(JSON.stringify(history).toLowerCase()).not.toContain(lower)
  })

  test('the sync engine itself refuses a schema message whose normalized column name contains a source secret', async () => {
    const secret = 'SUPERSECRETKEY123'
    const normalized = secret.toLowerCase()
    const leaky = defineConnector({
      id: 'leaky_schema',
      name: 'Leaky Schema',
      version: '1.0.0',
      description: 'test',
      hosts: [],
      configFields: [{ key: 'key', label: 'API key', type: 'secret', required: true }],
      discover: async () => [
        {
          name: 'item',
          primaryKey: ['id'],
          columns: { id: 'BIGINT' },
          syncMode: 'snapshot',
          evolvesColumns: true,
        },
      ],
      async *read() {
        yield { type: 'schema', addColumns: { [`col_${normalized}`]: 'VARCHAR' } }
        yield { type: 'records', records: [{ id: 1, [`col_${normalized}`]: 'x' }] }
      },
    })
    const engine = await openTestEngine(inProcess([leaky]))
    await workspaceOf(engine).saveSource({
      id: 'leaky_schema',
      name: 'Leaky Schema',
      connector: 'leaky_schema',
      config: {},
    })
    await saveSourceSecrets(engine, 'leaky_schema', { key: secret })

    const outcome = await engine.sync(owner, 'leaky_schema')
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('secret')
    expect(outcome.error?.toLowerCase()).not.toContain(normalized)

    const columns = await duckdbOf(engine).select(
      `select column_name from information_schema.columns where table_schema = 'leaky_schema' and table_name = 'item'`,
      100,
    )
    expect(JSON.stringify(columns.rows).toLowerCase()).not.toContain(normalized)
  })
})
