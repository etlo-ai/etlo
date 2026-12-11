import { chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'bun:test'
import { PermissionDenied } from '../auth/principal.ts'
import {
  cleanup,
  duckdbOf,
  openTestEngine,
  owner,
  saveSourceSecrets,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'

afterEach(cleanup)

describe('save_models and catalog column profile security boundaries', () => {
  test('save_models enforces edit permission, refuses non-SELECT/invalid names, masks secrets, and rolls back atomically', async () => {
    const secret = 'etlo_batch_model_secret_987654'
    const engine = await openTestEngine({ blank: true })
    await workspaceOf(engine).saveSource({ id: 'billing', name: 'Billing', connector: 'demo', config: {} })
    await saveSourceSecrets(engine, 'billing', { apiKey: secret })

    await expect(engine.saveModels(viewer, [{ name: 'a', sql: 'select 1 as id' }])).rejects.toBeInstanceOf(
      PermissionDenied,
    )

    await expect(
      engine.saveModels(owner, [
        { name: 'good_a', sql: 'select 1 as id' },
        { name: '../escape', sql: 'select 1 as id' },
      ]),
    ).rejects.toThrow()
    expect((await engine.modelList(owner)).map((m) => m.name)).toEqual([])

    await expect(
      engine.saveModels(owner, [
        { name: 'good_a', sql: 'select 1 as id' },
        { name: 'bad_b', sql: 'drop table if exists models.good_a' },
      ]),
    ).rejects.toThrow()
    expect((await engine.modelList(owner)).map((m) => m.name)).toEqual([])

    let leaked: unknown
    try {
      await engine.saveModels(owner, [
        { name: 'good_a', sql: 'select 1 as id' },
        { name: 'bad_b', sql: `select * from missing_${secret}` },
      ])
    } catch (error) {
      leaked = error
    }
    expect(leaked).toBeInstanceOf(Error)
    expect((leaked as Error).message).not.toContain(secret)
    expect((await engine.modelList(owner)).map((m) => m.name)).toEqual([])
  })

  test('catalog column profiles mask workspace secrets (including across 60-char boundary) and fail closed', async () => {
    const secret = 'etlo_profile_secret_token_445566'
    const straddling = `${'a'.repeat(50)}${secret}_tail`
    const engine = await openTestEngine({ blank: true })
    const db = duckdbOf(engine)
    await db.write(async (conn) => {
      await conn.run(
        `create schema raw;
         create table raw.audit (kind varchar, created_at date);
         insert into raw.audit values
           ('ok', date '2025-01-01'),
           ('${secret}', date '2025-01-02'),
           ('${straddling}', date '2025-01-03');`,
      )
    })
    await workspaceOf(engine).saveSource({ id: 'billing', name: 'Billing', connector: 'demo', config: {} })
    await saveSourceSecrets(engine, 'billing', { apiKey: secret })

    const entries = await engine.catalog(owner, { profiles: true })
    const audit = entries.find((entry) => entry.table === 'raw.audit')
    expect(audit?.profile?.topValues?.kind).toBeDefined()
    const serialized = JSON.stringify(audit)
    expect(serialized).not.toContain(secret)
    expect(serialized).not.toContain(secret.slice(0, 12))
    expect(serialized).toContain('***')

    const sourcesDir = join(engine.root, 'sources')
    await chmod(sourcesDir, 0o000)
    try {
      const failClosed = await engine.catalog(owner, { profiles: true })
      const auditFailClosed = failClosed.find((entry) => entry.table === 'raw.audit')
      expect(JSON.stringify(auditFailClosed)).not.toContain(secret)
    } finally {
      await chmod(sourcesDir, 0o755)
    }
  })
})
