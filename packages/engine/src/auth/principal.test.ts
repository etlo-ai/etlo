import { afterEach, describe, expect, test } from 'bun:test'
import { can, type Permission, PermissionDenied, type Role, tokenAuthenticator } from './principal.ts'
import { type Engine, undoPermission } from '../engine.ts'
import type { EngineEvent } from '../shared/types.ts'
import { authorOf } from '../workspace/history.ts'
import {
  admin,
  anyoneAs,
  cleanup,
  demoEngine,
  historyOf,
  member,
  openTestEngine,
  principal,
  serveTestEngine,
  viewer,
  workspaceOf,
  onceForAllTests,
} from '../testing/harness.ts'

afterEach(cleanup)

const sharedEngine = onceForAllTests(() => openTestEngine({ blank: false }))

const ROLES: Role[] = ['viewer', 'member', 'admin', 'owner']
const PERMISSIONS: Permission[] = ['read', 'edit', 'manage', 'own']

describe('roles', () => {
  test('each role has the permissions up to its rank', () => {
    const table = ROLES.map((role) => PERMISSIONS.filter((permission) => can(role, permission)))
    expect(table).toEqual([
      ['read'],
      ['read', 'edit'],
      ['read', 'edit', 'manage'],
      ['read', 'edit', 'manage', 'own'],
    ])
  })

  test('the token authenticator yields an owner for the right token only', async () => {
    const auth = tokenAuthenticator('secret', { id: 'ada', name: 'Ada' })
    const request = (authorization?: string) =>
      new Request('http://engine/api/overview', { headers: authorization ? { authorization } : {} })
    expect(await auth.authenticate(request('Bearer secret'), 'activity')).toEqual({
      subject: { id: 'ada', name: 'Ada' },
      role: 'owner',
    })
    expect(await auth.authenticate(request('Bearer secre'), 'activity')).toBeNull()
    expect(await auth.authenticate(request('Bearer secret2'), 'activity')).toBeNull()
    expect(await auth.authenticate(request(), 'activity')).toBeNull()
  })

  test('undoing a commit under sources/ or connectors/ is admin work', () => {
    expect(undoPermission(['models/deals.sql', 'dashboards/sales.json'])).toBe('edit')
    expect(undoPermission(['dashboards/sales.json', 'sources/hubspot.json'])).toBe('manage')
    expect(undoPermission(['connectors/todoist/connector.json'])).toBe('manage')
    expect(undoPermission([])).toBe('edit')
  })
})

describe('Engine methods check the principal', () => {
  test('a viewer is refused anything beyond reading, with the role that would do', async () => {
    const engine = await sharedEngine()
    expect((await engine.overview(viewer)).dashboards.length).toBeGreaterThan(0)
    const refused = await engine
      .createSource(viewer, { name: 'X', connector: 'csv', config: {} })
      .catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(PermissionDenied)
    expect((refused as PermissionDenied).permission).toBe('manage')
    expect((refused as PermissionDenied).message).toContain('admin role')
    await expect(engine.saveModel(viewer, 'x', 'select 1 as x')).rejects.toBeInstanceOf(PermissionDenied)
    await expect(engine.runAgentTurn(viewer, { messages: [] })).rejects.toBeInstanceOf(PermissionDenied)
  })

  test('a member edits but does not manage', async () => {
    const engine = await openTestEngine()
    const saved = await engine.saveModel(member, 'one', 'select 1 as x')
    expect(saved.result.table).toBe('models.one')
    await expect(engine.agentSettings(member)).rejects.toBeInstanceOf(PermissionDenied)
    await expect(engine.startSync(member, 'demo')).rejects.toBeInstanceOf(PermissionDenied)
    expect(await engine.agentSettings(admin)).toMatchObject({ provider: expect.any(String) })
  })

  test('undoing a commit that touched sources needs manage; a models commit needs edit', async () => {
    const engine = await openTestEngine()
    const model = await engine.saveModel(admin, 'one', 'select 1 as x')
    await workspaceOf(engine).saveSource({ id: 'extra', name: 'Extra', connector: 'csv', config: {} })
    const sourceCommit = await historyOf(engine).commit('Added source Extra', authorOf(admin.subject))
    expect(sourceCommit).not.toBeNull()

    const refused = await engine.undo(member, { id: sourceCommit! }).catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(PermissionDenied)
    expect((refused as PermissionDenied).permission).toBe('manage')
    expect(await workspaceOf(engine).source('extra')).toBeDefined()

    await engine.undo(admin, { id: sourceCommit! })
    expect(await workspaceOf(engine).source('extra')).toBeUndefined()

    await engine.undo(member, { id: model.commit! })
    expect((await workspaceOf(engine).models()).some((model) => model.name === 'one')).toBe(false)
  })
})

describe('HTTP layer', () => {
  async function servedAs(who: ReturnType<typeof principal>, engine?: Engine) {
    const served = engine ?? (await openTestEngine())
    const server = serveTestEngine(served, 't', anyoneAs(who))
    const base = `http://127.0.0.1:${server.port}`
    function request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
      return fetch(`${base}${path}`, {
        method,
        headers: { authorization: 'Bearer anything', 'content-type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    }
    return { engine: served, request }
  }

  test('a 403 from deeper down is a 403 too', async () => {
    const { engine, request } = await servedAs(member)
    await workspaceOf(engine).saveSource({ id: 'extra', name: 'Extra', connector: 'csv', config: {} })
    const commit = await historyOf(engine).commit('Added source Extra', authorOf(admin.subject))
    const response = await request('POST', '/api/undo', { id: commit })
    expect(response.status).toBe(403)
  })

  test('a save with a stale If-Match is a 409; a current one or none saves', async () => {
    const { engine, request } = await servedAs(member, await demoEngine())
    const intro = '/api/dashboards/sales/blocks/intro'
    const head = await historyOf(engine).head()
    expect(head).not.toBeNull()

    const current = await request('PUT', intro, { markdown: 'One' }, { 'if-match': head! })
    expect(current.status).toBe(200)
    const { commit } = (await current.json()) as { commit: string }
    expect(typeof commit).toBe('string')

    const stale = await request('PUT', intro, { markdown: 'Two' }, { 'if-match': head! })
    expect(stale.status).toBe(409)
    expect(((await stale.json()) as { error: string }).error).toContain('Reload')

    const unknown = await request('PUT', intro, { markdown: 'Two' }, { 'if-match': 'not-the-head' })
    expect([400, 409]).toContain(unknown.status)

    expect((await request('PUT', intro, { markdown: 'Three' })).status).toBe(200)
  })
})

describe('the turn lock through the engine', () => {
  test('turns need edit, and a subscriber joining mid-turn is told who holds the lock', async () => {
    const engine = await openTestEngine()
    const ada = principal('member')
    ada.subject = { id: 'ada', name: 'Ada' }

    await expect(engine.beginAgentTurn(viewer, 'turn-v')).rejects.toBeInstanceOf(PermissionDenied)
    await expect(engine.endAgentTurn(viewer, 'turn-v', 'x')).rejects.toBeInstanceOf(PermissionDenied)
    expect(engine['turns'].current).toBeUndefined()

    await engine.beginAgentTurn(ada, 'turn-a')
    const late: EngineEvent[] = []
    engine.subscribe(member, (event) => late.push(event))()
    expect(late).toEqual([{ type: 'agent-turn', status: 'started', by: { id: 'ada', name: 'Ada' } }])

    await engine.endAgentTurn(ada, 'turn-a', 'Ada did things')
    expect(engine['turns'].current).toBeUndefined()
    const idle: EngineEvent[] = []
    engine.subscribe(member, (event) => idle.push(event))()
    expect(idle).toEqual([])
  })
})
