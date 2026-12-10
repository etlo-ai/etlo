import { afterEach, describe, expect, test } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  anyoneAs,
  cleanup,
  openTestEngine,
  owner,
  serveTestEngine,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'

afterEach(cleanup)

const revenueDashboard = (id: string, sql: string) => ({
  id,
  title: 'Revenue',
  blocks: [
    {
      id: 'total',
      type: 'kpi' as const,
      title: 'Total',
      sql,
    },
  ],
})

describe('dashboard blockedModels metadata', () => {
  test('returns empty blockedModels when read models pass or only warn, and lists a model held on an earlier build when blocked', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(owner, 'deals', 'select 1 as id, 100 as amount union all select 2, 200', {
      timeColumn: null,
      dimensions: null,
      checks: [
        { id: 'unique_id', kind: 'unique', columns: ['id'], onFail: 'block' },
        { id: 'positive', kind: 'sql', sql: 'select * from {{this}} where amount < 0', onFail: 'warn' },
      ],
    })
    await engine.saveDashboard(
      owner,
      revenueDashboard('sales', 'select sum(amount) as value from models.deals'),
    )

    const passing = await engine.dashboard(viewer, 'sales')
    expect(passing.blockedModels).toEqual([])
    expect(passing.widgets[0]!.result?.rows).toEqual([{ value: 300 }])

    const dir = join(workspaceOf(engine).root, 'models')
    await writeFile(join(dir, 'deals.sql'), 'select 1 as id, -50 as amount union all select 2, 200\n')
    const warning = await engine.dashboard(viewer, 'sales')
    expect(warning.blockedModels).toEqual([])
    expect(warning.widgets[0]!.result?.rows).toEqual([{ value: 150 }])

    await writeFile(join(dir, 'deals.sql'), 'select 1 as id, 999 as amount union all select 1, 888\n')
    const blocked = await engine.dashboard(viewer, 'sales')
    expect(blocked.blockedModels).toHaveLength(1)
    expect(blocked.blockedModels[0]).toMatchObject({
      name: 'deals',
      table: 'models.deals',
      heldLive: true,
    })
    expect(blocked.widgets[0]!.result?.rows).toEqual([{ value: 150 }])

    const server = serveTestEngine(engine, 't', anyoneAs(viewer))
    const response = await fetch(`http://127.0.0.1:${server.port}/api/dashboards/sales`, {
      headers: { authorization: 'Bearer t' },
    })
    expect(response.status).toBe(200)
    const payload = (await response.json()) as { blockedModels: { name: string; heldLive: boolean }[] }
    expect(payload.blockedModels).toMatchObject([{ name: 'deals', heldLive: true }])

    const draft = await engine.dashboardDraft(owner, 'sales')
    expect(draft.blockedModels).toMatchObject([{ name: 'deals', heldLive: true }])
  })

  test('includes transitive upstream blocked models and models with unreadable sidecars', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(owner, 'base_deals', 'select 1 as id, 50 as amount', {
      checks: [{ id: 'unique_id', kind: 'unique', columns: ['id'], onFail: 'block' }],
    })
    await engine.saveModel(owner, 'rollup', 'select sum(amount) as total from models.base_deals')
    await engine.saveDashboard(owner, revenueDashboard('exec', 'select total as value from models.rollup'))

    expect((await engine.dashboard(owner, 'exec')).blockedModels).toEqual([])

    const dir = join(workspaceOf(engine).root, 'models')
    await writeFile(join(dir, 'base_deals.sql'), 'select 1 as id, 10 as amount union all select 1, 20\n')
    const transitive = await engine.dashboard(viewer, 'exec')
    expect(transitive.blockedModels).toMatchObject([
      { name: 'base_deals', table: 'models.base_deals', heldLive: true },
    ])

    await writeFile(join(dir, 'base_deals.sql'), 'select 1 as id, 50 as amount\n')
    await writeFile(join(dir, 'rollup.json'), '{not valid json')
    const unreadable = await engine.dashboard(viewer, 'exec')
    expect(unreadable.blockedModels).toMatchObject([
      { name: 'rollup', table: 'models.rollup', heldLive: true },
    ])
  })
})
