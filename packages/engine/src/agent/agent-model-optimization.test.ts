import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { defineConnector } from '@etlo/connector-sdk'
import type { ModelCheckInput } from '../shared/model-checks.ts'
import {
  cleanup,
  duckdbOf,
  inProcess,
  onCleanup,
  openTestEngine,
  owner,
  workspaceOf,
} from '../testing/harness.ts'
import { converse, scriptedModel, step, toolOutput, user } from './agent-fixtures.ts'

afterEach(cleanup)

const ORDERS_SQL =
  "select * from (values (1, date '2026-01-01', 100.0), (2, date '2026-01-02', 50.0)) t(id, order_date, amount)"
const UPDATED_ORDERS_SQL =
  "select * from (values (1, date '2026-01-01', 120.0), (2, date '2026-01-02', 50.0)) t(id, order_date, amount)"
const UNIQUE_ID: ModelCheckInput = { id: 'unique_id', kind: 'unique', columns: ['id'] }

function eventsConnector(getBatch: () => Record<string, unknown>[]) {
  return defineConnector({
    id: 'analytics',
    name: 'Analytics',
    version: '0.1.0',
    description: 'Wide event stream for optimization tests',
    hosts: [],
    configFields: [],
    async discover() {
      return [
        {
          name: 'events',
          primaryKey: ['id'],
          syncMode: 'incremental',
          cursorField: 'updated_at',
          columns: {
            id: 'BIGINT',
            event_date: 'DATE',
            category: 'VARCHAR',
            amount: 'BIGINT',
            notes: 'VARCHAR',
            updated_at: 'TIMESTAMP',
          },
        },
      ]
    },
    async *read() {
      const records = getBatch()
      if (records.length > 0) yield { type: 'records', records }
    },
  })
}

describe('agent save_model partitionBy lifecycle', () => {
  test('writes, surfaces, preserves, and clears partitionBy across save_model, get_model, and get_project', async () => {
    const { model, prompts } = scriptedModel([
      step({
        tool: 'save_model',
        input: { name: 'orders', sql: ORDERS_SQL, partitionBy: 'order_date' },
      }),
      step({ tool: 'get_model', input: { name: 'orders' } }),
      step({ tool: 'get_project', input: {} }),
      step({
        tool: 'save_model',
        input: { name: 'orders', sql: UPDATED_ORDERS_SQL, checks: [UNIQUE_ID] },
      }),
      step({ tool: 'get_model', input: { name: 'orders' } }),
      step({
        tool: 'save_model',
        input: { name: 'orders', sql: UPDATED_ORDERS_SQL, checks: [] },
      }),
      step({ tool: 'get_model', input: { name: 'orders' } }),
      step({
        tool: 'save_model',
        input: { name: 'orders', sql: UPDATED_ORDERS_SQL, partitionBy: null },
      }),
      step({ tool: 'get_model', input: { name: 'orders' } }),
      step({ text: 'Done.' }),
    ])
    const engine = await openTestEngine({ languageModel: async () => model })

    await converse(engine, { messages: [user('Create and manage partitioned orders')] })

    const jsonPath = join(workspaceOf(engine).root, 'models', 'orders.json')
    expect(toolOutput(prompts[1], 'save_model').value).toMatchObject({
      table: 'models.orders',
      rows: 2,
      partitionBy: 'order_date',
    })
    expect(toolOutput(prompts[2], 'get_model').value).toMatchObject({
      name: 'orders',
      partitionBy: 'order_date',
      checks: [],
      checkStatus: 'none',
    })
    const project = toolOutput(prompts[3], 'get_project').value as { models: unknown[] }
    expect(project.models).toContainEqual(
      expect.objectContaining({ name: 'orders', partitionBy: 'order_date' }),
    )

    expect(toolOutput(prompts[4], 'save_model').value).toMatchObject({
      partitionBy: 'order_date',
      checks: { status: 'passing' },
    })
    expect(toolOutput(prompts[5], 'get_model').value).toMatchObject({
      name: 'orders',
      partitionBy: 'order_date',
      checkStatus: 'passing',
      checks: [{ id: 'unique_id', kind: 'unique', columns: ['id'], onFail: 'block' }],
    })

    expect(toolOutput(prompts[7], 'get_model').value).toMatchObject({
      name: 'orders',
      partitionBy: 'order_date',
      checks: [],
      checkStatus: 'none',
    })

    const cleared = toolOutput(prompts[9], 'get_model').value as Record<string, unknown>
    expect(cleared.partitionBy).toBeUndefined()
    expect(cleared.checks).toEqual([])
    expect(existsSync(jsonPath)).toBe(false)
  })

  test('refuses malformed, injection, non-existent, and non-date partitionBy without writing files or breaking existing models', async () => {
    const { model, prompts } = scriptedModel([
      step({
        tool: 'save_model',
        input: { name: 'bad_inject', sql: ORDERS_SQL, partitionBy: 'order_date; drop table models.victim' },
      }),
      step({
        tool: 'save_model',
        input: { name: 'bad_missing', sql: ORDERS_SQL, partitionBy: 'no_such_col' },
      }),
      step({
        tool: 'save_model',
        input: { name: 'bad_type', sql: ORDERS_SQL, partitionBy: 'amount' },
      }),
      step({
        tool: 'save_model',
        input: { name: 'orders', sql: 'select id, amount from (values (1, 10.0)) t(id, amount)' },
      }),
      step({ text: 'Refused invalid partitionBy values.' }),
    ])
    const engine = await openTestEngine({ languageModel: async () => model })
    await engine.saveModel(owner, 'victim', 'select 1 as id')
    await engine.saveModel(owner, 'orders', ORDERS_SQL, { partitionBy: 'order_date' })
    const root = workspaceOf(engine).root
    const ordersSqlBefore = await readFile(join(root, 'models', 'orders.sql'), 'utf8')
    const ordersJsonBefore = await readFile(join(root, 'models', 'orders.json'), 'utf8')

    await converse(engine, { messages: [user('Try bad partitionBy inputs')] })

    expect(toolOutput(prompts[1], 'save_model').type).toBe('error-text')
    expect(String(toolOutput(prompts[1], 'save_model').value)).toContain('plain column name')

    expect(toolOutput(prompts[2], 'save_model').type).toBe('error-text')
    expect(String(toolOutput(prompts[2], 'save_model').value)).toContain('no column named "no_such_col"')

    expect(toolOutput(prompts[3], 'save_model').type).toBe('error-text')
    expect(String(toolOutput(prompts[3], 'save_model').value)).toContain('not DATE or TIMESTAMP')

    expect(toolOutput(prompts[4], 'save_model').type).toBe('error-text')
    expect(String(toolOutput(prompts[4], 'save_model').value)).toContain('no column named "order_date"')

    for (const bad of ['bad_inject', 'bad_missing', 'bad_type']) {
      expect(existsSync(join(root, 'models', `${bad}.sql`))).toBe(false)
      expect(existsSync(join(root, 'models', `${bad}.json`))).toBe(false)
    }
    expect(await readFile(join(root, 'models', 'orders.sql'), 'utf8')).toBe(ordersSqlBefore)
    expect(await readFile(join(root, 'models', 'orders.json'), 'utf8')).toBe(ordersJsonBefore)
    expect((await engine.query(owner, 'select id from models.victim')).rows).toEqual([{ id: 1 }])
    expect((await engine.query(owner, 'select count(*) as n from models.orders')).rows).toEqual([{ n: 2 }])
  })
})

describe('agent-authored models trigger incremental rebuilds and unread-column skips', () => {
  test('agent-created partitionBy model runs incremental partition rebuild on subsequent source sync', async () => {
    let batch: Record<string, unknown>[] = [
      {
        id: 1,
        event_date: '2026-01-01',
        category: 'a',
        amount: 10,
        notes: 'v1',
        updated_at: '2026-01-01T00:00:00Z',
      },
      {
        id: 2,
        event_date: '2026-01-02',
        category: 'a',
        amount: 20,
        notes: 'v1',
        updated_at: '2026-01-02T00:00:00Z',
      },
    ]
    const dailySql =
      'select event_date, category, sum(amount) as total from analytics.events group by event_date, category'
    const { model } = scriptedModel([
      step({
        tool: 'save_model',
        input: { name: 'daily_revenue', sql: dailySql, partitionBy: 'event_date' },
      }),
      step({ text: 'Created partitioned daily_revenue.' }),
    ])
    const engine = await openTestEngine({
      ...inProcess([eventsConnector(() => batch)]),
      languageModel: async () => model,
    })
    await workspaceOf(engine).saveSource({
      id: 'analytics',
      name: 'Analytics',
      connector: 'analytics',
      config: {},
    })
    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')

    await converse(engine, { messages: [user('Create a partitioned daily revenue model')] })

    const sidecar = JSON.parse(
      await readFile(join(workspaceOf(engine).root, 'models', 'daily_revenue.json'), 'utf8'),
    ) as { partitionBy: string }
    expect(sidecar).toEqual({ partitionBy: 'event_date' })

    const db = duckdbOf(engine)
    const fullSpy = spyOn(db, 'stageModel')
    const incSpy = spyOn(db, 'stageIncrementalModel')
    onCleanup(() => {
      fullSpy.mockRestore()
      incSpy.mockRestore()
    })

    batch = [
      {
        id: 3,
        event_date: '2026-01-02',
        category: 'a',
        amount: 35,
        notes: 'v2',
        updated_at: '2026-01-03T00:00:00Z',
      },
    ]
    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')

    expect(fullSpy.mock.calls.map(([name]) => name)).not.toContain('daily_revenue')
    expect(incSpy.mock.calls.map(([name]) => name)).toEqual(['daily_revenue'])
    expect(incSpy.mock.calls[0]![2]).toContain('2026-01-02')
    expect(incSpy.mock.calls[0]![2]).not.toContain('2026-01-01')
    expect(
      (await engine.query(owner, 'select event_date, category, total from models.daily_revenue order by 1'))
        .rows,
    ).toEqual([
      { event_date: '2026-01-01', category: 'a', total: 10 },
      { event_date: '2026-01-02', category: 'a', total: 55 },
    ])
  })

  test('agent-created explicit-column model skips rebuild when an upstream sync changes only an unread column', async () => {
    let batch: Record<string, unknown>[] = [
      {
        id: 1,
        event_date: '2026-01-01',
        category: 'a',
        amount: 10,
        notes: 'initial',
        updated_at: '2026-01-01T00:00:00Z',
      },
      {
        id: 2,
        event_date: '2026-01-02',
        category: 'b',
        amount: 20,
        notes: 'initial',
        updated_at: '2026-01-02T00:00:00Z',
      },
    ]
    const { model } = scriptedModel([
      step({
        tool: 'save_model',
        input: {
          name: 'event_totals',
          sql: 'select category, sum(amount) as total from analytics.events group by category',
        },
      }),
      step({ text: 'Created explicit-column event_totals.' }),
    ])
    const engine = await openTestEngine({
      ...inProcess([eventsConnector(() => batch)]),
      languageModel: async () => model,
    })
    await workspaceOf(engine).saveSource({
      id: 'analytics',
      name: 'Analytics',
      connector: 'analytics',
      config: {},
    })
    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')

    await converse(engine, { messages: [user('Create event_totals projecting only category and amount')] })

    const db = duckdbOf(engine)
    const fullSpy = spyOn(db, 'stageModel')
    const incSpy = spyOn(db, 'stageIncrementalModel')
    onCleanup(() => {
      fullSpy.mockRestore()
      incSpy.mockRestore()
    })

    batch = [
      {
        id: 1,
        event_date: '2026-01-01',
        category: 'a',
        amount: 10,
        notes: 'edited unrelated note',
        updated_at: '2026-01-05T00:00:00Z',
      },
    ]
    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')

    expect(fullSpy.mock.calls.map(([name]) => name)).not.toContain('event_totals')
    expect(incSpy.mock.calls.map(([name]) => name)).not.toContain('event_totals')
    expect(
      (await engine.query(owner, 'select category, total from models.event_totals order by 1')).rows,
    ).toEqual([
      { category: 'a', total: 10 },
      { category: 'b', total: 20 },
    ])
  })
})
