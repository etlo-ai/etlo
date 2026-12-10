import { afterEach, describe, expect, test } from 'bun:test'
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { toolsFor } from '../agent/agent.ts'
import { PermissionDenied } from '../auth/principal.ts'
import {
  anyoneAs,
  cleanup,
  member,
  onCleanup,
  onceForAllTests,
  openTestEngine,
  owner,
  serveTestEngine,
  viewer,
} from '../testing/harness.ts'

afterEach(cleanup)

const sharedEngine = onceForAllTests(() => openTestEngine({ blank: false }))

function caller(port: number) {
  return (method: string, path: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        authorization: 'Bearer t',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
}

describe('dashboard duplication and folder routes', () => {
  test('a viewer is refused duplicate and folder routes by the server and engine, and unauthenticated requests get 401', async () => {
    const engine = await sharedEngine()
    const asViewer = serveTestEngine(engine, 't', anyoneAs(viewer))
    const request = caller(asViewer.port!)

    expect(
      (await fetch(`http://127.0.0.1:${asViewer.port!}/api/dashboards/sales/duplicate`, { method: 'POST' }))
        .status,
    ).toBe(401)
    expect(
      (
        await fetch(`http://127.0.0.1:${asViewer.port!}/api/dashboard-folders`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Finance' }),
        })
      ).status,
    ).toBe(401)

    expect((await request('POST', '/api/dashboards/sales/duplicate')).status).toBe(403)
    expect((await request('PUT', '/api/dashboards/sales/folder', { folderId: null })).status).toBe(403)
    expect((await request('POST', '/api/dashboard-folders', { name: 'Finance' })).status).toBe(403)
    expect((await request('PUT', '/api/dashboard-folders/finance', { name: 'Revenue' })).status).toBe(403)
    expect((await request('DELETE', '/api/dashboard-folders/finance')).status).toBe(403)

    await expect(engine.duplicateDashboard(viewer, 'sales')).rejects.toBeInstanceOf(PermissionDenied)
    await expect(engine.createDashboardFolder(viewer, { name: 'Finance' })).rejects.toBeInstanceOf(
      PermissionDenied,
    )
    await expect(engine.updateDashboardFolder(viewer, 'finance', { name: 'Revenue' })).rejects.toBeInstanceOf(
      PermissionDenied,
    )
    await expect(engine.deleteDashboardFolder(viewer, 'finance')).rejects.toBeInstanceOf(PermissionDenied)
    await expect(engine.moveDashboardToFolder(viewer, 'sales', null)).rejects.toBeInstanceOf(PermissionDenied)
  })

  test('unknown ids and invalid folder payloads are refused with 400 and leave project state unchanged', async () => {
    const engine = await openTestEngine({ blank: false })
    const request = caller(serveTestEngine(engine).port!)

    const badProbes = [
      await request('POST', '/api/dashboards/nope/duplicate'),
      await request('PUT', '/api/dashboards/nope/folder', { folderId: null }),
      await request('PUT', '/api/dashboards/sales/folder', { folderId: 'missing' }),
      await request('POST', '/api/dashboard-folders', { name: '   ' }),
      await request('POST', '/api/dashboard-folders', { name: 'Finance', color: 'blue' }),
      await request('POST', '/api/dashboard-folders', { name: 'Finance', dashboardId: 'nope' }),
      await request('PUT', '/api/dashboard-folders/missing', { name: 'Revenue' }),
      await request('DELETE', '/api/dashboard-folders/missing'),
    ]
    for (const response of badProbes) {
      expect(response.status).toBe(400)
    }

    const overview = await engine.overview(owner)
    expect(overview.dashboardFolders).toEqual([])
    expect(overview.dashboards.map((dashboard) => dashboard.id)).toEqual(['sales'])
  })

  test('folder CRUD, move, duplicate inside folder, and undo work end to end', async () => {
    const engine = await openTestEngine({ blank: false })
    const request = caller(serveTestEngine(engine).port!)

    const created = await request('POST', '/api/dashboard-folders', {
      name: 'Finance',
      color: '#5c8dd6',
      dashboardId: 'sales',
    })
    expect(created.status).toBe(200)
    const createdBody = (await created.json()) as {
      folder: { id: string; name: string; color?: string; dashboards: string[] }
    }
    expect(createdBody.folder).toEqual({
      id: 'finance',
      name: 'Finance',
      color: '#5c8dd6',
      dashboards: ['sales'],
    })

    const duplicated = await request('POST', '/api/dashboards/sales/duplicate')
    expect(duplicated.status).toBe(200)
    const duplicatedBody = (await duplicated.json()) as {
      dashboard: { id: string; title: string }
      commit: string | null
    }
    expect(duplicatedBody.dashboard.id).toBe('sales_copy')
    expect(duplicatedBody.dashboard.title).toBe('Sales pipeline (copy)')
    expect(duplicatedBody.commit).not.toBeNull()

    const afterDuplicate = await engine.overview(owner)
    expect(afterDuplicate.dashboardFolders).toEqual([
      { id: 'finance', name: 'Finance', color: '#5c8dd6', dashboards: ['sales', 'sales_copy'] },
    ])

    const updated = await request('PUT', '/api/dashboard-folders/finance', { name: 'Revenue', color: null })
    expect(updated.status).toBe(200)
    expect((await engine.overview(owner)).dashboardFolders).toEqual([
      { id: 'finance', name: 'Revenue', dashboards: ['sales', 'sales_copy'] },
    ])

    const removedFolder = await request('DELETE', '/api/dashboard-folders/finance')
    expect(removedFolder.status).toBe(200)
    const afterDelete = await engine.overview(owner)
    expect(afterDelete.dashboardFolders).toEqual([])
    expect(
      afterDelete.dashboards.map((dashboard) => dashboard.id).sort((a, b) => a.localeCompare(b)),
    ).toEqual(['sales', 'sales_copy'])
  })

  test('refuses symlinked project.json on folder writes without touching external target', async () => {
    const engine = await openTestEngine({ blank: false })
    const outsideDir = await mkdtemp(join(tmpdir(), 'etlo-symlink-outside-'))
    onCleanup(() => rm(outsideDir, { recursive: true, force: true }))
    const outsideFile = join(outsideDir, 'outside.json')
    await writeFile(outsideFile, '{"secret":"keep-me"}\n')
    const projectJson = join(engine.root, 'project.json')
    await rm(projectJson, { force: true })
    await symlink(outsideFile, projectJson)

    const request = caller(serveTestEngine(engine).port!)
    const response = await request('POST', '/api/dashboard-folders', { name: 'Injected' })
    expect(response.status).toBe(400)
    expect(await readFile(outsideFile, 'utf8')).toBe('{"secret":"keep-me"}\n')
    expect((await engine.overview(owner)).dashboardFolders).toEqual([])
  })

  test('concurrent duplicates pick distinct ids and failed folder cleanup does not delete the dashboard file', async () => {
    const engine = await openTestEngine({ blank: false })
    const [first, second] = await Promise.all([
      engine.duplicateDashboard(owner, 'sales'),
      engine.duplicateDashboard(owner, 'sales'),
    ])
    expect(new Set([first.result.id, second.result.id]).size).toBe(2)

    await engine.createDashboardFolder(owner, { name: 'Locked', dashboardId: first.result.id })
    const projectJson = join(engine.root, 'project.json')
    await chmod(projectJson, 0o444)
    onCleanup(() => chmod(projectJson, 0o644).catch(() => {}))
    await expect(engine.deleteDashboard(owner, first.result.id)).rejects.toThrow()
    expect((await engine.overview(owner)).dashboards.map((dashboard) => dashboard.id)).toContain(
      first.result.id,
    )
  })

  test('agent folder tools refuse viewers and support turn-scoped create, update, move, delete, get_project, and undo', async () => {
    const engine = await openTestEngine({ blank: false })
    const viewerTools = toolsFor(engine, viewer, { keepsThemes: false })
    const callOptions = { toolCallId: 'c1', messages: [], context: {} }

    await expect(
      viewerTools.save_dashboard_folder.execute!({ name: 'Finance' }, callOptions),
    ).rejects.toBeInstanceOf(PermissionDenied)
    await expect(viewerTools.save_dashboard_folder.execute!({}, callOptions)).rejects.toBeInstanceOf(
      PermissionDenied,
    )
    await expect(
      viewerTools.move_dashboard_to_folder.execute!({ dashboardId: 'sales', folderId: null }, callOptions),
    ).rejects.toBeInstanceOf(PermissionDenied)
    await expect(
      viewerTools.delete_dashboard_folder.execute!({ id: 'finance' }, callOptions),
    ).rejects.toBeInstanceOf(PermissionDenied)

    const memberTools = toolsFor(engine, member, { keepsThemes: false })
    await engine.beginAgentTurn(member, 'turn-folders-1')
    const created = await memberTools.save_dashboard_folder.execute!(
      { name: 'Finance', color: '#5c8dd6', dashboardId: 'sales' },
      callOptions,
    )
    expect(created).toMatchObject({
      action: 'created',
      folder: { id: 'finance', name: 'Finance', color: '#5c8dd6', dashboards: ['sales'] },
    })

    const updated = await memberTools.save_dashboard_folder.execute!(
      { id: 'finance', name: 'Revenue', color: null },
      callOptions,
    )
    expect(updated).toMatchObject({
      action: 'updated',
      folder: { id: 'finance', name: 'Revenue', dashboards: ['sales'] },
    })

    const project = (await memberTools.get_project.execute!({}, callOptions)) as {
      dashboardFolders: { id: string; name: string; dashboards: string[] }[]
    }
    expect(project.dashboardFolders).toEqual([{ id: 'finance', name: 'Revenue', dashboards: ['sales'] }])

    await memberTools.move_dashboard_to_folder.execute!({ dashboardId: 'sales', folderId: null }, callOptions)
    expect((await engine.overview(member)).dashboardFolders).toEqual([
      { id: 'finance', name: 'Revenue', dashboards: [] },
    ])

    await memberTools.move_dashboard_to_folder.execute!(
      { dashboardId: 'sales', folderId: 'finance' },
      callOptions,
    )
    await engine.endAgentTurn(member, 'turn-folders-1', 'Organize dashboards')
    expect((await engine.overview(member)).dashboardFolders).toEqual([
      { id: 'finance', name: 'Revenue', dashboards: ['sales'] },
    ])

    await engine.undo(member, { turnId: 'turn-folders-1' })
    expect((await engine.overview(member)).dashboardFolders).toEqual([])

    await engine.beginAgentTurn(member, 'turn-folders-2')
    await expect(memberTools.save_dashboard_folder.execute!({}, callOptions)).rejects.toThrow(/Pass name/)
    await memberTools.save_dashboard_folder.execute!(
      { name: 'Ops', color: null, dashboardId: 'sales' },
      callOptions,
    )
    await expect(
      memberTools.save_dashboard_folder.execute!({ id: 'ops', dashboardId: 'sales' }, callOptions),
    ).rejects.toThrow(/move_dashboard_to_folder/)
    await expect(memberTools.save_dashboard_folder.execute!({ id: 'ops' }, callOptions)).rejects.toThrow(
      /Pass name or color/,
    )
    const deleted = await memberTools.delete_dashboard_folder.execute!({ id: 'ops' }, callOptions)
    expect(deleted).toEqual({ deleted: 'ops', folders: [] })
    await engine.endAgentTurn(member, 'turn-folders-2', 'Folder validation and delete')
    expect((await engine.overview(member)).dashboardFolders).toEqual([])
    expect((await engine.overview(member)).dashboards.map((dashboard) => dashboard.id)).toEqual(['sales'])
  })
})
