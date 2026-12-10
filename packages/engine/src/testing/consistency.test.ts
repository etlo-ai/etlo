import { afterEach, describe, expect, test } from 'bun:test'
import { assertEngineConsistency } from './consistency.ts'
import { cleanup, closeTestEngine, demoEngine, duckdbOf, metaOf, openTestEngine, owner } from './harness.ts'

afterEach(cleanup)

describe('assertEngineConsistency', () => {
  test('passes on a clean synced engine with models', async () => {
    const engine = await demoEngine()
    await engine.saveModel(owner, 'deal_total', 'select count(*)::int as n from demo.deal')

    await expect(assertEngineConsistency(engine)).resolves.toBeUndefined()
  })

  test('fails when a ghost table_revisions row exists for a dropped DuckDB table or view', async () => {
    const engine = await openTestEngine({ allowInconsistentState: true })
    await engine.saveModel(owner, 'gone_model', 'select 1 as id')
    await duckdbOf(engine).dropTable('models', 'gone_model')

    await expect(assertEngineConsistency(engine)).rejects.toThrow(
      'Ghost table_revisions entry "models.gone_model"',
    )
  })

  test('fails when a live table row count or data drifts from meta.sqlite', async () => {
    const engine = await openTestEngine({ allowInconsistentState: true })
    await engine.saveModel(owner, 'items', 'select 1 as id')
    await duckdbOf(engine).write((conn) => conn.run('insert into models.items values (2)'))

    await expect(assertEngineConsistency(engine)).rejects.toThrow(
      /Row count mismatch for "models\.items": meta\.sqlite has 1, DuckDB has 2.*Fingerprint mismatch for "models\.items"/s,
    )
  })

  test('fails when a live table data changes without changing row count', async () => {
    const engine = await openTestEngine({ allowInconsistentState: true })
    await engine.saveModel(owner, 'items', 'select 1 as id')
    await duckdbOf(engine).write((conn) => conn.run('update models.items set id = 99'))

    await expect(assertEngineConsistency(engine)).rejects.toThrow('Fingerprint mismatch for "models.items"')
  })

  test('fails when an orphaned _sync_stage table or models.__stage_* table remains', async () => {
    const engine = await openTestEngine({ allowInconsistentState: true })
    await duckdbOf(engine).write((conn) => conn.run('create table _sync_stage.leftover (id bigint)'))
    await duckdbOf(engine).stageModel('leftover_model', 'select 1 as id')

    await expect(assertEngineConsistency(engine)).rejects.toThrow(
      /Orphaned staging table "_sync_stage\.leftover".*Orphaned staging table "models\.__stage_leftover_model"/s,
    )
  })

  test('fails when a sync_runs row remains stuck in running state', async () => {
    const engine = await openTestEngine({ allowInconsistentState: true })
    metaOf(engine).syncRuns.startRun('stuck-run-1', 'demo', owner.subject.id)

    await expect(assertEngineConsistency(engine)).rejects.toThrow(
      'Stuck sync_runs row "stuck-run-1" for source "demo" remains in "running" state',
    )
  })

  test('closeTestEngine runs the consistency auditor automatically unless opted out', async () => {
    const audited = await openTestEngine()
    metaOf(audited).syncRuns.startRun('leaked-run', 'demo', owner.subject.id)

    await expect(closeTestEngine(audited)).rejects.toThrow('Stuck sync_runs row "leaked-run"')

    const optedOut = await openTestEngine({ allowInconsistentState: true })
    metaOf(optedOut).syncRuns.startRun('intentional-crash', 'demo', owner.subject.id)

    await expect(closeTestEngine(optedOut)).resolves.toBeUndefined()
  })
})
