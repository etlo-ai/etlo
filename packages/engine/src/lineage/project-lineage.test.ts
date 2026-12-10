import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { cleanup, demoEngine, duckdbOf, onCleanup, workspaceOf } from '../testing/harness.ts'
import { ProjectLineage } from './project-lineage.ts'

afterEach(cleanup)

describe('ProjectLineage schema caching', () => {
  test('reuses cached workspace graph across row-only revision bumps and invalidates on schema changes', async () => {
    const engine = await demoEngine()
    const db = duckdbOf(engine)
    const tablesSpy = spyOn(db, 'tables')
    onCleanup(() => tablesSpy.mockRestore())

    const projectLineage = new ProjectLineage({
      db,
      workspace: workspaceOf(engine),
      revisions: engine['revisions'],
      mask: async (texts) => texts,
    })

    await projectLineage.graph()
    const callsAfterWarm = tablesSpy.mock.calls.length
    expect(callsAfterWarm).toBeGreaterThan(0)

    await db.write((conn) => conn.run('update demo.deal set amount = amount + 1'))
    await engine['revisions'].check('demo', 'deal')
    await projectLineage.graph()
    expect(tablesSpy.mock.calls.length).toBe(callsAfterWarm)

    await db.write((conn) => conn.run('alter table demo.deal add column extra_note varchar'))
    await engine['revisions'].check('demo', 'deal')
    await projectLineage.graph()
    expect(tablesSpy.mock.calls.length).toBeGreaterThan(callsAfterWarm)
  })
})
