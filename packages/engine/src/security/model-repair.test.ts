import { afterEach, describe, expect, test } from 'bun:test'
import { chmod, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { NotAMember, PermissionDenied } from '../auth/principal.ts'
import { memorySecrets } from '../testing/memory-secrets.ts'
import {
  admin,
  anyoneAs,
  cleanup,
  member,
  onCleanup,
  openTestEngine,
  owner,
  serveTestEngine,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'
import { keyApi } from './fixtures.ts'

afterEach(cleanup)

const SECRET = 'SUPERSECRETKEY123'

function caller(port: number, token = 't') {
  return (method: string, path: string, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...headers },
    })
}

async function syncedKeyedEngine(secret = SECRET) {
  const secrets = memorySecrets()
  const engine = await openTestEngine({ allowPrivateNetwork: true, secrets })
  const { spec } = keyApi(secret)
  await engine.saveConnector(owner, spec())
  await engine.createSource(owner, {
    id: 'keyed',
    name: 'Keyed CRM',
    connector: 'keyed',
    config: { key: secret },
  })
  return { engine, secrets }
}

describe('model repair route authentication and role enforcement', () => {
  test('refuses unauthenticated, non-member, and viewer principals while allowing member, admin, and owner', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(owner, 'orders', 'select 1 as id')
    const dir = join(workspaceOf(engine).root, 'models')
    await writeFile(join(dir, 'orders.sql'), 'select 1 as id union all select 1 as id\n')
    await writeFile(
      join(dir, 'orders.json'),
      JSON.stringify({
        checks: [{ id: 'unique_id', kind: 'unique', columns: ['id'], onFail: 'block' }],
      }),
    )
    await engine['modelRuntime'].buildModels()

    const asViewer = serveTestEngine(engine, 't', anyoneAs(viewer))
    const asMember = serveTestEngine(engine, 't', anyoneAs(member))
    const asAdmin = serveTestEngine(engine, 't', anyoneAs(admin))
    const nobody = serveTestEngine(engine, 't', {
      authenticate: async () => {
        throw new NotAMember()
      },
    })

    expect((await fetch(`http://127.0.0.1:${asViewer.port}/api/models/orders/repair`)).status).toBe(401)
    expect((await caller(nobody.port!)('GET', '/api/models/orders/repair')).status).toBe(403)
    expect((await caller(asViewer.port!)('GET', '/api/models/orders/repair')).status).toBe(403)
    await expect(engine.modelRepairRequest(viewer, 'orders')).rejects.toBeInstanceOf(PermissionDenied)

    const memberRes = await caller(asMember.port!)('GET', '/api/models/orders/repair')
    expect(memberRes.status).toBe(200)
    const memberBody = (await memberRes.json()) as { message: string }
    expect(memberBody.message).toContain('models.orders')
    expect(memberBody.message).toContain('unique_id')

    const adminRes = await caller(asAdmin.port!)('GET', '/api/models/orders/repair')
    expect(adminRes.status).toBe(200)

    const unknown = await caller(asMember.port!)('GET', '/api/models/nope/repair')
    expect(unknown.status).toBe(400)
    const staged = await caller(asMember.port!)('GET', '/api/models/__stage_orders/repair')
    expect(staged.status).toBe(400)
  })

  test('refuses repair requests for a healthy model with no build or check failures', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(owner, 'healthy', 'select 1 as id', {
      checks: [{ id: 'unique_id', kind: 'unique', columns: ['id'], onFail: 'block' }],
    })
    const asMember = serveTestEngine(engine, 't', anyoneAs(member))
    const res = await caller(asMember.port!)('GET', '/api/models/healthy/repair')
    expect(res.status).toBe(400)
  })
})

describe('model repair message content and secret redaction', () => {
  test('includes failing check details, up to 3 masked sample rows, and upstream sync outcomes', async () => {
    const { engine } = await syncedKeyedEngine()
    const outcome = await engine.sync(owner, 'keyed')
    expect(outcome.status).toBe('succeeded')

    await engine.saveModel(owner, 'items_model', 'select id from keyed.items')
    const dir = join(workspaceOf(engine).root, 'models')
    await writeFile(
      join(dir, 'items_model.sql'),
      `select id, '${SECRET}' as token from keyed.items union all select id, '${SECRET}' from keyed.items union all select 2, '${SECRET}' union all select 2, '${SECRET}' union all select 3, '${SECRET}' union all select 3, '${SECRET}' union all select 4, '${SECRET}' union all select 4, '${SECRET}'\n`,
    )
    await writeFile(
      join(dir, 'items_model.json'),
      JSON.stringify({
        checks: [{ id: 'unique_id', kind: 'unique', columns: ['id'], onFail: 'block' }],
      }),
    )
    await engine['modelRuntime'].buildModels()

    const { message } = await engine.modelRepairRequest(member, 'items_model')
    expect(message).toContain('models.items_model')
    expect(message).toContain('unique_id')
    expect(message).toContain('4 offending rows')
    expect(message).toContain('Keyed CRM')
    expect(message).toContain('succeeded')
    expect(message).toContain('last passing build')
    expect(message).not.toContain(SECRET)

    const sampleLine = message.split('\n').find((line) => line.includes('Sample rows:'))
    expect(sampleLine).toBeDefined()
    const samples = JSON.parse(sampleLine!.slice(sampleLine!.indexOf('['))) as unknown[]
    expect(samples).toHaveLength(3)
  })

  test('covers SQL build errors, unreadable sidecars, and warning check failures without leaking secrets', async () => {
    const { engine } = await syncedKeyedEngine()
    const dir = join(workspaceOf(engine).root, 'models')

    await writeFile(join(dir, 'broken_sql.sql'), `select '${SECRET}'::integer as bad\n`)
    await writeFile(join(dir, 'bad_sidecar.sql'), 'select 1 as id\n')
    await writeFile(join(dir, 'bad_sidecar.json'), `{ "${SECRET}": `)
    await writeFile(join(dir, 'warned.sql'), `select 1 as id, '${SECRET}' as status\n`)
    await writeFile(
      join(dir, 'warned.json'),
      JSON.stringify({
        checks: [
          { id: 'allowed_status', kind: 'accepted_values', column: 'status', values: ['ok'], onFail: 'warn' },
        ],
      }),
    )
    await engine['modelRuntime'].buildModels()

    const sqlRepair = await engine.modelRepairRequest(member, 'broken_sql')
    expect(sqlRepair.message).toContain('models.broken_sql')
    expect(sqlRepair.message).toContain('Could not convert string')
    expect(sqlRepair.message).not.toContain(SECRET)

    const sidecarRepair = await engine.modelRepairRequest(member, 'bad_sidecar')
    expect(sidecarRepair.message).toContain('models.bad_sidecar')
    expect(sidecarRepair.message).toContain('models/bad_sidecar.json')
    expect(sidecarRepair.message).not.toContain(SECRET)

    const warnRepair = await engine.modelRepairRequest(member, 'warned')
    expect(warnRepair.message).toContain('models.warned')
    expect(warnRepair.message).toContain('allowed_status')
    expect(warnRepair.message).toContain('***')
    expect(warnRepair.message).not.toContain(SECRET)
  })

  test('fails closed and leaks no secret when sources folder is unreadable during repair redaction', async () => {
    const { engine } = await syncedKeyedEngine()
    const dir = join(workspaceOf(engine).root, 'models')
    await writeFile(join(dir, 'leaky_sql.sql'), `select '${SECRET}'::integer as n\n`)
    await engine['modelRuntime'].buildModels()

    const sourcesDir = join(workspaceOf(engine).root, 'sources')
    await chmod(sourcesDir, 0o000)
    onCleanup(() => chmod(sourcesDir, 0o755))

    const { message } = await engine.modelRepairRequest(member, 'leaky_sql')
    expect(message).not.toContain(SECRET)
  })
})
