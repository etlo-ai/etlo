import { afterEach, describe, expect, test } from 'bun:test'
import { UTC, type Timezone } from '@etlo/calendar'
import { defineConnector, normalizeStream, type ColumnType } from '@etlo/connector-sdk'
import fc from 'fast-check'
import { DuckDB } from '../db/duckdb.ts'
import { MetaDatabase } from '../db/meta/index.ts'
import { fingerprintOf, Revisions } from '../db/revisions.ts'
import type { ModelFile } from '../shared/model-checks.ts'
import type { WriteMode } from '../shared/types.ts'
import { DuckDBDestination } from '../sync/duckdb-destination.ts'
import { compileRecordTyper } from '../sync/typing.ts'
import {
  cleanup,
  duckdbOf,
  fingerprints,
  inProcess,
  metaOf,
  openTestEngine,
  owner,
  workspaceOf,
} from '../testing/harness.ts'
import { ModelBuilder } from './model-builder.ts'

afterEach(cleanup)

const NO_MASK = { mask: (text: string) => text, values: async () => [] as string[] }

function canonicalRow(row: Record<string, unknown>): string {
  const keys = Object.keys(row).sort()
  const out: Record<string, unknown> = {}
  for (const key of keys) {
    const val = row[key]
    out[key] = typeof val === 'bigint' ? val.toString() : val
  }
  return JSON.stringify(out)
}

function multisetSorted(rows: Record<string, unknown>[]): string[] {
  return rows.map(canonicalRow).sort()
}

interface MemoryHarness {
  db: DuckDB
  meta: MetaDatabase
  revisions: Revisions
  destination: DuckDBDestination
  builder: ModelBuilder
  incCalls: number
  close: () => Promise<void>
}

async function openMemoryHarness(timezone: Timezone = UTC): Promise<MemoryHarness> {
  const db = await DuckDB.open(':memory:')
  await db.defineLocalTime(timezone)
  await db.write((conn) => conn.run('create schema if not exists models'))
  const meta = MetaDatabase.open(':memory:')
  const revisions = new Revisions(db, meta)
  const destination = new DuckDBDestination(db, {}, undefined, (table, delta) => {
    meta.tables.recordPendingDelta(table, delta)
  })
  const builder = new ModelBuilder(db, meta, revisions, NO_MASK as never)
  const harness: MemoryHarness = {
    db,
    meta,
    revisions,
    destination,
    builder,
    incCalls: 0,
    close: async () => {
      meta.close()
      await db.close()
    },
  }
  const origInc = db.stageIncrementalModel.bind(db)
  db.stageIncrementalModel = async (name, sql, whereSql, hasChecks) => {
    harness.incCalls++
    return origInc(name, sql, whereSql, hasChecks)
  }
  return harness
}

async function ingestBatch(
  harness: MemoryHarness,
  namespace: string,
  layout: ReturnType<typeof normalizeStream>,
  records: Record<string, unknown>[],
  options: { mode: WriteMode; deletes: 'remove' | 'mark' },
) {
  const cols = Object.entries(layout.table.columns) as [string, ColumnType][]
  const typer = compileRecordTyper(cols, layout.table.primaryKey ?? [])
  const typed = records.map((record) => {
    const out = typer(record).record
    if (record._deleted === true) out._deleted = true
    return out
  })
  const writer = await harness.destination.openStream(layout, {
    namespace,
    mode: options.mode,
    deletes: options.deletes,
    fullRead: options.mode === 'overwrite',
    cursorColumn: 'updated_at' in layout.table.columns ? 'updated_at' : undefined,
    onShapeChange: 'keep-the-table',
    scheduledSnapshots: { everyDays: 'never', readBy: 'the connector' },
  })
  if (typed.length > 0) await writer.write(typed)
  await harness.destination.commitSource(namespace, [writer], null)
  await writer.complete()
  await harness.revisions.check(namespace, layout.table.name)
}

async function assertModelsMatchFull(harness: MemoryHarness, models: ModelFile[]) {
  for (const model of models) {
    const actual = await harness.db.rows(`select * from models."${model.name}"`)
    const expected = await harness.db.rows(`select * from (${model.sql}\n) as _oracle`)
    expect(multisetSorted(actual)).toEqual(multisetSorted(expected))
    const recorded = harness.meta.tables.tableFingerprint(`models.${model.name}`)
    const live = fingerprintOf(await harness.db.fingerprint('models', model.name))
    expect(recorded).toBe(live)
  }
}

const EVENTS_LAYOUT = normalizeStream({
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
})

const COMPOSITE_LAYOUT = normalizeStream({
  name: 'events',
  primaryKey: ['org_id', 'id'],
  syncMode: 'incremental',
  cursorField: 'updated_at',
  columns: {
    org_id: 'VARCHAR',
    id: 'BIGINT',
    event_date: 'DATE',
    category: 'VARCHAR',
    amount: 'BIGINT',
    updated_at: 'TIMESTAMP',
  },
})

const DATES = [
  '2024-02-28',
  '2024-02-29',
  '2026-01-01',
  '2026-01-02',
  '2026-03-08',
  '2026-11-01',
  null,
] as const

const TIMESTAMPS = [
  '2024-02-29T00:00:00Z',
  '2024-02-29T23:59:59.999999Z',
  '2026-01-01T00:00:00Z',
  '2026-01-01T04:59:59Z',
  '2026-01-01T23:59:59.999999Z',
  '2026-03-08T06:59:59Z',
  '2026-11-01T05:30:00Z',
  null,
] as const

const TIMEZONES: Timezone[] = [
  UTC,
  'America/New_York' as Timezone,
  'Pacific/Kiritimati' as Timezone,
  'Europe/Berlin' as Timezone,
]

const arbEventRecord: fc.Arbitrary<Record<string, unknown>> = fc.oneof(
  {
    weight: 7,
    arbitrary: fc.record({
      id: fc.integer({ min: 1, max: 10 }),
      event_date: fc.constantFrom(...DATES),
      category: fc.constantFrom('a', 'b', "o'reilly", 'quote"x', '', null),
      amount: fc.oneof(fc.integer({ min: -50, max: 100 }), fc.constant(null)),
      notes: fc.constantFrom('n1', 'n2', null),
      updated_at: fc.constantFrom(...TIMESTAMPS),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      id: fc.integer({ min: 1, max: 10 }),
      _deleted: fc.constant(true),
    }),
  },
)

function twoTableConnector(getA: () => Record<string, unknown>[], getB: () => Record<string, unknown>[]) {
  const columns = {
    id: 'BIGINT' as const,
    event_date: 'DATE' as const,
    other_date: 'DATE' as const,
    val: 'BIGINT' as const,
    updated_at: 'TIMESTAMP' as const,
  }
  return defineConnector({
    id: 'analytics',
    name: 'Analytics',
    version: '0.1.0',
    description: 'Two-table differential test connector',
    hosts: [],
    configFields: [],
    async discover() {
      return [
        {
          name: 'a',
          primaryKey: ['id'],
          syncMode: 'incremental' as const,
          cursorField: 'updated_at',
          columns,
        },
        {
          name: 'b',
          primaryKey: ['id'],
          syncMode: 'incremental' as const,
          cursorField: 'updated_at',
          columns,
        },
      ]
    },
    async *read(_ctx, request) {
      const rows = request.stream.name === 'a' ? getA() : getB()
      if (rows.length > 0) yield { type: 'records', records: rows }
    },
  })
}

async function runTwoBatchEngineCase(options: {
  timezone?: Timezone
  sql: string
  partitionBy: string
  initA: Record<string, unknown>[]
  initB?: Record<string, unknown>[]
  nextA: Record<string, unknown>[]
  nextB?: Record<string, unknown>[]
  checkFingerprint?: boolean
}) {
  let rowsA = options.initA
  let rowsB = options.initB ?? []
  const engine = await openTestEngine({
    ...inProcess([
      twoTableConnector(
        () => rowsA,
        () => rowsB,
      ),
    ]),
    blank: true,
    allowInconsistentState: Boolean(options.checkFingerprint),
    ...(options.timezone ? { projectTimezone: options.timezone } : {}),
  })
  await workspaceOf(engine).saveSource({
    id: 'analytics',
    name: 'Analytics',
    connector: 'analytics',
    config: {},
  })
  await workspaceOf(engine).saveModel({ name: 'm', sql: options.sql }, { partitionBy: options.partitionBy })
  const firstSync = await engine.sync(owner, 'analytics')
  expect(firstSync.status).toBe('succeeded')

  rowsA = options.nextA
  rowsB = options.nextB ?? []
  await engine.sync(owner, 'analytics')
  const modelStatus = metaOf(engine)
    .models.all()
    .find((entry) => entry.name === 'm')
  expect(modelStatus?.error ?? null).toBeNull()

  const actual = (await engine.query(owner, 'select * from models.m')).rows
  const expected = (await engine.query(owner, `select * from (${options.sql}\n) as _oracle`)).rows
  expect(multisetSorted(actual)).toEqual(multisetSorted(expected))
  if (options.checkFingerprint) {
    const fp = await fingerprints(engine, 'models', 'm')
    expect(fp.recorded).toBe(fp.current)
  }
}

describe('incremental-vs-full DuckDB model differential oracle PBT', () => {
  test('multi-batch merge with deletes, NULLs, and timezones matches full rebuild', async () => {
    let totalIncremental = 0
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          timezone: fc.constantFrom(...TIMEZONES),
          deletes: fc.constantFrom<'remove' | 'mark'>('remove', 'mark'),
          batches: fc.array(fc.array(arbEventRecord, { minLength: 0, maxLength: 6 }), {
            minLength: 2,
            maxLength: 4,
          }),
        }),
        async ({ timezone, deletes, batches }) => {
          const harness = await openMemoryHarness(timezone)
          try {
            const models: ModelFile[] = [
              {
                name: 'clean_events',
                sql: 'select id, event_date, category, amount, updated_at from analytics.events',
                sidecar: { kind: 'valid', checks: [], partitionBy: 'event_date' },
              },
              {
                name: 'daily_summary',
                sql: 'select event_date, category, count(*) as n, sum(amount) as total from models.clean_events group by event_date, category',
                sidecar: { kind: 'valid', checks: [], partitionBy: 'event_date' },
              },
              {
                name: 'local_daily',
                sql: 'select local_time(updated_at)::date as day, count(*) as n, sum(amount) as total from analytics.events group by 1',
                sidecar: { kind: 'valid', checks: [], partitionBy: 'day' },
              },
            ]
            for (const batch of batches) {
              await ingestBatch(harness, 'analytics', EVENTS_LAYOUT, batch, { mode: 'merge', deletes })
              const statuses = await harness.builder.build(models, timezone)
              for (const status of statuses) expect(status.error ?? null).toBeNull()
              await assertModelsMatchFull(harness, models)
            }
            totalIncremental += harness.incCalls
          } finally {
            await harness.close()
          }
        },
      ),
      { numRuns: 14 },
    )
    expect(totalIncremental).toBeGreaterThan(0)
  }, 15_000)

  test('composite primary keys with deletes and unread-column updates match full rebuild', async () => {
    const arbCompRecord: fc.Arbitrary<Record<string, unknown>> = fc.oneof(
      {
        weight: 7,
        arbitrary: fc.record({
          org_id: fc.constantFrom('org1', 'org2', "o'3"),
          id: fc.integer({ min: 1, max: 5 }),
          event_date: fc.constantFrom(...DATES),
          category: fc.constantFrom('x', 'y', null),
          amount: fc.oneof(fc.integer({ min: 0, max: 50 }), fc.constant(null)),
          updated_at: fc.constantFrom(...TIMESTAMPS),
        }),
      },
      {
        weight: 3,
        arbitrary: fc.record({
          org_id: fc.constantFrom('org1', 'org2', "o'3"),
          id: fc.integer({ min: 1, max: 5 }),
          _deleted: fc.constant(true),
        }),
      },
    )
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          deletes: fc.constantFrom<'remove' | 'mark'>('remove', 'mark'),
          batches: fc.array(fc.array(arbCompRecord, { minLength: 0, maxLength: 5 }), {
            minLength: 2,
            maxLength: 4,
          }),
        }),
        async ({ deletes, batches }) => {
          const harness = await openMemoryHarness(UTC)
          try {
            const models: ModelFile[] = [
              {
                name: 'comp_daily',
                sql: 'select event_date, org_id, sum(amount) as total from analytics.events group by event_date, org_id',
                sidecar: { kind: 'valid', checks: [], partitionBy: 'event_date' },
              },
            ]
            for (const batch of batches) {
              await ingestBatch(harness, 'analytics', COMPOSITE_LAYOUT, batch, { mode: 'merge', deletes })
              const statuses = await harness.builder.build(models, UTC)
              for (const status of statuses) expect(status.error ?? null).toBeNull()
              await assertModelsMatchFull(harness, models)
            }
          } finally {
            await harness.close()
          }
        },
      ),
      { numRuns: 10 },
    )
  })

  test('openTestEngine multi-batch incremental builds match full rebuild', async () => {
    let rowsA: Record<string, unknown>[] = []
    const engine = await openTestEngine({
      ...inProcess([
        twoTableConnector(
          () => rowsA,
          () => [],
        ),
      ]),
      blank: true,
    })
    await workspaceOf(engine).saveSource({
      id: 'analytics',
      name: 'Analytics',
      connector: 'analytics',
      config: {},
    })
    const sql = 'select event_date, count(*) as n, sum(val) as total from analytics.a group by event_date'
    await workspaceOf(engine).saveModel({ name: 'daily_a', sql }, { partitionBy: 'event_date' })

    const db = duckdbOf(engine)
    let incCalls = 0
    const origInc = db.stageIncrementalModel.bind(db)
    db.stageIncrementalModel = async (name, modelSql, whereSql, hasChecks) => {
      if (name === 'daily_a') incCalls++
      return origInc(name, modelSql, whereSql, hasChecks)
    }

    const batches = fc.sample(
      fc.array(
        fc.oneof(
          fc.record({
            id: fc.integer({ min: 1, max: 8 }),
            event_date: fc.constantFrom('2026-01-01', '2026-01-02', '2026-01-03', null),
            other_date: fc.constant('2026-01-01'),
            val: fc.oneof(fc.integer({ min: 1, max: 50 }), fc.constant(null)),
            updated_at: fc.constant('2026-01-01T00:00:00Z'),
          }),
          fc.record({ id: fc.integer({ min: 1, max: 8 }), _deleted: fc.constant(true) }),
        ),
        { minLength: 1, maxLength: 5 },
      ),
      { seed: 20260401, numRuns: 4 },
    )

    for (const batch of batches) {
      rowsA = batch
      const run = await engine.sync(owner, 'analytics')
      expect(run.status).toBe('succeeded')
      const actual = (await engine.query(owner, 'select * from models.daily_a')).rows
      const expected = (await engine.query(owner, `select * from (${sql}\n) as _oracle`)).rows
      expect(multisetSorted(actual)).toEqual(multisetSorted(expected))
    }
    expect(incCalls).toBeGreaterThan(0)
  })

  test.failing(
    'RIGHT JOIN nullable partition column avoids phantom NULL row on incremental insert',
    async () => {
      await runTwoBatchEngineCase({
        sql: 'select a.event_date, b.id, b.val from analytics.a a right join analytics.b b on a.id = b.id',
        partitionBy: 'event_date',
        initA: [
          {
            id: 1,
            event_date: '2026-01-01',
            other_date: '2026-01-01',
            val: 10,
            updated_at: '2026-01-01T00:00:00Z',
          },
        ],
        initB: [
          {
            id: 2,
            event_date: '2026-01-01',
            other_date: '2026-01-01',
            val: 20,
            updated_at: '2026-01-01T00:00:00Z',
          },
        ],
        nextA: [
          {
            id: 2,
            event_date: '2026-01-02',
            other_date: '2026-01-02',
            val: 99,
            updated_at: '2026-01-02T00:00:00Z',
          },
        ],
      })
    },
  )

  test.failing('CTE SELECT * REPLACE(date_trunc) stays consistent under incremental build', async () => {
    await runTwoBatchEngineCase({
      sql: "with c as (select * replace (date_trunc('month', event_date)::date as event_date) from analytics.a) select event_date, sum(val) as total from c group by event_date",
      partitionBy: 'event_date',
      initA: [
        {
          id: 1,
          event_date: '2026-01-01',
          other_date: '2026-01-01',
          val: 10,
          updated_at: '2026-01-01T00:00:00Z',
        },
      ],
      nextA: [
        {
          id: 2,
          event_date: '2026-01-15',
          other_date: '2026-01-15',
          val: 25,
          updated_at: '2026-01-15T00:00:00Z',
        },
      ],
    })
  })

  test.failing(
    'UNION ALL positional partition column mismatch stays consistent under incremental build',
    async () => {
      await runTwoBatchEngineCase({
        sql: "select event_date, other_date, val from analytics.a union all select date_trunc('month', other_date)::date as d, event_date, val from analytics.b",
        partitionBy: 'event_date',
        initA: [
          {
            id: 1,
            event_date: '2026-01-01',
            other_date: '2026-01-01',
            val: 10,
            updated_at: '2026-01-01T00:00:00Z',
          },
        ],
        initB: [
          {
            id: 1,
            event_date: '2026-01-01',
            other_date: '2026-01-01',
            val: 5,
            updated_at: '2026-01-01T00:00:00Z',
          },
        ],
        nextA: [],
        nextB: [
          {
            id: 2,
            event_date: '2026-01-01',
            other_date: '2026-01-15',
            val: 25,
            updated_at: '2026-01-15T00:00:00Z',
          },
        ],
      })
    },
  )

  test.failing('TIMESTAMP partition handles 9999-12-31 without shiftIsoDate overflow', async () => {
    await runTwoBatchEngineCase({
      sql: 'select id, updated_at, val from analytics.a',
      partitionBy: 'updated_at',
      initA: [
        {
          id: 1,
          event_date: '2026-01-01',
          other_date: '2026-01-01',
          val: 10,
          updated_at: '2026-01-01T12:00:00Z',
        },
      ],
      nextA: [
        {
          id: 2,
          event_date: '9999-12-31',
          other_date: '9999-12-31',
          val: 20,
          updated_at: '9999-12-31T12:00:00Z',
        },
      ],
    })
  })

  test.failing(
    'local_time partition handles two-digit year 0050-01-01 without shiftIsoDate drop',
    async () => {
      await runTwoBatchEngineCase({
        timezone: 'America/New_York' as Timezone,
        sql: 'select local_time(updated_at)::date as day, sum(val) as total from analytics.a group by 1',
        partitionBy: 'day',
        initA: [
          {
            id: 1,
            event_date: '2026-01-01',
            other_date: '2026-01-01',
            val: 10,
            updated_at: '2026-01-01T12:00:00Z',
          },
        ],
        nextA: [
          {
            id: 2,
            event_date: '0050-01-01',
            other_date: '0050-01-01',
            val: 99,
            updated_at: '0050-01-01T01:00:00Z',
          },
        ],
      })
    },
  )

  test.failing('_synced_at partitioned model keeps recorded fingerprint equal to live', async () => {
    const row = (id: number, day: string, val: number) => ({
      id,
      event_date: day,
      other_date: day,
      val,
      updated_at: `${day}T00:00:00Z`,
    })
    await runTwoBatchEngineCase({
      sql: 'select id, event_date, val, _synced_at from analytics.a',
      partitionBy: 'event_date',
      initA: [row(1, '2026-01-01', 10), row(2, '2026-01-02', 20)],
      nextA: [row(2, '2026-01-02', 25)],
      checkFingerprint: true,
    })
  })
})
