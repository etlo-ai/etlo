import { afterEach, describe, expect, test } from 'bun:test'
import { defineConnector } from '@etlo/connector-sdk'
import type { EngineEvent } from '../shared/types.ts'
import { cleanup, inProcess, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'

afterEach(cleanup)

describe('sync completion ordering', () => {
  test('isSyncing is already false and overview reports not syncing when the terminal sync event fires', async () => {
    const connector = defineConnector({
      id: 'simple',
      name: 'Simple',
      version: '0.1.0',
      description: 'Single-row connector for finish-order proof',
      hosts: [],
      configFields: [],
      async discover() {
        return [
          {
            name: 'items',
            primaryKey: ['id'],
            syncMode: 'snapshot',
            columns: { id: 'BIGINT', label: 'VARCHAR' },
          },
        ]
      },
      async *read() {
        yield { type: 'records', records: [{ id: 1, label: 'one' }] }
      },
    })
    const engine = await openTestEngine(inProcess([connector]))
    await workspaceOf(engine).saveSource({
      id: 'simple',
      name: 'Simple',
      connector: 'simple',
      config: {},
    })
    await engine.sync(owner, 'simple')

    const observed: { event: EngineEvent; syncingAtEmit: boolean; overviewSyncing: boolean }[] = []
    const checks: Promise<void>[] = []
    engine.on((event) => {
      if (event.type !== 'sync' || event.sourceId !== 'simple' || event.status === 'running') return
      const syncingAtEmit = engine.isSyncing(owner, 'simple')
      checks.push(
        engine.overview(owner).then((overview) => {
          const source = overview.sources.find((s) => s.id === 'simple')
          observed.push({ event, syncingAtEmit, overviewSyncing: source?.syncing ?? false })
        }),
      )
    })

    const outcome = await engine.sync(owner, 'simple')
    expect(outcome.status).toBe('succeeded')
    expect(outcome.changedTables).toEqual([])
    await Promise.all(checks)

    expect(observed).toHaveLength(1)
    expect(observed[0]!.syncingAtEmit).toBe(false)
    expect(observed[0]!.overviewSyncing).toBe(false)
  })
})
