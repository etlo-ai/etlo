import { afterEach, describe, expect, test } from 'bun:test'
import { Database as Sqlite } from 'bun:sqlite'
import { join } from 'node:path'
import type { ResponseShape } from '@etlo/connector-sdk'
import {
  cleanup,
  metaOf,
  onCleanup,
  openTestEngine,
  owner,
  principal,
  recordingLogger,
  temporaryFolder,
} from '../../testing/harness.ts'
import { FULL_DELTA, type TableDelta } from '../table-delta.ts'
import {
  MetaDatabase,
  SCHEDULER,
  type AccessTokenCreatorKind,
  type AccessTokenScope,
  type AccessTokenSummary,
  type CliSession,
  type ColumnMisfits,
  type CreatedAccessToken,
  type ModelRecord,
  type NewAccessToken,
  type SourceRuntime,
  type StoredThread,
  type SyncedConnector,
  type TableRevision,
  type ThreadMessages,
  type ThreadRecord,
  type TurnRecord,
} from './index.ts'
import { deleteModelState } from './tables.ts'

afterEach(cleanup)

async function openMeta() {
  const dir = await temporaryFolder('etlo-meta-stores-')
  const path = join(dir, 'meta.sqlite')
  const meta = MetaDatabase.open(path)
  onCleanup(() => meta.close())
  return { meta, path }
}

describe('models, model build state, tables, and model checks', () => {
  test('models.delete removes the model and its model_build_state atomically in one transaction', async () => {
    const { meta, path } = await openMeta()
    const model: ModelRecord = {
      name: 'revenue',
      inputKey: 'k1',
      builtAt: '2026-11-01T10:00:00.000Z',
      durationMs: 42,
      error: null,
    }
    meta.models.save(model)
    meta.tables.saveModelState({
      model: 'revenue',
      definitionKey: 'def-1',
      depRevisions: { 'shop.orders': 2 },
      columnDigests: { amount: { columns: ['amount'], digest: 'abc' } },
    })

    expect(meta.models.all()).toEqual([model])
    expect(meta.tables.allModelStates().get('revenue')).toMatchObject({ definitionKey: 'def-1' })

    meta.models.delete('revenue')
    expect(meta.models.all()).toEqual([])
    expect(meta.tables.allModelStates().get('revenue')).toBeUndefined()

    const raw = new Sqlite(path)
    onCleanup(() => raw.close())
    expect(() => deleteModelState(raw, 'revenue')).toThrow('outside a transaction')
  })

  test('models.delete rolls back model deletion if model_build_state delete fails', async () => {
    const { meta, path } = await openMeta()
    meta.models.save({
      name: 'protected',
      inputKey: 'k1',
      builtAt: '2026-11-01T10:00:00.000Z',
      durationMs: 10,
      error: null,
    })
    meta.tables.saveModelState({
      model: 'protected',
      definitionKey: 'def-1',
      depRevisions: {},
      columnDigests: {},
    })

    const raw = new Sqlite(path)
    onCleanup(() => raw.close())
    raw.exec(`
      create trigger block_state_delete before delete on model_build_state
      begin select raise(abort, 'blocked'); end;
    `)

    expect(() => meta.models.delete('protected')).toThrow('blocked')
    expect(meta.models.all().map((entry) => entry.name)).toEqual(['protected'])
    expect(meta.tables.allModelStates().has('protected')).toBe(true)
  })

  test('tables store tracks revisions, pending deltas, changesSince, and forgets revisions with changes', async () => {
    const { meta } = await openMeta()
    const delta1: TableDelta = {
      kind: 'incremental',
      changedColumns: ['amount'],
      partitions: { day: { kind: 'dates', dateType: 'date', dates: ['2026-11-01'] } },
    }
    const delta2: TableDelta = {
      kind: 'incremental',
      changedColumns: ['status'],
      partitions: { day: { kind: 'dates', dateType: 'date', dates: ['2026-11-02'] } },
    }
    const misfits: ColumnMisfits[] = [{ column: 'amount', misfitRows: 1 }]
    expect(meta.tables.recordTable('shop.orders', '1:a', 1, misfits, delta1)).toBe(true)
    expect(meta.tables.recordTable('shop.orders', '2:b', 2, misfits, delta2)).toBe(true)
    expect(meta.tables.tableFingerprint('shop.orders')).toBe('2:b')

    const revisions: TableRevision[] = meta.tables.tables()
    expect(revisions).toHaveLength(1)
    expect(revisions[0]).toMatchObject({ name: 'shop.orders', revision: 2, rowCount: 2 })
    expect(meta.tables.changesSince('shop.orders', 1, 2)).toEqual(delta2)
    expect(meta.tables.changesSince('shop.orders', 0, 2)).toEqual(FULL_DELTA)

    meta.tables.recordPendingDelta('shop.orders', delta1)
    meta.tables.recordPendingDelta('shop.orders', delta2)
    expect(meta.tables.takePendingDelta('shop.orders')).toEqual({
      kind: 'incremental',
      changedColumns: ['amount', 'status'],
      partitions: { day: { kind: 'dates', dateType: 'date', dates: ['2026-11-01', '2026-11-02'] } },
    })
    expect(meta.tables.takePendingDelta('shop.orders')).toEqual(FULL_DELTA)

    meta.tables.forgetTable('shop.orders')
    expect(meta.tables.tableFingerprint('shop.orders')).toBeUndefined()
    expect(meta.tables.changesSince('shop.orders', 1, 2)).toEqual(FULL_DELTA)
  })

  test('modelChecks stores, lists, reads, and deletes check runs synchronously', async () => {
    const { meta } = await openMeta()
    const run = {
      model: 'revenue',
      status: 'passing' as const,
      ranAt: '2026-11-01T10:00:00.000Z',
      durationMs: 12,
      heldLive: false,
      sidecarError: null,
      checks: [],
    }
    meta.modelChecks.save(run)
    expect(meta.modelChecks.all()).toEqual([run])
    expect(meta.modelChecks.of('revenue')).toEqual(run)
    meta.modelChecks.delete('revenue')
    expect(meta.modelChecks.of('revenue')).toBeUndefined()
  })
})

describe('chat turns, opaque value changes, and threads', () => {
  test('upgrades a pre-value_changes turns table and stores opaque JSON or null', async () => {
    const dir = await temporaryFolder('etlo-meta-chat-')
    const path = join(dir, 'meta.sqlite')
    const old = new Sqlite(path, { create: true })
    old.exec(`create table turns (
      id text primary key, user_id text not null, model text, input_tokens integer, output_tokens integer,
      started_at text not null, ended_at text not null, thread_id text)`)
    old.exec(`insert into turns (id, user_id, started_at, ended_at)
      values ('old', 'ada', '2026-10-01T00:00:00.000Z', '2026-10-01T00:01:00.000Z')`)
    old.close()

    const meta = MetaDatabase.open(path)
    onCleanup(() => meta.close())
    const [existing] = meta.chat.turns(1)
    expect(existing).toMatchObject({
      id: 'old',
      userId: 'ada',
      cacheReadTokens: null,
      cacheWriteTokens: null,
    })
    expect(meta.chat.turnValueChanges('old')).toBeNull()

    const kept = { changed: [{ widget: 'w1' }], unchanged: 3 }
    const turn: TurnRecord = { ...existing!, id: 'new', endedAt: '2026-10-02T00:00:00.000Z' }
    meta.chat.recordTurn(turn, kept)
    expect(meta.chat.turnValueChanges('new')).toEqual(kept)

    meta.chat.recordTurn({ ...turn, id: 'empty', endedAt: '2026-10-03T00:00:00.000Z' }, null)
    expect(meta.chat.turnValueChanges('empty')).toBeNull()
  })

  test('threads are created, saved, listed per owner, forgotten when empty, and track CLI session', async () => {
    const { meta } = await openMeta()
    expect(meta.chat.threads('ada', 10)).toEqual([])

    const thread: ThreadRecord = {
      id: 'th1',
      userId: 'ada',
      title: 'hi',
      createdAt: '2026-01-03T00:00:00.000Z',
      updatedAt: '2026-01-03T00:00:00.000Z',
      cliSession: null,
    }
    meta.chat.createThread(thread)
    expect(meta.chat.threadRecord('th1')).toEqual(thread)
    const initial: StoredThread | undefined = meta.chat.thread('th1')
    expect(initial).toEqual({ ...thread, messages: [] })

    const messages: ThreadMessages = [{ id: 'u1', role: 'user', text: 'hi' }]
    expect(meta.chat.saveThread(thread, messages)).toBe(true)
    expect(meta.chat.thread('th1')?.messages).toEqual(messages)
    expect(meta.chat.saveThread({ ...thread, userId: 'bob' }, messages)).toBe(false)

    const session: CliSession = {
      signIn: 'claude',
      id: '6f1c2b0e-4c55-4a4e-9a51-2f6a8c1d9e10',
      instructionsHash: '0123abcd',
    }
    expect(meta.chat.saveThread({ ...thread, cliSession: session }, messages)).toBe(true)
    expect(meta.chat.threadRecord('th1')?.cliSession).toEqual(session)
    expect(meta.chat.saveThread({ ...thread, cliSession: null }, messages)).toBe(true)
    expect(meta.chat.threadRecord('th1')?.cliSession).toBeNull()

    meta.chat.createThread({ ...thread, id: 'th-empty' })
    meta.chat.forgetEmptyThread('th-empty')
    meta.chat.forgetEmptyThread('th1')
    expect(meta.chat.threadRecord('th-empty')).toBeUndefined()
    expect(meta.chat.threads('ada', 10).map((entry) => entry.id)).toEqual(['th1'])

    expect(meta.chat.deleteThread('th1', 'bob')).toBe(false)
    expect(meta.chat.deleteThread('th1', 'ada')).toBe(true)
    expect(meta.chat.thread('th1')).toBeUndefined()
  })

  test('a turn whose record fails is still committed, and the failure is logged', async () => {
    const { log, lines } = recordingLogger()
    const engine = await openTestEngine({ log })
    const { chat } = metaOf(engine)
    const recordTurn = chat.recordTurn.bind(chat)
    chat.recordTurn = () => {
      throw new Error('database is locked')
    }

    await engine.beginAgentTurn(owner, 'turn-1')
    await engine.saveModel(owner, 'kept', 'select 1 as x', { changes: engine.turnChanges })
    await engine.endAgentTurn(owner, 'turn-1', 'Keep this')
    chat.recordTurn = recordTurn

    const [turn] = await engine.historyEntries(owner)
    expect(turn).toMatchObject({ title: 'Agent: Keep this', turnId: 'turn-1' })
    expect(chat.turns(10)).toHaveLength(0)
    expect(lines).toContainEqual({
      level: 'warn',
      message: 'agent turn turn-1 was not recorded: database is locked',
    })
    expect(engine['turns'].current).toBeUndefined()
  })

  test('an agent turn is recorded with its user, model and token usage', async () => {
    const engine = await openTestEngine()
    const { chat } = metaOf(engine)
    const ada = principal('member')
    ada.subject = { id: 'ada', name: 'Ada' }

    for (const id of ['turn-1', 'turn-2']) {
      await engine.beginAgentTurn(ada, id)
      await engine.endAgentTurn(ada, id, 'Add a chart', {
        usage: {
          model: 'claude-test',
          inputTokens: 1200,
          outputTokens: 300,
          cacheReadTokens: 900,
          cacheWriteTokens: 100,
        },
      })
    }

    const turns = chat.turns(10)
    expect(turns).toHaveLength(2)
    const first = turns.find((turn) => turn.id === 'turn-1')
    expect(first).toMatchObject({
      userId: 'ada',
      model: 'claude-test',
      inputTokens: 1200,
      outputTokens: 300,
      cacheReadTokens: 900,
      cacheWriteTokens: 100,
    })
    expect(Date.parse(first!.endedAt)).toBeGreaterThanOrEqual(Date.parse(first!.startedAt))
    expect(chat.turns(1)).toHaveLength(1)
  })

  test('a turn the server reported no usage for is still recorded, with null model and tokens', async () => {
    const engine = await openTestEngine()
    await engine.beginAgentTurn(owner, 'turn-1')
    await engine.endAgentTurn(owner, 'turn-1', 'Just a question')

    expect(metaOf(engine).chat.turns(10)).toEqual([
      expect.objectContaining({
        id: 'turn-1',
        userId: owner.subject.id,
        model: null,
        inputTokens: null,
        outputTokens: null,
      }),
    ])
  })
})

describe('sourceRuntime, responseShapes, partitions, and accessTokens', () => {
  test('sourceRuntime persists state, synced connectors, and deletes runtime, rechecks, streams, and misfits atomically', async () => {
    const { meta } = await openMeta()
    const state: SourceRuntime = { sourceId: 'github', consecutiveStalls: 2, schedulePaused: true }
    const connector: SyncedConnector = { connector: 'github', version: '1.2.0' }
    meta.sourceRuntime.save(state)
    meta.sourceRuntime.saveSyncedConnector('github', connector)
    expect(meta.sourceRuntime.get('github')).toEqual(state)
    expect(meta.sourceRuntime.all()).toEqual([state])
    expect(meta.sourceRuntime.syncedConnector('github')).toEqual(connector)
    expect(meta.sourceRuntime.syncedConnectors()).toEqual([{ sourceId: 'github', ...connector }])

    meta.syncRuns.startRun('r1', 'github', SCHEDULER)
    meta.syncRuns.saveRunStreams('r1', [
      { stream: 'issue', status: 'failed', error: 'err', records: 0, pages: 0, seconds: 0 },
    ])
    expect(meta.syncRuns.interruptRunningRuns()).toEqual(['github'])
    meta.tables.recordTable('github.issue', '1:a', 1, [{ column: 'id', misfitRows: 2 }])

    meta.sourceRuntime.delete('github')
    expect(meta.sourceRuntime.get('github')).toBeUndefined()
    expect(meta.syncRuns.interruptRunningRuns()).toEqual([])
    expect(meta.streamRecords.of('github')).toEqual([])
    expect(meta.misfitCounts.tablesIn('github')).toEqual([])
  })

  test('responseShapes and partitions round-trip synchronously', async () => {
    const { meta } = await openMeta()
    const shapes = new Map<string, ResponseShape>([['issues', { fields: { id: 'number', title: 'string' } }]])
    meta.responseShapes.save('github', shapes)
    expect(meta.responseShapes.get('github')).toEqual(shapes)

    meta.partitions.notePartition('persist:github')
    meta.partitions.notePartition('persist:stripe')
    meta.partitions.markForForgetting('persist:github')
    expect(meta.partitions.partitions()).toEqual([
      { partition: 'persist:github', forget: true },
      { partition: 'persist:stripe', forget: false },
    ])
    meta.partitions.partitionForgotten('persist:github')
    expect(meta.partitions.partitions()).toEqual([{ partition: 'persist:stripe', forget: false }])
  })

  test('accessTokens create, list, find, verify, markUsed, and revoke synchronously', async () => {
    const { meta } = await openMeta()
    const kind: AccessTokenCreatorKind = 'member'
    const input: NewAccessToken = {
      name: 'IDE',
      role: 'viewer',
      creator: { kind, id: 'ada', name: 'Ada' },
      at: new Date('2026-11-01T10:00:00.000Z'),
    }
    const created: CreatedAccessToken = meta.accessTokens.create(input)
    const allScope: AccessTokenScope = { kind: 'all' }
    const listed: AccessTokenSummary[] = meta.accessTokens.list(allScope)
    expect(listed).toHaveLength(1)
    expect(meta.accessTokens.list({ kind: 'createdBy', creatorId: 'ada' })).toEqual(listed)
    expect(meta.accessTokens.list({ kind: 'createdBy', creatorId: 'bob' })).toEqual([])
    expect(meta.accessTokens.find(created.id)).toEqual(listed[0])
    expect(meta.accessTokens.verify(created.token)).toEqual(listed[0])

    const usedAt = new Date('2026-11-02T10:00:00.000Z')
    meta.accessTokens.markUsed(created.id, usedAt)
    expect(meta.accessTokens.find(created.id)?.lastUsedAt).toBe(usedAt.toISOString())

    meta.accessTokens.revoke(created.id, new Date('2026-11-03T10:00:00.000Z'))
    expect(meta.accessTokens.find(created.id)).toBeUndefined()
    expect(meta.accessTokens.verify(created.token)).toBeUndefined()
  })
})
