import { afterEach, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ModelCheckInput } from '../shared/model-checks.ts'
import {
  anyoneAs,
  cleanup,
  historyOf,
  openTestEngine,
  owner,
  serveTestEngine,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'
import { converse, scriptedModel, step, toolOutput, user } from './agent-fixtures.ts'

afterEach(cleanup)

const TWO_ORDERS = "select * from (values (1, 'ana', 100.0), (2, 'bo', 50.0)) t(id, owner, amount)"
const DUPLICATE_ORDERS =
  "select * from (values (1, 'ana', 100.0), (1, 'ana', 200.0), (2, 'bo', 50.0), (2, 'bo', 60.0), (3, 'cy', 10.0), (3, 'cy', 20.0), (4, 'di', 5.0), (4, 'di', 6.0)) t(id, owner, amount)"

const UNIQUE_ID: ModelCheckInput = { id: 'unique_id', kind: 'unique', columns: ['id'] }
const NOT_NULL_AMOUNT: ModelCheckInput = { id: 'not_null_amount', kind: 'not_null', columns: ['amount'] }

test('save_model writes, preserves, and removes model checks atomically with SQL, and get_model / get_project expose them', async () => {
  const { model, prompts } = scriptedModel([
    step({
      tool: 'save_model',
      input: { name: 'orders', sql: TWO_ORDERS, checks: [UNIQUE_ID, NOT_NULL_AMOUNT] },
    }),
    step({ tool: 'get_model', input: { name: 'orders' } }),
    step({ tool: 'get_project', input: {} }),
    step({
      tool: 'save_model',
      input: {
        name: 'orders',
        sql: "select * from (values (1, 'ana', 120.0), (2, 'bo', 50.0)) t(id, owner, amount)",
      },
    }),
    step({ tool: 'get_model', input: { name: 'orders' } }),
    step({ tool: 'save_model', input: { name: 'orders', sql: TWO_ORDERS, checks: [] } }),
    step({ tool: 'get_model', input: { name: 'orders' } }),
    step({ text: 'Done.' }),
  ])
  const engine = await openTestEngine({ blank: true, languageModel: async () => model })

  const { turnId } = await converse(engine, { messages: [user('Create orders with checks')] })

  const firstSave = toolOutput(prompts[1], 'save_model').value as Record<string, unknown>
  expect(firstSave).toMatchObject({
    table: 'models.orders',
    rows: 2,
    checks: {
      status: 'passing',
      outcomes: [
        { id: 'unique_id', kind: 'unique', onFail: 'block', status: 'passed' },
        { id: 'not_null_amount', kind: 'not_null', onFail: 'block', status: 'passed' },
      ],
    },
  })

  expect(toolOutput(prompts[2], 'get_model').value).toMatchObject({
    name: 'orders',
    sql: `${TWO_ORDERS}\n`,
    checkStatus: 'passing',
    checks: [
      { id: 'unique_id', kind: 'unique', columns: ['id'], onFail: 'block' },
      { id: 'not_null_amount', kind: 'not_null', columns: ['amount'], onFail: 'block' },
    ],
  })

  const project = toolOutput(prompts[3], 'get_project').value as { models: unknown[] }
  expect(project.models).toContainEqual(
    expect.objectContaining({
      name: 'orders',
      checkStatus: 'passing',
      checks: [
        { id: 'unique_id', kind: 'unique', onFail: 'block' },
        { id: 'not_null_amount', kind: 'not_null', onFail: 'block' },
      ],
    }),
  )

  const preserved = toolOutput(prompts[5], 'get_model').value as { checks: unknown[]; checkStatus: string }
  expect(preserved.checkStatus).toBe('passing')
  expect(preserved.checks).toHaveLength(2)

  const cleared = toolOutput(prompts[7], 'get_model').value as { checks: unknown[]; checkStatus: string }
  expect(cleared.checkStatus).toBe('none')
  expect(cleared.checks).toEqual([])
  expect(existsSync(join(workspaceOf(engine).root, 'models', 'orders.json'))).toBe(false)

  const entries = await historyOf(engine).timeline(10)
  const turnEntry = entries.find((entry) => entry.turnId === turnId)
  expect(turnEntry).toBeDefined()
})

test('own blocking check failure during save_model rolls back both sql and json, returns up to 3 sample rows, and lets the agent fix and retry', async () => {
  const { model, prompts } = scriptedModel([
    step({
      tool: 'save_model',
      input: { name: 'orders', sql: DUPLICATE_ORDERS, checks: [UNIQUE_ID] },
    }),
    step({
      tool: 'save_model',
      input: { name: 'orders', sql: TWO_ORDERS, checks: [UNIQUE_ID] },
    }),
    step({ text: 'Deduplicated orders and saved with unique_id.' }),
  ])
  const engine = await openTestEngine({ blank: true, languageModel: async () => model })

  await converse(engine, { messages: [user('Build orders with a unique id check')] })

  const failed = toolOutput(prompts[1], 'save_model')
  expect(failed.type).toBe('error-text')
  const errorText = String(failed.value)
  expect(errorText).toContain('unique_id')
  expect(errorText).toContain('4 offending rows')
  const sampleMatch = /sample rows: (\[.*\])/.exec(errorText)
  expect(sampleMatch).not.toBeNull()
  const samples = JSON.parse(sampleMatch![1]!) as unknown[]
  expect(samples).toHaveLength(3)

  const succeeded = toolOutput(prompts[2], 'save_model')
  expect(succeeded.type).toBe('json')
  expect((await engine.query(owner, 'select count(*) as n from models.orders')).rows).toEqual([{ n: 2 }])
})

test('own blocking check failure on an existing model rolls back both sql and json to the previous committed versions', async () => {
  const { model, prompts } = scriptedModel([
    step({
      tool: 'save_model',
      input: { name: 'orders', sql: DUPLICATE_ORDERS, checks: [UNIQUE_ID, NOT_NULL_AMOUNT] },
    }),
    step({ text: 'Could not save because ids were duplicated.' }),
  ])
  const engine = await openTestEngine({ blank: true, languageModel: async () => model })
  await engine.saveModel(owner, 'orders', TWO_ORDERS, { checks: [UNIQUE_ID] })

  const sqlPath = join(workspaceOf(engine).root, 'models', 'orders.sql')
  const jsonPath = join(workspaceOf(engine).root, 'models', 'orders.json')
  const sqlBefore = await readFile(sqlPath, 'utf8')
  const jsonBefore = await readFile(jsonPath, 'utf8')

  await converse(engine, { messages: [user('Change orders')] })

  expect(toolOutput(prompts[1], 'save_model').type).toBe('error-text')
  expect(await readFile(sqlPath, 'utf8')).toBe(sqlBefore)
  expect(await readFile(jsonPath, 'utf8')).toBe(jsonBefore)
  expect((await engine.query(owner, 'select count(*) as n from models.orders')).rows).toEqual([{ n: 2 }])
})

test('saving an upstream model that breaks a downstream blocking check succeeds, keeps the downstream live table intact, and reports the failure alongside failingModels', async () => {
  const { model, prompts } = scriptedModel([
    step({
      tool: 'save_model',
      input: { name: 'orders', sql: DUPLICATE_ORDERS },
    }),
    step({ text: 'Upstream saved; downstream order_summary failed its blocking check.' }),
  ])
  const engine = await openTestEngine({ blank: true, languageModel: async () => model })
  await engine.saveModel(owner, 'orders', TWO_ORDERS)
  await engine.saveModel(owner, 'order_summary', 'select id, amount from models.orders', {
    checks: [UNIQUE_ID],
  })

  await converse(engine, { messages: [user('Update orders')] })

  const result = toolOutput(prompts[1], 'save_model')
  expect(result.type).toBe('json')
  const value = result.value as {
    table: string
    rows: number
    valueChanges: { failingModels: { name: string; error: string }[] }
    downstreamChecks: {
      model: string
      status: string
      heldLive: boolean
      checks: { id: string; status: string; offendingCount: number; sampleRows: unknown[] }[]
    }[]
  }
  expect(value.table).toBe('models.orders')
  expect(value.rows).toBe(8)
  expect(value.valueChanges.failingModels).toEqual([
    { name: 'order_summary', error: expect.stringContaining('unique_id') },
  ])
  expect(value.downstreamChecks).toEqual([
    expect.objectContaining({
      model: 'order_summary',
      status: 'blocked',
      heldLive: true,
      checks: [
        expect.objectContaining({
          id: 'unique_id',
          status: 'failed',
          offendingCount: 4,
          sampleRows: expect.arrayContaining([expect.objectContaining({ duplicate_count: 2 })]),
        }),
      ],
    }),
  ])
  expect(value.downstreamChecks[0]!.checks[0]!.sampleRows).toHaveLength(3)

  const liveRows = (await engine.query(owner, 'select id, amount from models.order_summary order by id')).rows
  expect(liveRows).toEqual([
    { id: 1, amount: 100 },
    { id: 2, amount: 50 },
  ])
})

test('get_model and get_project surface an unreadable sidecar error without breaking other models', async () => {
  const { model, prompts } = scriptedModel([
    step({ tool: 'get_model', input: { name: 'orders' } }),
    step({ tool: 'get_project', input: {} }),
    step({ text: 'The checks file is unreadable.' }),
  ])
  const engine = await openTestEngine({ blank: true, languageModel: async () => model })
  await engine.saveModel(owner, 'orders', TWO_ORDERS)
  await writeFile(join(workspaceOf(engine).root, 'models', 'orders.json'), '{not json')

  await converse(engine, { messages: [user('Inspect orders')] })

  expect(toolOutput(prompts[1], 'get_model').value).toMatchObject({
    name: 'orders',
    checkStatus: 'blocked',
    sidecarError: expect.stringContaining('models/orders.json'),
  })
  const project = toolOutput(prompts[2], 'get_project').value as { models: unknown[] }
  expect(project.models).toContainEqual(
    expect.objectContaining({
      name: 'orders',
      checkStatus: 'blocked',
      sidecarError: expect.stringContaining('models/orders.json'),
    }),
  )
})

test('turn tracking records added, removed, downgraded, and edited checks outside git and exposes them on the turn summary route', async () => {
  const validOwner: ModelCheckInput = {
    id: 'valid_owner',
    kind: 'accepted_values',
    column: 'owner',
    values: ['ana', 'bo'],
    onFail: 'warn',
  }
  const addedCheck: ModelCheckInput = {
    id: 'positive_amount',
    kind: 'sql',
    sql: 'select 1 from {{this}} where amount <= 0',
    onFail: 'block',
  }
  const { model } = scriptedModel([
    step({
      tool: 'save_model',
      input: {
        name: 'orders',
        sql: TWO_ORDERS,
        checks: [
          { ...UNIQUE_ID, onFail: 'warn' },
          { ...validOwner, values: ['ana', 'bo', 'cy'] },
          addedCheck,
        ],
      },
    }),
    step({ text: 'Updated orders checks.' }),
  ])
  const engine = await openTestEngine({ blank: true, languageModel: async () => model })
  await engine.saveModel(owner, 'orders', TWO_ORDERS, {
    checks: [UNIQUE_ID, NOT_NULL_AMOUNT, validOwner],
  })

  const { turnId } = await converse(engine, { messages: [user('Adjust orders checks')] })

  const server = serveTestEngine(engine, 't', anyoneAs(viewer))
  const response = await fetch(`http://127.0.0.1:${server.port}/api/turns/${turnId}/value-changes`, {
    headers: { authorization: 'Bearer t' },
  })
  expect(response.status).toBe(200)
  const summary = await response.json()
  expect(summary).toMatchObject({
    kind: 'kept',
    changes: {
      checkChanges: {
        added: [{ model: 'orders', id: 'positive_amount', kind: 'sql', onFail: 'block' }],
        removed: [{ model: 'orders', id: 'not_null_amount', kind: 'not_null', onFail: 'block' }],
        downgraded: [{ model: 'orders', id: 'unique_id', kind: 'unique', from: 'block', to: 'warn' }],
        edited: [{ model: 'orders', id: 'valid_owner', kind: 'accepted_values', onFail: 'warn' }],
      },
    },
  })

  const root = workspaceOf(engine).root
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  const projectFiles = entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => !path.startsWith(join(root, '.git')) && !/\.(duckdb|sqlite)/.test(path))
  const contents = await Promise.all(projectFiles.map((path) => readFile(path, 'utf8')))
  for (const text of contents) {
    expect(text).not.toContain('downgraded')
    expect(text).not.toContain('checkChanges')
  }
})

test('a turn that only removes a check without changing SQL or widgets still records checkChanges on the turn summary', async () => {
  const { model } = scriptedModel([
    step({ tool: 'save_model', input: { name: 'orders', sql: TWO_ORDERS, checks: null } }),
    step({ text: 'Removed all checks from orders.' }),
  ])
  const engine = await openTestEngine({ blank: true, languageModel: async () => model })
  await engine.saveModel(owner, 'orders', TWO_ORDERS, { checks: [UNIQUE_ID] })

  const { turnId } = await converse(engine, { messages: [user('Remove checks from orders')] })

  expect(await engine.keptValueChanges(owner, turnId)).toMatchObject({
    kind: 'kept',
    changes: {
      changed: [],
      checkChanges: {
        added: [],
        removed: [{ model: 'orders', id: 'unique_id', kind: 'unique', onFail: 'block' }],
        downgraded: [],
        edited: [],
      },
    },
  })
})

test('reverting a check edit in the same turn or rolling back on blocking failure records nothing to show', async () => {
  const { model: revertedModel } = scriptedModel([
    step({ tool: 'save_model', input: { name: 'orders', sql: TWO_ORDERS, checks: [] } }),
    step({ tool: 'save_model', input: { name: 'orders', sql: TWO_ORDERS, checks: [UNIQUE_ID] } }),
    step({ text: 'Restored the check.' }),
  ])
  const engine1 = await openTestEngine({ blank: true, languageModel: async () => revertedModel })
  await engine1.saveModel(owner, 'orders', TWO_ORDERS, { checks: [UNIQUE_ID] })
  const reverted = await converse(engine1, { messages: [user('Try removing then restoring check')] })
  expect(await engine1.keptValueChanges(owner, reverted.turnId)).toEqual({ kind: 'nothing-to-show' })

  const { model: blockedModel } = scriptedModel([
    step({ tool: 'save_model', input: { name: 'orders', sql: DUPLICATE_ORDERS, checks: [UNIQUE_ID] } }),
    step({ text: 'Blocked by unique_id.' }),
  ])
  const engine2 = await openTestEngine({ blank: true, languageModel: async () => blockedModel })
  await engine2.saveModel(owner, 'orders', TWO_ORDERS, { checks: [UNIQUE_ID] })
  const blocked = await converse(engine2, { messages: [user('Write duplicate rows')] })
  expect(await engine2.keptValueChanges(owner, blocked.turnId)).toEqual({ kind: 'nothing-to-show' })
})
