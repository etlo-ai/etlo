import { describe, expect, test } from 'bun:test'
import { deriveDashboardCopyId } from '../dashboards/lifecycle.ts'
import {
  createDashboardFolder,
  deleteDashboardFolder,
  insertDashboardAfterInFolder,
  moveDashboardToFolder,
  projectFileWithDashboardFolders,
  readDashboardFolders,
  removeDashboardFromFolders,
  updateDashboardFolder,
} from './dashboard-folders.ts'

describe('dashboard folders persistence', () => {
  test('round-trips folders inside project.json while preserving existing project settings', () => {
    const base = JSON.stringify({ timezone: 'Europe/Berlin', currency: 'EUR' }, null, 2)
    const folders = [{ id: 'finance', name: 'Finance', color: '#5c8dd6', dashboards: ['sales'] }]

    const written = projectFileWithDashboardFolders(base, folders)
    expect(JSON.parse(written)).toEqual({
      timezone: 'Europe/Berlin',
      currency: 'EUR',
      dashboardFolders: folders,
    })
    expect(readDashboardFolders(written)).toEqual(folders)

    const cleared = projectFileWithDashboardFolders(written, [])
    expect(JSON.parse(cleared)).toEqual({ timezone: 'Europe/Berlin', currency: 'EUR' })
    expect(readDashboardFolders(cleared)).toEqual([])
  })

  test('ignores malformed entries and deduplicates dashboard ids across folders', () => {
    const raw = JSON.stringify({
      dashboardFolders: [
        { id: 'one', name: 'One', color: '#AABBCC', dashboards: ['sales', 'sales', 'ops'] },
        { id: 'one', name: 'Duplicate id', dashboards: ['other'] },
        { id: 'two', name: 'Two', color: 'not-a-hex', dashboards: ['sales', 'kpi'] },
        { id: 'bad id', name: 'Invalid id', dashboards: [] },
        { id: 'blank', name: '   ', dashboards: [] },
      ],
    })

    expect(readDashboardFolders(raw)).toEqual([
      { id: 'one', name: 'One', color: '#aabbcc', dashboards: ['sales', 'ops'] },
      { id: 'two', name: 'Two', dashboards: ['kpi'] },
    ])
  })

  test('refuses to overwrite malformed project.json when saving folders', () => {
    const broken = '{\n  "timezone": "Europe/Berlin",\n}'
    expect(() =>
      projectFileWithDashboardFolders(broken, [{ id: 'finance', name: 'Finance', dashboards: [] }]),
    ).toThrow(/not valid JSON/)
    expect(() =>
      projectFileWithDashboardFolders('[]', [{ id: 'finance', name: 'Finance', dashboards: [] }]),
    ).toThrow(/must hold a JSON object/)
  })
})

describe('dashboard folder operations', () => {
  test('creates unique ids, rejects duplicate names case-insensitively, and optionally places a dashboard', () => {
    const first = createDashboardFolder([], {
      name: 'Revenue & Sales',
      color: '#46B29D',
      dashboardId: 'sales',
    })
    expect(first.folder).toEqual({
      id: 'revenue_sales',
      name: 'Revenue & Sales',
      color: '#46b29d',
      dashboards: ['sales'],
    })

    expect(() => createDashboardFolder(first.folders, { name: 'revenue & sales' })).toThrow(/already exists/)

    const second = createDashboardFolder(first.folders, { name: 'Revenue-Sales', dashboardId: 'sales' })
    expect(second.folder.id).toBe('revenue_sales_2')
    expect(second.folders[0]!.dashboards).toEqual([])
    expect(second.folders[1]!.dashboards).toEqual(['sales'])
  })

  test('updates name and color, including clearing color with null', () => {
    const { folders } = createDashboardFolder([], { name: 'Finance', color: '#5c8dd6' })
    const renamed = updateDashboardFolder(folders, 'finance', { name: 'Revenue', color: null })
    expect(renamed.folder).toEqual({ id: 'finance', name: 'Revenue', dashboards: [] })
  })

  test('moves dashboards between folders, ungroups with null, inserts copies after source, and deletes folders', () => {
    const a = createDashboardFolder([], { name: 'Finance', dashboardId: 'sales' })
    const b = createDashboardFolder(a.folders, { name: 'Ops' })

    const withCopy = insertDashboardAfterInFolder(b.folders, 'sales', 'sales_copy')!
    expect(withCopy[0]!.dashboards).toEqual(['sales', 'sales_copy'])

    const moved = moveDashboardToFolder(withCopy, 'sales', 'ops')
    expect(moved[0]!.dashboards).toEqual(['sales_copy'])
    expect(moved[1]!.dashboards).toEqual(['sales'])

    const ungrouped = moveDashboardToFolder(moved, 'sales', null)
    expect(ungrouped[1]!.dashboards).toEqual([])

    const pruned = removeDashboardFromFolders(ungrouped, 'sales_copy')
    expect(pruned[0]!.dashboards).toEqual([])

    const deleted = deleteDashboardFolder(pruned, 'finance')
    expect(deleted.folders.map((folder) => folder.id)).toEqual(['ops'])
  })

  test('validates names, colors, and unknown folder ids', () => {
    expect(() => createDashboardFolder([], { name: '   ' })).toThrow(/needs a name/)
    expect(() => createDashboardFolder([], { name: 'line1\nline2' })).toThrow(/one line/)
    expect(() => createDashboardFolder([], { name: 'a'.repeat(61) })).toThrow(/at most 60/)
    expect(() => createDashboardFolder([], { name: 'Ok', color: 'red' })).toThrow(/6-digit hex/)
    expect(() => moveDashboardToFolder([], 'sales', 'missing')).toThrow(/Unknown folder "missing"/)
  })

  test('derives unique dashboard copy ids', () => {
    expect(deriveDashboardCopyId('sales', new Set(['sales']))).toBe('sales_copy')
    expect(deriveDashboardCopyId('sales', new Set(['sales', 'sales_copy']))).toBe('sales_copy_2')
    expect(deriveDashboardCopyId('sales_copy', new Set(['sales', 'sales_copy']))).toBe('sales_copy_2')
  })
})
