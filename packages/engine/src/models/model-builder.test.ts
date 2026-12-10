import { UTC } from '@etlo/calendar'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DuckDB } from '../db/duckdb.ts'
import { MetaDatabase } from '../db/meta/index.ts'
import { Revisions } from '../db/revisions.ts'
import type { ModelFile } from '../shared/model-checks.ts'
import { cleanup, onCleanup } from '../testing/harness.ts'
import { ModelBuilder } from './model-builder.ts'

afterEach(cleanup)

async function setupBuilder(failpoints?: ConstructorParameters<typeof ModelBuilder>[4]) {
  const dir = await mkdtemp(join(tmpdir(), 'etlo-model-builder-'))
  onCleanup(() => rm(dir, { recursive: true, force: true }))
  const db = await DuckDB.open(':memory:')
  onCleanup(() => db.close())
  const meta = MetaDatabase.open(join(dir, 'meta.sqlite'))
  onCleanup(() => meta.close())
  const revisions = new Revisions(db, meta)
  const mask = async (texts: string[]) => texts
  const builder = new ModelBuilder(db, meta, revisions, mask, failpoints)
  return { db, meta, revisions, builder }
}

const partitionedModel = (
  name = 'daily',
  sql = 'select id, event_date, amount from src.events',
): ModelFile => ({
  name,
  sql,
  sidecar: { kind: 'valid', partitionBy: 'event_date', checks: [] },
})

describe('ModelBuilder incremental fallback and crash handling', () => {
  test('falls back to a full build when publishIncrementalModel reports schema-mismatch', async () => {
    const { db, meta, revisions, builder } = await setupBuilder()
    await db.write(async (conn) => {
      await conn.run(`
        create schema src;
        create table src.events (id bigint, event_date date, amount bigint);
        insert into src.events values (1, date '2026-01-01', 10);
      `)
    })
    await revisions.check('src', 'events')

    const model = partitionedModel()
    const first = await builder.build([model], UTC)
    expect(first[0]?.error).toBeNull()

    await db.write(async (conn) => {
      await conn.run(`insert into src.events values (2, date '2026-01-02', 20)`)
    })
    meta.tables.recordTable('src.events', 'fp-events-2', 2, [], {
      kind: 'incremental',
      changedColumns: 'all',
      partitions: { event_date: { kind: 'dates', dateType: 'date', dates: ['2026-01-02'] } },
    })

    const incPublishSpy = spyOn(db, 'publishIncrementalModel').mockResolvedValueOnce({
      kind: 'schema-mismatch',
    })
    const fullStageSpy = spyOn(db, 'stageModel')
    const recordIncSpy = spyOn(revisions, 'recordIncremental')

    const second = await builder.build([model], UTC)
    expect(second[0]?.error).toBeNull()
    expect(second[0]?.rebuilt).toBe(true)
    expect(incPublishSpy).toHaveBeenCalledTimes(1)
    expect(fullStageSpy).toHaveBeenCalledTimes(1)
    expect(recordIncSpy).toHaveBeenCalledTimes(0)
    expect((await db.select('select id, amount from models.daily order by id', 10)).rows).toEqual([
      { id: 1, amount: 10 },
      { id: 2, amount: 20 },
    ])

    await db.write(async (conn) => {
      await conn.run(`insert into src.events values (3, date '2026-01-03', 30)`)
    })
    meta.tables.recordTable('src.events', 'fp-events-3', 3, [], {
      kind: 'incremental',
      changedColumns: 'all',
      partitions: { event_date: { kind: 'dates', dateType: 'date', dates: ['2026-01-03'] } },
    })
    fullStageSpy.mockClear()
    recordIncSpy.mockClear()

    const third = await builder.build([model], UTC)
    expect(third[0]?.error).toBeNull()
    expect(fullStageSpy).toHaveBeenCalledTimes(0)
    expect(recordIncSpy).toHaveBeenCalledTimes(1)
  })

  test('ignores saved incremental build state when the previous recorded build had an error', async () => {
    const { db, meta, revisions, builder } = await setupBuilder()
    await db.write(async (conn) => {
      await conn.run(`
        create schema src;
        create table src.events (id bigint, event_date date, amount bigint);
        insert into src.events values (1, date '2026-01-01', 10);
      `)
    })
    await revisions.check('src', 'events')

    const model = partitionedModel()
    expect((await builder.build([model], UTC))[0]?.error).toBeNull()

    meta.models.save({
      name: 'daily',
      inputKey: '',
      builtAt: new Date().toISOString(),
      durationMs: 5,
      error: 'previous build failed',
    })

    await db.write(async (conn) => {
      await conn.run(`insert into src.events values (2, date '2026-01-02', 20)`)
    })
    meta.tables.recordTable('src.events', 'fp-events-2', 2, [], {
      kind: 'incremental',
      changedColumns: 'all',
      partitions: { event_date: { kind: 'dates', dateType: 'date', dates: ['2026-01-02'] } },
    })

    const fullStageSpy = spyOn(db, 'stageModel')
    const incStageSpy = spyOn(db, 'stageIncrementalModel')

    const rebuilt = await builder.build([model], UTC)
    expect(rebuilt[0]?.error).toBeNull()
    expect(fullStageSpy).toHaveBeenCalledTimes(1)
    expect(incStageSpy).toHaveBeenCalledTimes(0)
  })

  test('post-publish crash preserves staged cleanup decision and propagates the published snapshot to downstream models', async () => {
    let failOn: string | null = null
    const { db, revisions, builder } = await setupBuilder(async (point, ctx) => {
      if (point === failOn && ctx?.model === 'upstream') throw new Error(`injected crash at ${point}`)
    })
    await db.write(async (conn) => {
      await conn.run(`
        create schema src;
        create table src.events (id bigint, event_date date, amount bigint);
        insert into src.events values (1, date '2026-01-01', 10);
      `)
    })
    await revisions.check('src', 'events')

    const upstream: ModelFile = {
      name: 'upstream',
      sql: 'select id, amount from src.events',
      sidecar: { kind: 'none' },
    }
    const downstream: ModelFile = {
      name: 'downstream',
      sql: 'select sum(amount)::bigint as total from models.upstream',
      sidecar: { kind: 'none' },
    }

    const initial = await builder.build([upstream, downstream], UTC)
    expect(initial.map((s) => s.error)).toEqual([null, null])
    expect((await db.select('select total from models.downstream', 1)).rows).toEqual([{ total: 10 }])

    await db.write(async (conn) => {
      await conn.run(`insert into src.events values (2, date '2026-01-02', 15)`)
    })
    await revisions.check('src', 'events')

    failOn = 'model:after-stage-write'
    const dropSpy = spyOn(db, 'dropStagedModel')
    const failedPre = await builder.build([upstream, downstream], UTC)
    expect(failedPre.find((s) => s.name === 'upstream')?.error).toContain('model:after-stage-write')
    expect(dropSpy).toHaveBeenCalledWith('upstream')
    expect((await db.select('select total from models.downstream', 1)).rows).toEqual([{ total: 10 }])

    dropSpy.mockClear()
    failOn = 'model:after-revision-before-meta-save'
    const postCrash = await builder.build([upstream, downstream], UTC, 'retry')
    expect(postCrash.find((s) => s.name === 'upstream')?.error).toContain(
      'model:after-revision-before-meta-save',
    )
    expect(dropSpy).not.toHaveBeenCalledWith('upstream')
    expect(postCrash.find((s) => s.name === 'downstream')?.error).toBeNull()
    expect((await db.select('select total from models.downstream', 1)).rows).toEqual([{ total: 25 }])
  })

  test('removes self-reference from dependencies when a model SQL check queries its own live table', async () => {
    const { db, revisions, builder } = await setupBuilder()
    await db.write(async (conn) => {
      await conn.run(`
        create schema src;
        create table src.events (id bigint, amount bigint);
        insert into src.events values (1, 10);
        create table models.checked as select id, amount from src.events;
      `)
    })
    await revisions.check('src', 'events')
    await revisions.check('models', 'checked')

    const selfChecked: ModelFile = {
      name: 'checked',
      sql: 'select id, amount from src.events',
      sidecar: {
        kind: 'valid',
        checks: [
          {
            kind: 'sql',
            id: 'positive_amount',
            onFail: 'block',
            sql: 'select a.id from {{this}} a left join models.checked b on a.id = b.id where a.amount <= 0',
          },
        ],
      },
    }
    const statuses = await builder.build([selfChecked], UTC)
    expect(statuses[0]).toMatchObject({
      name: 'checked',
      dependencies: ['src.events'],
      error: null,
      checkStatus: 'passing',
    })
  })
})
