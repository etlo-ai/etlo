import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Reader, UnconfirmedReaders } from '../shared/readers.ts'
import type { DashboardDef } from '../shared/types.ts'
import {
  cleanup,
  demoEngine,
  duckdbOf,
  historyOf,
  onceForAllTests,
  openTestEngine,
  owner,
  workspaceOf,
} from '../testing/harness.ts'
import { Workspace } from '../workspace/workspace.ts'
import { Readers } from './readers.ts'

const roots: string[] = []
afterEach(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))))
afterEach(cleanup)

const sharedWarehouse = onceForAllTests(() => openTestEngine())

async function readersFor(workspace: Workspace) {
  return new Readers({ workspace, warehouse: duckdbOf(await sharedWarehouse()) })
}

async function emptyWorkspace() {
  const root = await mkdtemp(join(tmpdir(), 'etlo-readers-'))
  roots.push(root)
  await mkdir(join(root, 'models'))
  await mkdir(join(root, 'dashboards'))
  return new Workspace(root)
}

const dashboardOf = (id: string, sql: string, extra: Partial<DashboardDef> = {}): DashboardDef => ({
  id,
  title: id,
  blocks: [{ id: 'one', title: 'One', type: 'table', sql }],
  ...extra,
})

async function projectReadingOrders() {
  const workspace = await emptyWorkspace()
  await workspace.saveModel({ name: 'events', sql: 'select * from demo.orders' })
  await workspace.saveModel({ name: 'other', sql: 'select 1 as x' })
  await workspace.saveDashboard(dashboardOf('board', 'select count(*) from demo.orders'))
  await workspace.saveDashboard(
    dashboardOf('options', 'select 1 as x', {
      filters: [{ id: 'region', label: 'Region', type: 'select', options: 'select region from demo.orders' }],
    }),
  )
  await workspace.saveDashboard(dashboardOf('unrelated', 'select * from models.other'))
  return workspace
}

describe('the readers of tables', () => {
  test('are the models, then the dashboards, whose SQL names any of them, a filter options query included', async () => {
    const readers = await readersFor(await projectReadingOrders())

    expect(await readers.of(['demo.orders'])).toEqual([
      { kind: 'model', id: 'events' },
      { kind: 'dashboard', id: 'board' },
      { kind: 'dashboard', id: 'options' },
    ])
    expect(await readers.of(['models.other'])).toEqual([{ kind: 'dashboard', id: 'unrelated' }])
    expect(await readers.of(['demo.customers'])).toEqual([])
  })
})

describe('requiring confirmed readers', () => {
  const events: Reader = { kind: 'model', id: 'events' }
  const dashboard: Reader = { kind: 'dashboard', id: 'board' }
  const options: Reader = { kind: 'dashboard', id: 'options' }

  async function refusal(readers: Readers, confirmed: Reader[] | undefined) {
    try {
      await readers.requireConfirmed('models.orders', ['demo.orders'], confirmed)
      return undefined
    } catch (error: unknown) {
      return error as UnconfirmedReaders
    }
  }

  test('without a confirmation, refuses while there are readers, naming what is deleted and them', async () => {
    const readers = await readersFor(await projectReadingOrders())
    const refused = await refusal(readers, undefined)

    expect(refused).toBeInstanceOf(UnconfirmedReaders)
    expect(refused?.readers).toEqual([events, dashboard, options])
    expect(refused?.message).toBe(
      'Change or delete what reads models.orders first: model events, dashboard board, dashboard options.',
    )
  })

  test('passes when the confirmed readers are the current ones as a set, in any order', async () => {
    const readers = await readersFor(await projectReadingOrders())
    expect(await refusal(readers, [options, events, dashboard])).toBeUndefined()
  })

  test('refuses a confirmation that differs as a set, naming the current readers', async () => {
    const readers = await readersFor(await projectReadingOrders())
    for (const confirmed of [
      [events, dashboard],
      [events, dashboard, options, { kind: 'model', id: 'gone' } as Reader],
      [],
    ]) {
      const refused = await refusal(readers, confirmed)
      expect(refused).toBeInstanceOf(UnconfirmedReaders)
      expect(refused?.message).toBe(
        'What reads models.orders changed since you looked; they are now read by model events, dashboard board, ' +
          'dashboard options. Check these, then delete again or change them first.',
      )
    }
  })

  test('runs inside the commit queue, so a reader saved while the delete waits is counted', async () => {
    const engine = await demoEngine()
    await engine.saveModel(owner, 'leaf', 'select 1 as x')
    const history = historyOf(engine)
    const commitChange = history.commitChange.bind(history)
    let queued!: () => void
    const deleteQueued = new Promise<void>((resolve) => {
      queued = resolve
    })
    history.commitChange = (...args) => {
      const committing = commitChange(...args)
      queued()
      return committing
    }
    const reading = history.inQueue(async () => {
      await deleteQueued
      await workspaceOf(engine).saveModel({ name: 'reads_leaf', sql: 'select x from models.leaf' })
    })

    const refused = await engine.deleteModel(owner, 'leaf').then(
      () => undefined,
      (error: unknown) => error,
    )
    await reading
    expect(refused).toBeInstanceOf(UnconfirmedReaders)
    expect((refused as UnconfirmedReaders).readers).toEqual([{ kind: 'model', id: 'reads_leaf' }])
    expect(await workspaceOf(engine).model('leaf')).toBeDefined()
  })

  test('with no readers, passes with no confirmation or an empty one, and refuses a stale one', async () => {
    const readers = await readersFor(await emptyWorkspace())
    expect(await refusal(readers, undefined)).toBeUndefined()
    expect(await refusal(readers, [])).toBeUndefined()
    const stale = await refusal(readers, [events])
    expect(stale?.message).toBe(
      'What reads models.orders changed since you looked: there are no readers now. Delete again to remove it.',
    )
  })
})

describe('AST-backed readers and dashboard sources', () => {
  test('does not falsely refuse deletion when a model or filtered widget only shadows the schema in a CTE', async () => {
    const engine = await demoEngine()
    await engine.saveModel(owner, 'leaf', 'select 1 as x')
    await engine.saveModel(
      owner,
      'shadow_model',
      'with models as (select 1 as leaf) select models.leaf as x from models',
    )
    await engine.saveDashboard(
      owner,
      dashboardOf(
        'shadow_board',
        "with models as (select 1 as leaf, date '2026-01-15' as created_at) select models.leaf as x from models where {{period: created_at}}",
        { filters: [{ id: 'period', label: 'Period', type: 'date_range', default: 'all_time' }] },
      ),
    )

    await engine.deleteModel(owner, 'leaf')
    expect(await workspaceOf(engine).model('leaf')).toBeUndefined()
  })

  test('still detects a table read inside an optional filter block and omits CTE-shadowed dashboard sources', async () => {
    const engine = await demoEngine()
    await engine.saveModel(owner, 'leaf', 'select 1 as x')
    await engine.saveDashboard(
      owner,
      dashboardOf(
        'optional_reader',
        'with demo as (select 1 as deal) select demo.deal as x from demo where 1 = 1 [[and demo.deal in (select x from models.leaf where x = {{n}})]]',
        { filters: [{ id: 'n', label: 'N', type: 'number' }] },
      ),
    )

    const overview = await engine.overview(owner)
    const summary = overview.dashboards.find((dashboard) => dashboard.id === 'optional_reader')
    expect(summary?.sources).toEqual([])

    const refused = await engine.deleteModel(owner, 'leaf').then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(refused).toBeInstanceOf(UnconfirmedReaders)
    expect((refused as UnconfirmedReaders).readers).toEqual([{ kind: 'dashboard', id: 'optional_reader' }])
  })
})
