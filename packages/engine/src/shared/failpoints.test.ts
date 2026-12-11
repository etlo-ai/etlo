import type { Connector, ReadMessage, SourceReadMessage } from '@etlo/connector-sdk'
import { afterEach, describe, expect, test } from 'bun:test'
import { assertEngineConsistency } from '../testing/consistency.ts'
import {
  cleanup,
  closeTestEngine,
  duckdbOf,
  inProcess,
  openTestEngine,
  owner,
  workspaceOf,
} from '../testing/harness.ts'
import { FailpointTriggeredError, type FailpointHook, type FailpointName } from './failpoints.ts'

afterEach(cleanup)

function incrementalConnector(getVal: () => number = () => 10): Connector {
  return {
    id: 'fp_conn',
    name: 'Failpoint Connector',
    version: '1.0.0',
    description: 'Failpoint test connector',
    hosts: [],
    configFields: [],
    async discover() {
      return [
        {
          name: 'items',
          primaryKey: ['id'],
          columns: { id: 'BIGINT', val: 'BIGINT' },
          syncMode: 'incremental',
        },
      ]
    },
    async *read(): AsyncIterable<ReadMessage> {
      const base = getVal()
      yield {
        type: 'records',
        records: [
          { id: 1, val: base },
          { id: 2, val: base * 2 },
        ],
      }
      yield { type: 'checkpoint', state: { cursor: base } }
    },
  }
}

function sourceSyncConnector(): Connector {
  return {
    id: 'fp_source_conn',
    name: 'Failpoint SourceSync Connector',
    version: '1.0.0',
    description: 'Failpoint SourceSync test connector',
    hosts: [],
    configFields: [],
    async discover() {
      return [
        { name: 'a', primaryKey: ['id'], columns: { id: 'BIGINT', v: 'BIGINT' }, syncMode: 'incremental' },
        { name: 'b', primaryKey: ['id'], columns: { id: 'BIGINT', v: 'BIGINT' }, syncMode: 'incremental' },
      ]
    },
    async *read() {
      throw new Error('use sourceRead')
    },
    sourceRead: {
      chosenBy: { key: 'mode', value: 'atomic' },
      databaseBy: [],
      async ready() {
        return { ready: true, lacks: [], statements: [] }
      },
      async cleanUp() {
        return []
      },
      async *read(): AsyncIterable<SourceReadMessage> {
        yield { type: 'records', stream: 'a', records: [{ id: 1, v: 1 }] }
        yield { type: 'records', stream: 'b', records: [{ id: 1, v: 2 }] }
        yield { type: 'checkpoint', state: { seq: 1 } }
      },
    },
  }
}

describe('cross-store failpoints', () => {
  test('sync:before-cursor-save rolls back the DuckDB live merge and cursor atomically', async () => {
    let armed: FailpointName | null = 'sync:before-cursor-save'
    const engine = await openTestEngine({
      ...inProcess([incrementalConnector()]),
      failpoints: (point, context) => {
        if (point === armed) throw new FailpointTriggeredError(point, context)
      },
    })
    await workspaceOf(engine).saveSource({
      id: 'fp',
      name: 'FP',
      connector: 'fp_conn',
      config: {},
      streams: { items: { mode: 'merge', deletes: 'remove' } },
    })

    const failed = await engine.sync(owner, 'fp')
    expect(failed.status).toBe('failed')
    expect(failed.error).toContain('sync:before-cursor-save')

    const db = duckdbOf(engine)
    const [count] = await db.rows<{ n: number }>('select count(*)::int as n from fp.items')
    const state = await db.rows<{ state: string }>(
      `select state from _sync.stream_state where source_id = 'fp'`,
    )
    expect(count?.n).toBe(0)
    expect(state).toEqual([])
    await assertEngineConsistency(engine)

    armed = null
    expect((await engine.sync(owner, 'fp')).status).toBe('succeeded')
    const [after] = await db.rows<{ n: number }>('select count(*)::int as n from fp.items')
    expect(after?.n).toBe(2)
    await assertEngineConsistency(engine)
  })

  test('sync:before-source-state-save rolls back all whole-source tables atomically', async () => {
    let armed: FailpointName | null = 'sync:before-source-state-save'
    const engine = await openTestEngine({
      ...inProcess([sourceSyncConnector()]),
      failpoints: (point, context) => {
        if (point === armed) throw new FailpointTriggeredError(point, context)
      },
    })
    await workspaceOf(engine).saveSource({
      id: 'ss',
      name: 'SS',
      connector: 'fp_source_conn',
      config: { mode: 'atomic' },
      streams: { a: { mode: 'merge' }, b: { mode: 'merge' } },
    })

    const failed = await engine.sync(owner, 'ss')
    expect(failed.status).toBe('failed')
    expect(failed.error).toContain('sync:before-source-state-save')

    const db = duckdbOf(engine)
    const [aCount] = await db.rows<{ n: number }>('select count(*)::int as n from ss.a')
    const [bCount] = await db.rows<{ n: number }>('select count(*)::int as n from ss.b')
    expect(aCount?.n).toBe(0)
    expect(bCount?.n).toBe(0)

    armed = null
    expect((await engine.sync(owner, 'ss')).status).toBe('succeeded')
    await assertEngineConsistency(engine)
  })

  test('model:after-stage-write cleans up staged table and preserves live model', async () => {
    let armed: FailpointName | null = null
    const engine = await openTestEngine({
      ...inProcess([incrementalConnector()]),
      failpoints: (point, context) => {
        if (point === armed) throw new FailpointTriggeredError(point, context)
      },
    })
    await workspaceOf(engine).saveSource({
      id: 'fp',
      name: 'FP',
      connector: 'fp_conn',
      config: {},
      streams: { items: { mode: 'merge', deletes: 'remove' } },
    })
    expect((await engine.sync(owner, 'fp')).status).toBe('succeeded')
    await engine.saveModel(owner, 'totals', 'select sum(val)::int as total from fp.items')

    armed = 'model:after-stage-write'
    await expect(
      engine.saveModel(owner, 'totals', 'select (sum(val) * 2)::int as total from fp.items'),
    ).rejects.toThrow('model:after-stage-write')
    const [held] = await duckdbOf(engine).rows<{ total: number }>(
      'select total::int as total from models.totals',
    )
    expect(held?.total).toBe(30)
    await assertEngineConsistency(engine)

    armed = null
    await engine.saveModel(owner, 'totals', 'select (sum(val) * 2)::int as total from fp.items')
    const [updated] = await duckdbOf(engine).rows<{ total: number }>(
      'select total::int as total from models.totals',
    )
    expect(updated?.total).toBe(60)
    await assertEngineConsistency(engine)
  })

  test('model:after-duckdb-publish-before-revision exposes DuckDB/meta.sqlite divergence to the consistency auditor', async () => {
    let baseVal = 10
    let armed: FailpointName | null = null
    const engine = await openTestEngine({
      ...inProcess([incrementalConnector(() => baseVal)]),
      allowInconsistentState: true,
      failpoints: (point, context) => {
        if (point === armed) throw new FailpointTriggeredError(point, context)
      },
    })
    await workspaceOf(engine).saveSource({
      id: 'fp',
      name: 'FP',
      connector: 'fp_conn',
      config: {},
      streams: { items: { mode: 'merge', deletes: 'remove' } },
    })
    expect((await engine.sync(owner, 'fp')).status).toBe('succeeded')
    await engine.saveModel(owner, 'totals', 'select sum(val)::int as total from fp.items')

    baseVal = 25
    armed = 'model:after-duckdb-publish-before-revision'
    expect((await engine.sync(owner, 'fp')).status).toBe('succeeded')
    await expect(assertEngineConsistency(engine)).rejects.toThrow('Fingerprint mismatch for "models.totals"')

    armed = null
    baseVal = 30
    expect((await engine.sync(owner, 'fp')).status).toBe('succeeded')
    await assertEngineConsistency(engine)
  })

  test('sync:after-duckdb-commit-before-revision recovers without new upstream rows on retry and across restart', async () => {
    let version = 1
    let armed: FailpointName | null = null
    const cursorConnector: Connector = {
      id: 'fp_cursor_conn',
      name: 'Failpoint Cursor Connector',
      version: '1.0.0',
      description: 'Cursor connector that emits rows only when version advances',
      hosts: [],
      configFields: [],
      async discover() {
        return [
          {
            name: 'items',
            primaryKey: ['id'],
            columns: { id: 'BIGINT', val: 'BIGINT' },
            syncMode: 'incremental',
          },
        ]
      },
      async *read(_ctx, request): AsyncIterable<ReadMessage> {
        const saved = (request.state as { version?: number } | undefined)?.version ?? 0
        if (saved >= version) return
        yield {
          type: 'records',
          records: [
            { id: 1, val: version * 10 },
            { id: 2, val: version * 20 },
          ],
        }
        yield { type: 'checkpoint', state: { version } }
      },
    }

    const hook: FailpointHook = (point, context) => {
      if (point === armed) throw new FailpointTriggeredError(point, context)
    }

    let engine = await openTestEngine({
      inMemory: false,
      allowInconsistentState: true,
      ...inProcess([cursorConnector]),
      failpoints: hook,
    })
    const root = workspaceOf(engine).root
    await workspaceOf(engine).saveSource({
      id: 'fp',
      name: 'FP',
      connector: 'fp_cursor_conn',
      config: {},
      streams: { items: { mode: 'merge', deletes: 'remove' } },
    })
    expect((await engine.sync(owner, 'fp')).status).toBe('succeeded')
    await engine.saveModel(owner, 'totals', 'select sum(val)::int as total from fp.items')

    version = 2
    armed = 'sync:after-duckdb-commit-before-revision'
    await engine.sync(owner, 'fp')
    armed = null
    expect((await engine.sync(owner, 'fp')).status).toBe('succeeded')
    const [afterRetry] = await duckdbOf(engine).rows<{ total: number }>(
      'select total::int as total from models.totals',
    )
    expect(afterRetry?.total).toBe(60)
    await assertEngineConsistency(engine)

    version = 3
    armed = 'sync:after-duckdb-commit-before-revision'
    await engine.sync(owner, 'fp')
    await closeTestEngine(engine)
    armed = null
    engine = await openTestEngine({
      root,
      inMemory: false,
      ...inProcess([cursorConnector]),
      failpoints: hook,
    })
    await engine.catchUp()
    const [afterRestart] = await duckdbOf(engine).rows<{ total: number }>(
      'select total::int as total from models.totals',
    )
    expect(afterRestart?.total).toBe(90)
    await assertEngineConsistency(engine)
  })

  test('sync:after-stage-write aborts whole-source SourceSync atomically without splitting tables', async () => {
    let armed: FailpointName | null = 'sync:after-stage-write'
    const engine = await openTestEngine({
      ...inProcess([sourceSyncConnector()]),
      failpoints: (point, context) => {
        if (point === armed) throw new FailpointTriggeredError(point, context)
      },
    })
    await workspaceOf(engine).saveSource({
      id: 'ss',
      name: 'SS',
      connector: 'fp_source_conn',
      config: { mode: 'atomic' },
      streams: { a: { mode: 'merge' }, b: { mode: 'merge' } },
    })

    const failed = await engine.sync(owner, 'ss')
    expect(failed.status).toBe('failed')
    expect(failed.error).toContain('sync:after-stage-write')

    const db = duckdbOf(engine)
    const [aCount] = await db.rows<{ n: number }>('select count(*)::int as n from ss.a')
    const [bCount] = await db.rows<{ n: number }>('select count(*)::int as n from ss.b')
    expect(aCount?.n).toBe(0)
    expect(bCount?.n).toBe(0)
    await assertEngineConsistency(engine)

    armed = null
    expect((await engine.sync(owner, 'ss')).status).toBe('succeeded')
    const [aAfter] = await db.rows<{ n: number }>('select count(*)::int as n from ss.a')
    const [bAfter] = await db.rows<{ n: number }>('select count(*)::int as n from ss.b')
    expect(aAfter?.n).toBe(1)
    expect(bAfter?.n).toBe(1)
    await assertEngineConsistency(engine)
  })
})
