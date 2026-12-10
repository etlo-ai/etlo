import { defineConnector, type ReplicationApproval } from '@etlo/connector-sdk'
import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, inProcess, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'
import { memorySecrets } from '../testing/memory-secrets.ts'

afterEach(cleanup)

describe('replication approval database binding', () => {
  test('a failed move never restores an older binding over another edit, and a moved source never runs an older database approval', async () => {
    const handed: ReplicationApproval[] = []
    const replicating = defineConnector({
      id: 'replicating',
      name: 'Replicating',
      version: '1.0.0',
      description: 'test',
      hosts: [],
      configFields: [
        { key: 'changes', label: 'How changes are read', type: 'string' },
        { key: 'database', label: 'Database', type: 'string' },
      ],
      discover: async () => [
        { name: 'items', primaryKey: ['id'], columns: { id: 'BIGINT' }, syncMode: 'incremental' },
      ],
      async *read() {},
      sourceRead: {
        chosenBy: { key: 'changes', value: 'replication' },
        databaseBy: ['database'],
        ready: async () => ({ lacks: [], statements: [] }),
        async *read(_ctx, { approval }) {
          handed.push(approval)
          yield* []
        },
        cleanUp: async () => [],
      },
    })
    const engine = await openTestEngine(inProcess([replicating]))
    const first = { slot: 'etlo_first', publication: 'etlo_first' }
    const created = await engine.createSource(owner, {
      name: 'Replicated',
      connector: 'replicating',
      config: { changes: 'replication', database: 'first' },
      approvedReplication: first,
    })
    const { id } = created.result
    const ws = workspaceOf(engine)
    const realSave = ws.saveSource.bind(ws)
    ws.saveSource = async (source) => {
      if (source.config.database === 'third') throw new Error('ENOSPC: no space left on device')
      await realSave(source)
    }

    const second = { slot: 'etlo_second', publication: 'etlo_second' }
    const third = { slot: 'etlo_third', publication: 'etlo_third' }
    const [saved, failed] = await Promise.allSettled([
      engine.editSource(owner, id, { config: { database: 'second' }, approvedReplication: second }),
      engine.editSource(owner, id, { config: { database: 'third' }, approvedReplication: third }),
    ])
    expect(saved.status).toBe('fulfilled')
    expect(failed.status).toBe('rejected')

    await engine.sync(owner, id)
    expect(handed.at(-1)).toEqual({ status: 'approved', names: second })

    ws.saveSource = realSave
    await ws.saveSource({ ...(await ws.source(id))!, config: { database: 'fourth', changes: 'replication' } })
    await engine.sync(owner, id)
    expect(handed.at(-1)).toEqual({ status: 'not-approved' })
  })

  test('a secret-store failure during editSource restores the previous source config on disk', async () => {
    const handed: ReplicationApproval[] = []
    const replicating = defineConnector({
      id: 'replicating',
      name: 'Replicating',
      version: '1.0.0',
      description: 'test',
      hosts: [],
      configFields: [
        { key: 'changes', label: 'How changes are read', type: 'string' },
        { key: 'database', label: 'Database', type: 'string' },
      ],
      discover: async () => [
        { name: 'items', primaryKey: ['id'], columns: { id: 'BIGINT' }, syncMode: 'incremental' },
      ],
      async *read() {},
      sourceRead: {
        chosenBy: { key: 'changes', value: 'replication' },
        databaseBy: ['database'],
        ready: async () => ({ lacks: [], statements: [] }),
        async *read(_ctx, { approval }) {
          handed.push(approval)
          yield* []
        },
        cleanUp: async () => [],
      },
    })
    let failWrites = false
    const backing = memorySecrets()
    const secrets = {
      get: (scope: string, key: string) => backing.get(scope, key),
      delete: (scope: string, key: string) => backing.delete(scope, key),
      set: async (scope: string, key: string, value: string) => {
        if (failWrites) throw new Error('keychain locked')
        return backing.set(scope, key, value)
      },
    }
    const engine = await openTestEngine({ ...inProcess([replicating]), secrets })
    const first = { slot: 'etlo_first', publication: 'etlo_first' }
    const created = await engine.createSource(owner, {
      name: 'Replicated',
      connector: 'replicating',
      config: { changes: 'replication', database: 'first' },
      approvedReplication: first,
    })
    const { id } = created.result

    failWrites = true
    const second = { slot: 'etlo_second', publication: 'etlo_second' }
    await expect(
      engine.editSource(owner, id, { config: { database: 'second' }, approvedReplication: second }),
    ).rejects.toThrow('keychain locked')

    const onDisk = await workspaceOf(engine).source(id)
    expect(onDisk?.config.database).toBe('first')
    failWrites = false
    await engine.sync(owner, id)
    expect(handed.at(-1)).toEqual({ status: 'approved', names: first })
  })
})
