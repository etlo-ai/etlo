import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { systemClock } from '../shared/clock.ts'
import { ProjectClock } from '../workspace/project-clock.ts'
import { cleanup, duckdbOf, metaOf, onCleanup, openTestEngine, workspaceOf } from '../testing/harness.ts'
import { ModelRuntime } from './model-runtime.ts'

afterEach(cleanup)

async function createRuntime(
  options: {
    catchUp?: { isRunning: boolean; waitForInterrupted: () => Promise<void> }
    onCheckpoint?: () => void
  } = {},
) {
  const engine = await openTestEngine()
  const workspace = workspaceOf(engine)
  const db = duckdbOf(engine)
  const projectClock = new ProjectClock({ workspace, warehouse: db, clock: systemClock })
  await projectClock.load()
  const runtime = new ModelRuntime({
    workspace,
    db,
    meta: metaOf(engine),
    revisions: engine['revisions'],
    projectClock,
    mask: async (texts) => texts,
    catchUp: options.catchUp ?? { isRunning: false, waitForInterrupted: async () => {} },
    onCheckpoint: options.onCheckpoint,
  })
  return { engine, workspace, db, runtime }
}

describe('ModelRuntime', () => {
  test('builds models, skips up-to-date rebuilds, and invokes onCheckpoint only when rebuilt', async () => {
    let checkpoints = 0
    const { workspace, runtime } = await createRuntime({ onCheckpoint: () => checkpoints++ })
    await workspace.saveModel({ name: 'numbers', sql: 'select 1 as n' })

    const first = await runtime.buildModels()
    expect(first).toHaveLength(1)
    expect(first[0]?.name).toBe('numbers')
    expect(first[0]?.rebuilt).toBe(true)
    expect(checkpoints).toBe(1)

    const second = await runtime.buildModels()
    expect(second[0]?.rebuilt).toBe(false)
    expect(checkpoints).toBe(1)

    await workspace.saveModel({ name: 'numbers', sql: 'select 2 as n' })
    const third = await runtime.buildModels()
    expect(third[0]?.rebuilt).toBe(true)
    expect(checkpoints).toBe(2)
  })

  test('serializes concurrent builds, reports isBusy and settledStateWhenBusy while running, and awaits in-flight build on close', async () => {
    const { workspace, db, runtime } = await createRuntime()
    await workspace.saveModel({ name: 'alpha', sql: 'select 1 as n' })
    await runtime.buildModels()

    expect(runtime.isBusy).toBe(false)
    expect(runtime.settledStateWhenBusy()).toBeNull()

    await workspace.saveModel({ name: 'alpha', sql: 'select 2 as n' })
    const stageModel = db.stageModel.bind(db)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const spy = spyOn(db, 'stageModel').mockImplementation(async (name, sql) => {
      started.resolve()
      await release.promise
      return stageModel(name, sql)
    })
    onCleanup(() => {
      release.resolve()
      spy.mockRestore()
    })

    const firstBuild = runtime.buildModels()
    await started.promise

    expect(runtime.isBusy).toBe(true)
    const settled = runtime.settledStateWhenBusy()
    expect(settled).not.toBeNull()
    expect(settled?.revisions.has('models.alpha')).toBe(true)

    const secondBuild = runtime.buildModels()
    let closed = false
    const closing = runtime.close().then(() => {
      closed = true
    })
    await Promise.resolve()
    expect(closed).toBe(false)

    release.resolve()
    const [first, second] = await Promise.all([firstBuild, secondBuild])
    await closing

    expect(closed).toBe(true)
    expect(runtime.isBusy).toBe(false)
    expect(runtime.settledStateWhenBusy()).toBeNull()
    expect(first.filter((status) => status.rebuilt).map((status) => status.name)).toEqual(['alpha'])
    expect(second.filter((status) => status.rebuilt)).toEqual([])
    expect(spy).toHaveBeenCalledTimes(1)
  })

  test('loadSavedState restores recorded model statuses so currentStatuses avoids rebuilding', async () => {
    const { engine, workspace, db } = await createRuntime()
    await workspace.saveModel({ name: 'saved_model', sql: 'select 42 as n' })
    const projectClock = new ProjectClock({ workspace, warehouse: db, clock: systemClock })
    await projectClock.load()

    const first = new ModelRuntime({
      workspace,
      db,
      meta: metaOf(engine),
      revisions: engine['revisions'],
      projectClock,
      mask: async (texts) => texts,
      catchUp: { isRunning: false, waitForInterrupted: async () => {} },
    })
    await first.buildModels()

    const stageSpy = spyOn(db, 'stageModel')
    onCleanup(() => stageSpy.mockRestore())

    const second = new ModelRuntime({
      workspace,
      db,
      meta: metaOf(engine),
      revisions: engine['revisions'],
      projectClock,
      mask: async (texts) => texts,
      catchUp: { isRunning: false, waitForInterrupted: async () => {} },
    })
    await second.loadSavedState()

    const statuses = await second.currentStatuses()
    expect(statuses.map((status) => status.name)).toEqual(['saved_model'])
    expect(stageSpy).not.toHaveBeenCalled()
  })

  test('skips rebuilding when only unrelated tables change revision, and retries when a model previously errored', async () => {
    const { engine, workspace, db, runtime } = await createRuntime()
    await db.write(async (conn) => {
      await conn.run('create schema if not exists raw')
      await conn.run('create table raw.src_a (id integer)')
      await conn.run('insert into raw.src_a values (1)')
      await conn.run('create table raw.unrelated (id integer)')
      await conn.run('insert into raw.unrelated values (1)')
    })
    await engine['revisions'].check('raw', 'src_a')
    await engine['revisions'].check('raw', 'unrelated')
    await workspace.saveModel({ name: 'from_a', sql: 'select id from raw.src_a' })

    await runtime.buildModels()
    const buildSpy = spyOn(runtime['models'], 'build')
    onCleanup(() => buildSpy.mockRestore())

    await db.write((conn) => conn.run('insert into raw.unrelated values (2)'))
    await engine['revisions'].check('raw', 'unrelated')
    await runtime.buildModels()
    expect(buildSpy).not.toHaveBeenCalled()

    await db.write((conn) => conn.run('insert into raw.src_a values (2)'))
    await engine['revisions'].check('raw', 'src_a')
    await runtime.buildModels()
    expect(buildSpy).toHaveBeenCalledTimes(1)

    await workspace.saveModel({ name: 'needs_later', sql: 'select id from raw.arrives_later' })
    await runtime.buildModels()
    buildSpy.mockClear()

    await db.write((conn) => conn.run('insert into raw.unrelated values (3)'))
    await engine['revisions'].check('raw', 'unrelated')
    await runtime.buildModels()
    expect(buildSpy).toHaveBeenCalledTimes(1)
  })
})
