import { afterEach, describe, expect, test } from 'bun:test'
import { converse, scriptedModel, step, toolOutput, user } from '../../agent/agent-fixtures.ts'
import { draftTools } from '../../agent/editor-tools.ts'
import { runQueryTool } from '../../mcp/query-tool.ts'
import { cleanup, duckdbOf, openTestEngine, owner } from '../../testing/harness.ts'
import type { SqlLintWarning } from './index.ts'

afterEach(cleanup)

function codes(warnings: readonly SqlLintWarning[]) {
  return warnings.map((warning) => warning.code)
}

async function runTool<TInput, TResult>(
  toolDef: { execute?: (input: TInput, options: never) => PromiseLike<TResult> | TResult },
  input: TInput,
): Promise<TResult> {
  if (!toolDef.execute) throw new Error('Tool has no execute function')
  return await toolDef.execute(input, {} as never)
}

async function seedProject(languageModel?: () => Promise<ReturnType<typeof scriptedModel>['model']>) {
  const engine = await openTestEngine({
    blank: true,
    projectTimezone: 'America/New_York',
    ...(languageModel ? { languageModel } : {}),
  })
  await duckdbOf(engine).write(async (conn) => {
    await conn.run(`
      create schema raw;
      create table raw.events (
        id int,
        created_at timestamp,
        amount double,
        _deleted boolean
      );
      insert into raw.events
        select i, timestamp '2025-01-01 00:00:00' + interval (i) hour, i * 5.0, i % 10 = 0
        from range(1, 61) t(i);
    `)
  })
  return engine
}

describe('Phase 4 & 6 diagnostics wiring across agent, editor, and MCP tools', () => {
  test('save_model partitionBy, save_metric, run_query, verify_query_rewrite, and filter edits wire diagnostics', async () => {
    const { model, prompts } = scriptedModel([
      step({
        tool: 'save_model',
        input: {
          name: 'bad_part',
          sql: 'select id, created_at, amount from raw.events where not _deleted limit 20',
          partitionBy: 'created_at',
        },
      }),
      step({
        tool: 'save_model',
        input: {
          name: 'events_clean',
          sql: 'select id, created_at, amount from raw.events where not _deleted',
        },
      }),
      step({
        tool: 'save_metric',
        input: {
          id: 'clean_rev',
          label: 'Clean Revenue',
          model: 'events_clean',
          sql: 'sum(amount)',
        },
      }),
      step({
        tool: 'save_metric',
        input: {
          id: 'non_sargable_rev',
          label: 'Non-sargable Revenue',
          model: 'events_clean',
          sql: 'sum(amount)',
          rows: "strftime(created_at, '%Y-%m-%d') >= '2025-01-01'",
        },
      }),
      step({
        tool: 'run_query',
        input: { sql: 'select id, amount from raw.events limit 5' },
      }),
      step({
        tool: 'run_query',
        input: { sql: 'select id, amount from models.events_clean limit 5' },
      }),
      step({
        tool: 'verify_query_rewrite',
        input: {
          originalSql: 'select id, amount from models.events_clean order by id',
          candidateSql: 'select id, amount from models.events_clean',
        },
      }),
      step({
        tool: 'verify_query_rewrite',
        input: {
          originalSql: 'select id, amount from models.events_clean',
          candidateSql: 'select id, amount from models.events_clean where id > 10',
        },
      }),
      step({ text: 'Done.' }),
    ])
    const engine = await seedProject(async () => model)
    await converse(engine, { messages: [user('Exercise diagnostics tools')] })

    const partRes = toolOutput(prompts[1], 'save_model').value as { lintWarnings?: SqlLintWarning[] }
    expect(codes(partRes.lintWarnings ?? [])).toContain('partition-by-fallback')

    const cleanMetric = toolOutput(prompts[3], 'save_metric').value as Record<string, unknown>
    expect('lintWarnings' in cleanMetric).toBe(false)
    const dirtyMetric = toolOutput(prompts[4], 'save_metric').value as { lintWarnings?: SqlLintWarning[] }
    expect(codes(dirtyMetric.lintWarnings ?? [])).toContain('non-sargable-time-where')

    const dirtyQuery = toolOutput(prompts[5], 'run_query').value as { lintWarnings?: SqlLintWarning[] }
    expect(codes(dirtyQuery.lintWarnings ?? [])).toContain('missing-deleted-filter')
    const cleanQuery = toolOutput(prompts[6], 'run_query').value as Record<string, unknown>
    expect('lintWarnings' in cleanQuery).toBe(false)

    const eqRes = toolOutput(prompts[7], 'verify_query_rewrite').value as {
      equivalent: boolean
      rowCount?: number
    }
    expect(eqRes.equivalent).toBe(true)
    expect(eqRes.rowCount).toBe(54)
    const diffRes = toolOutput(prompts[8], 'verify_query_rewrite').value as {
      equivalent: boolean
      reason?: string
    }
    expect(diffRes).toMatchObject({ equivalent: false, reason: 'rows-differ' })

    await engine.saveDashboard(owner, {
      id: 'filter_dash',
      title: 'Filter Dash',
      blocks: [
        {
          id: 'stale_kpi',
          title: 'Stale',
          type: 'kpi',
          sql: 'select count(*) as value from models.events_clean where created_at >= now() - interval 1 day',
        },
      ],
    })
    const tools = draftTools(engine, owner, { dashboardId: 'filter_dash', turnId: 'turn-f' })
    const filterAdded = (await runTool(tools.set_filter, {
      filter: { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
    })) as { applied: boolean; lintWarnings?: SqlLintWarning[] }
    expect(filterAdded.applied).toBe(true)
    expect(codes(filterAdded.lintWarnings ?? [])).toContain('missing-clock')
    const filterRemoved = (await runTool(tools.remove_filter, { id: 'period' })) as {
      applied: boolean
      lintWarnings?: SqlLintWarning[]
    }
    expect(filterRemoved.applied).toBe(true)
    expect(codes(filterRemoved.lintWarnings ?? [])).toContain('missing-clock')
  })

  test('MCP run_query attaches advisory lintWarnings only when warnings exist', async () => {
    const engine = await seedProject()
    await engine.saveModel(
      owner,
      'events_clean',
      'select id, created_at, amount from raw.events where not _deleted',
    )
    const ctx = {
      engine,
      caller: { principal: owner, tokenId: 'tok-1' },
      signal: AbortSignal.timeout(5_000),
      now: new Date(),
      querySlot: async <T>(fn: () => Promise<T>) => fn(),
    }
    const dirty = (await runQueryTool.execute(
      { sql: 'select id, amount from raw.events limit 5' },
      ctx as never,
    )) as { lintWarnings?: SqlLintWarning[] }
    expect(codes(dirty.lintWarnings ?? [])).toContain('missing-deleted-filter')

    const clean = (await runQueryTool.execute(
      { sql: 'select id, amount from models.events_clean limit 5' },
      ctx as never,
    )) as Record<string, unknown>
    expect('lintWarnings' in clean).toBe(false)
  })

  test('storageClustering caches per table revision across repeated lint calls', async () => {
    const engine = await seedProject()
    await engine.saveModel(
      owner,
      'events_clean',
      'select id, created_at, amount from raw.events where not _deleted',
    )
    const db = duckdbOf(engine)
    let calls = 0
    const orig = db.storageClustering.bind(db)
    db.storageClustering = async (tables) => {
      calls += 1
      return orig(tables)
    }

    await engine.lintAdHocSql(owner, 'select id from models.events_clean limit 5')
    const afterFirst = calls
    await engine.lintAdHocSql(owner, 'select id, amount from models.events_clean limit 5')
    expect(afterFirst).toBe(1)
    expect(calls).toBe(1)
  })

  test('storageClustering cache refreshes on same-row model re-sort and ignores synthetic join pushdowns', async () => {
    const engine = await openTestEngine({ blank: true })
    await duckdbOf(engine).write(async (conn) => {
      await conn.run(
        `create schema raw;
         create table raw.shipments as
         select
           (i + 1)::bigint as id,
           (1 + (hash(i * 19) % 50000))::bigint as fk_id,
           timestamp '2025-01-01 00:00:00' + interval (i * 60) second as created_at,
           timestamp '2025-01-01 00:00:00' + interval ((hash(i * 31) % 30000000)) second as delivered_at
         from range(140000) t(i);
         create table raw.subs as
         select (i + 1)::bigint as fk_id from range(50000) t(i);`,
      )
    })
    await engine.saveModel(owner, 'subs', 'select fk_id from raw.subs')
    await engine.saveModel(
      owner,
      'shipments',
      'select id, created_at, delivered_at from raw.shipments order by created_at',
      { partitionBy: 'created_at' },
    )
    await engine.saveDashboard(owner, {
      id: 'ship_ops',
      title: 'Shipments',
      filters: [],
      blocks: [
        {
          id: 'w1',
          title: 'W1',
          type: 'kpi',
          sql: "select count(*) as value from models.shipments where delivered_at >= timestamp '2025-06-01 00:00:00'",
        },
        {
          id: 'w2',
          title: 'W2',
          type: 'kpi',
          sql: "select count(*) as value from models.shipments where delivered_at < timestamp '2025-09-01 00:00:00'",
        },
      ],
    })
    const before = await engine.lintModelSql(owner, {
      name: 'shipments',
      sql: 'select id, created_at, delivered_at from raw.shipments order by created_at',
      builtRows: 140_000,
      partitionBy: 'created_at',
    })
    expect(codes(before)).toContain('clustering-filter-mismatch')

    await engine.saveModel(
      owner,
      'shipments',
      'select id, created_at, delivered_at from raw.shipments order by delivered_at',
      { partitionBy: 'delivered_at' },
    )
    const after = await engine.lintModelSql(owner, {
      name: 'shipments',
      sql: 'select id, created_at, delivered_at from raw.shipments order by delivered_at',
      builtRows: 140_000,
      partitionBy: 'delivered_at',
    })
    expect(codes(after)).not.toContain('clustering-filter-mismatch')

    const joinModelWarns = await engine.lintModelSql(owner, {
      name: 'joined_shipments',
      sql: 'select r.id, r.fk_id, r.created_at from raw.shipments r join models.subs s on s.fk_id = r.fk_id order by r.created_at',
      builtRows: 140_000,
    })
    expect(codes(joinModelWarns)).not.toContain('unclustered-range-filter')
  })
})
