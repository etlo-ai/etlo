import { afterEach, describe, expect, test } from 'bun:test'
import { chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { NotAMember, PermissionDenied } from '../auth/principal.ts'
import type { DashboardDef, WidgetDef } from '../shared/types.ts'
import {
  anyoneAs,
  cleanup,
  onCleanup,
  openTestEngine,
  owner,
  recordingLogger,
  serveTestEngine,
  until,
  viewer,
  workspaceOf,
  onceForAllTests,
} from '../testing/harness.ts'
import { keyApi } from './fixtures.ts'

afterEach(cleanup)

const sharedEngine = onceForAllTests(() => openTestEngine({ blank: false }))

const SECRET = 'SUPERSECRETKEY123'

function caller(port: number) {
  return (method: string, path: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
}

interface KeyedEngineOptions {
  secret?: string
  log?: ReturnType<typeof recordingLogger>['log']
}

async function keyedEngine({ secret = SECRET, log = recordingLogger().log }: KeyedEngineOptions = {}) {
  const engine = await openTestEngine({ allowPrivateNetwork: true, log, blank: false })
  const { spec } = keyApi(secret)
  await engine.saveConnector(owner, spec())
  await engine.createSource(owner, {
    id: 'keyed',
    name: 'Keyed',
    connector: 'keyed',
    config: { key: secret },
  })
  await until(
    () => engine.isSyncing(owner, 'keyed'),
    (syncing) => !syncing,
  )
  return engine
}

const errorOf = async (response: Response) => ((await response.json()) as { error: string }).error

const quoting = (id: string): DashboardDef => ({
  id,
  title: 'Leaky',
  blocks: [{ id: 'leak', title: 'Leak', type: 'kpi', sql: `select '${SECRET}'::integer as value` }],
})

describe("the dashboard editor's draft routes", () => {
  test('a viewer is refused each of them, by the server and by the engine, and no draft is made', async () => {
    const engine = await sharedEngine()
    const sales = (await workspaceOf(engine).dashboard('sales'))!
    const request = caller(serveTestEngine(engine, 't', anyoneAs(viewer)).port!)

    expect((await request('PUT', '/api/dashboards/sales/draft', sales)).status).toBe(403)
    expect((await request('GET', '/api/dashboards/sales/draft')).status).toBe(403)
    expect((await request('POST', '/api/dashboards/sales/draft/save')).status).toBe(403)
    expect((await request('DELETE', '/api/dashboards/sales/draft')).status).toBe(403)
    expect((await request('GET', '/api/dashboards/sales')).status).toBe(200)

    await expect(engine.replaceDashboardDraft(viewer, 'sales', sales)).rejects.toBeInstanceOf(
      PermissionDenied,
    )
    await expect(engine.dashboardDraft(viewer, 'sales')).rejects.toBeInstanceOf(PermissionDenied)
    await expect(engine.saveDashboardDraft(viewer, 'sales')).rejects.toBeInstanceOf(PermissionDenied)
    await expect(engine.discardDashboardDraft(viewer, 'sales')).rejects.toBeInstanceOf(PermissionDenied)
    expect((await engine.dashboardDraft(owner, 'sales')).draft).toBe(false)
  })

  test('an unknown dashboard is refused on each, by name', async () => {
    const engine = await sharedEngine()
    const request = caller(serveTestEngine(engine).port!)
    const probes = [
      await request('PUT', '/api/dashboards/nope/draft', quoting('nope')),
      await request('GET', '/api/dashboards/nope/draft'),
      await request('POST', '/api/dashboards/nope/draft/save'),
      await request('DELETE', '/api/dashboards/nope/draft'),
    ]
    for (const response of probes) {
      expect(response.status).toBe(400)
      expect(await errorOf(response)).toStartWith('Unknown dashboard "nope"')
    }
  })

  test("a saved secret quoted by a draft widget's error comes back masked, in its results and in a refused save", async () => {
    const engine = await keyedEngine()
    const request = caller(serveTestEngine(engine).port!)

    expect((await request('PUT', '/api/dashboards/sales/draft', quoting('sales'))).status).toBe(200)

    const results = await request('GET', '/api/dashboards/sales/draft')
    const { widgets } = (await results.json()) as { widgets: { error: string | null }[] }
    expect(widgets[0]!.error).toContain("Could not convert string '***'")
    expect(widgets[0]!.error).not.toContain(SECRET)

    const saved = await request('POST', '/api/dashboards/sales/draft/save')
    const refusal = (await saved.json()) as { saved: boolean; errors: { error: string }[] }
    expect(refusal.saved).toBe(false)
    expect(refusal.errors[0]!.error).toContain("Could not convert string '***'")
    expect(JSON.stringify(refusal)).not.toContain(SECRET)
  })
})

describe("a saved dashboard's read", () => {
  test("a saved secret quoted by a widget's error comes back masked to a viewer", async () => {
    const engine = await keyedEngine()
    await workspaceOf(engine).saveDashboard(quoting('leaky'))
    const request = caller(serveTestEngine(engine, 't', anyoneAs(viewer)).port!)

    const read = await request('GET', '/api/dashboards/leaky')
    const { widgets } = (await read.json()) as { widgets: { error: string | null }[] }
    expect(widgets[0]!.error).toContain("Could not convert string '***'")
    expect(JSON.stringify(widgets)).not.toContain(SECRET)

    const streamed = await request('GET', '/api/dashboards/leaky/stream')
    expect(streamed.status).toBe(200)
    const frames = (await streamed.text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; widget?: { error: string | null } })
    const widgetFrames = frames.filter((frame) => frame.type === 'widget')
    expect(widgetFrames[0]!.widget!.error).toContain("Could not convert string '***'")
    expect(JSON.stringify(widgetFrames)).not.toContain(SECRET)
  })

  test('GET /api/dashboards/:id/stream enforces auth, allows viewers, refuses unknown dashboards, and handles abort', async () => {
    const engine = await sharedEngine()
    const asViewer = serveTestEngine(engine, 't', anyoneAs(viewer))
    const nobody = serveTestEngine(engine, 't', {
      authenticate: async () => {
        throw new NotAMember()
      },
    })
    const get = (port: number, path: string, headers: Record<string, string> = {}, signal?: AbortSignal) =>
      fetch(`http://127.0.0.1:${port}${path}`, { headers, signal })
    const bearer = { authorization: 'Bearer t' }

    expect((await get(asViewer.port!, '/api/dashboards/sales/stream')).status).toBe(401)
    expect((await get(nobody.port!, '/api/dashboards/sales/stream', bearer)).status).toBe(403)
    const unknown = await get(asViewer.port!, '/api/dashboards/nope/stream', bearer)
    expect(unknown.status).toBe(400)
    expect(await errorOf(unknown)).toStartWith('Unknown dashboard "nope"')

    const ok = await get(asViewer.port!, '/api/dashboards/sales/stream', bearer)
    expect(ok.status).toBe(200)
    await ok.text()

    const abort = new AbortController()
    const aborted = await get(asViewer.port!, '/api/dashboards/sales/stream', bearer, abort.signal)
    abort.abort()
    await aborted.body?.cancel().catch(() => {})
  })

  test.each(['sources', 'connectors'])(
    "with the %s folder unreadable, a widget's error that quotes a saved secret is never returned",
    async (folder) => {
      const engine = await keyedEngine()
      await engine.sync(owner, 'keyed')
      await workspaceOf(engine).saveDashboard(quoting('leaky'))
      const unreadable = join(workspaceOf(engine).root, folder)
      await chmod(unreadable, 0o000)
      onCleanup(() => chmod(unreadable, 0o755))
      const request = caller(serveTestEngine(engine, 't', anyoneAs(viewer)).port!)

      for (const path of ['/api/dashboards/leaky', '/api/dashboards/leaky/stream']) {
        const read = await request('GET', path)
        expect((await read.text()).includes(SECRET)).toBe(false)
        expect(read.ok).toBe(false)
      }
    },
  )

  test("a saved secret quoted by a select filter's options error comes back masked to a viewer", async () => {
    const engine = await keyedEngine()
    await workspaceOf(engine).saveDashboard({
      id: 'leaky',
      title: 'Leaky',
      filters: [
        { id: 'leak', label: 'Leak', type: 'select', options: `select '${SECRET}'::integer as value` },
      ],
      blocks: [],
    })
    const request = caller(serveTestEngine(engine, 't', anyoneAs(viewer)).port!)

    const read = await request('GET', '/api/dashboards/leaky/filter-options')
    const options = (await read.json()) as Record<string, { error: string | null }>
    expect(options.leak!.error).toContain("Could not convert string '***'")
    expect(JSON.stringify(options)).not.toContain(SECRET)
  })

  test('structured filters param refuses malformed shapes, unknown keys, and oversized exclude/value lists', async () => {
    const engine = await sharedEngine()
    const request = caller(serveTestEngine(engine, 't', anyoneAs(viewer)).port!)

    const badShapes = [
      { owner: { exclude: ['Ada'], extra: 1 } },
      { owner: { include: ['Ada'] } },
      { owner: { exclude: [true] } },
      { owner: { exclude: 'Ada' } },
      { owner: [{}] },
      { q: { op: 'unknown', value: 'a' } },
      { q: { op: 'is_empty', value: 'a' } },
      { q: { op: 'contains', value: 123 } },
      { q: { op: 'contains', value: 'a', extra: 1 } },
      { min: { op: 'gte', value: '100' } },
      { min: { op: 'between', min: 1 } },
      { min: { op: 'between', min: 1, max: 2, extra: 3 } },
      { min: { op: 'is_not_empty', min: 1 } },
    ]
    for (const payload of badShapes) {
      const qs = encodeURIComponent(JSON.stringify(payload))
      expect((await request('GET', `/api/dashboards/sales?filters=${qs}`)).status).toBe(400)
      expect(
        (
          await request('POST', '/api/dashboards/sales/explore', {
            widgetId: 'open_pipeline',
            filters: payload,
          })
        ).status,
      ).toBe(400)
    }

    const tooMany = encodeURIComponent(
      JSON.stringify({ owner: { exclude: Array.from({ length: 101 }, (_, i) => `v${i}`) } }),
    )
    const tooManyRes = await request('GET', `/api/dashboards/sales?filters=${tooMany}`)
    expect(tooManyRes.status).toBe(200)
    const tooManyJson = (await tooManyRes.json()) as { filterProblems: Record<string, string> }
    expect(tooManyJson.filterProblems.owner).toContain('at most 100 values')

    const tooLong = encodeURIComponent(JSON.stringify({ owner: { exclude: ['x'.repeat(501)] } }))
    const tooLongRes = await request('GET', `/api/dashboards/sales?filters=${tooLong}`)
    expect(tooLongRes.status).toBe(200)
    const tooLongJson = (await tooLongRes.json()) as { filterProblems: Record<string, string> }
    expect(tooLongJson.filterProblems.owner).toContain('value is too long')
  })

  test('GET /api/dashboards/:id/filter-options validates filters param and refuses invalid JSON, malformed shapes, and oversized values', async () => {
    const engine = await sharedEngine()
    const request = caller(serveTestEngine(engine, 't', anyoneAs(viewer)).port!)

    expect((await request('GET', '/api/dashboards/sales/filter-options?filters=%7Bbad')).status).toBe(400)

    const badShapes = [
      { owner: { exclude: ['Ada'], extra: 1 } },
      { owner: { include: ['Ada'] } },
      { owner: [{}] },
      { q: { op: 'unknown', value: 'a' } },
      { min: { op: 'between', min: 1 } },
    ]
    for (const payload of badShapes) {
      const qs = encodeURIComponent(JSON.stringify(payload))
      expect((await request('GET', `/api/dashboards/sales/filter-options?filters=${qs}`)).status).toBe(400)
    }

    const tooMany = encodeURIComponent(
      JSON.stringify({ owner: { exclude: Array.from({ length: 101 }, (_, i) => `v${i}`) } }),
    )
    expect((await request('GET', `/api/dashboards/sales/filter-options?filters=${tooMany}`)).status).toBe(400)

    const tooLong = encodeURIComponent(JSON.stringify({ owner: ['x'.repeat(501)] }))
    expect((await request('GET', `/api/dashboards/sales/filter-options?filters=${tooLong}`)).status).toBe(400)

    const unknown = encodeURIComponent(JSON.stringify({ unknown_filter: 'value' }))
    expect((await request('GET', `/api/dashboards/sales/filter-options?filters=${unknown}`)).status).toBe(200)
  })
})

describe("a saved dashboard's save", () => {
  test('a saved secret in the title or quoted by the rebuild that fails after the save is masked in the one line logged', async () => {
    const secret = 'supersecretmodel123'
    const { log, lines } = recordingLogger()
    const engine = await keyedEngine({ secret, log })
    await engine.saveModel(owner, secret, 'select 1 as n')
    const quoted = join(workspaceOf(engine).root, 'models', `${secret}.sql`)
    await chmod(quoted, 0o000)
    onCleanup(() => chmod(quoted, 0o644))
    const logged = lines.length

    const saved = await engine.saveDashboard(owner, {
      id: 'plain',
      title: `Notes on ${secret}`,
      blocks: [{ id: 'one', title: 'One', type: 'kpi', sql: 'select 1 as value' }],
    })

    expect(saved.result.saved).toBe(true)
    const loggedAfter = lines.slice(logged)
    const rebuildFailures = loggedAfter.filter(
      (line) => line.level === 'error' && line.message.includes('but rebuilding'),
    )
    expect(rebuildFailures).toHaveLength(1)
    expect(rebuildFailures[0]!.message).toContain('Saved dashboard Notes on ***, but rebuilding')
    expect(rebuildFailures[0]!.message).toContain('models/***.sql')
    for (const line of loggedAfter) expect(line.message).not.toContain(secret)
  })

  test("a saved secret quoted by a widget's error comes back masked in a refused save", async () => {
    const engine = await keyedEngine()

    const saved = await engine.saveDashboard(owner, quoting('leaky'))

    if (saved.result.saved) throw new Error('A dashboard whose widget fails was saved')
    expect(saved.result.errors[0]!.error).toContain("Could not convert string '***'")
    expect(JSON.stringify(saved.result.errors)).not.toContain(SECRET)
  })

  test("a saved secret quoted by a widget's error comes back masked in the live values a text edit reports", async () => {
    const engine = await keyedEngine()
    const leaky = quoting('leaky')
    await workspaceOf(engine).saveDashboard({
      ...leaky,
      blocks: [{ id: 'note', type: 'text', markdown: 'A note' }, ...leaky.blocks],
    })
    const request = caller(serveTestEngine(engine).port!)

    const edited = await request('PUT', '/api/dashboards/leaky/blocks/note', {
      markdown: 'Up {{leak.value}}',
    })

    const { unresolved } = (await edited.json()) as { unresolved: { missing: string }[] }
    expect(unresolved[0]!.missing).toContain("Could not convert string '***'")
    expect(JSON.stringify(unresolved)).not.toContain(SECRET)
  })
})

describe("a turn's kept value changes", () => {
  test('GET /api/turns/:id/value-changes needs a member credential, answers a viewer, and quotes no saved secret', async () => {
    const engine = await keyedEngine()
    await engine.saveModel(owner, 'leak', 'select 1 as value')
    await engine.saveModel(owner, 'parsed', 'select value::integer as n from models.leak')
    const widget: WidgetDef = {
      id: 'leak',
      title: 'Leak',
      type: 'kpi',
      sql: 'select value::integer as value from models.leak',
    }
    await engine.saveDashboard(owner, { id: 'leaky', title: 'Leaky', blocks: [widget] })
    await engine.beginAgentTurn(owner, 'leaking-turn')
    await engine.saveModel(owner, 'leak', `select '${SECRET}' as value`, { changes: engine.turnChanges })
    await engine.endAgentTurn(owner, 'leaking-turn', 'Leak the key')
    const asViewer = serveTestEngine(engine, 't', anyoneAs(viewer))
    const nobody = serveTestEngine(engine, 't', {
      authenticate: async () => {
        throw new NotAMember()
      },
    })
    const get = (port: number, headers: Record<string, string> = {}) =>
      fetch(`http://127.0.0.1:${port}/api/turns/leaking-turn/value-changes`, { headers })
    const bearer = { authorization: 'Bearer anything' }

    expect((await get(asViewer.port!)).status).toBe(401)
    expect((await get(nobody.port!, bearer)).status).toBe(403)
    const read = await get(asViewer.port!, bearer)
    expect(read.status).toBe(200)
    const body = await read.text()
    const masked = expect.stringContaining("Could not convert string '***'")
    expect(JSON.parse(body)).toMatchObject({
      kind: 'kept',
      changes: {
        changed: [{ widget: { id: 'leak' }, changes: [{ kind: 'fails', error: masked }] }],
        failingModels: [{ name: 'parsed', error: masked }],
      },
    })
    expect(body).not.toContain(SECRET)
  })
})
