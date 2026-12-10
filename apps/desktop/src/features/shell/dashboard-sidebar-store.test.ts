import { describe, expect, test } from 'bun:test'
import {
  createDashboardSidebarStore,
  organizeDashboards,
  type DashboardSummary,
} from '~/features/shell/dashboard-sidebar-store'
import { clampSectionColor, FOLDER_COLORS, sectionTintStyle } from '~/features/shell/sidebar-colors'

function memoryStorage() {
  const data = new Map<string, string>()
  return {
    read: (key: string) => data.get(key) ?? null,
    write: (key: string, value: string | null) => {
      if (value === null) data.delete(key)
      else data.set(key, value)
    },
  }
}

const dash = (id: string, title: string): DashboardSummary => ({
  id,
  title,
  sources: [],
  problem: null,
})

describe('dashboardSidebarStore', () => {
  test('persists pins and collapsed folder states across store instances', () => {
    const storage = memoryStorage()
    const first = createDashboardSidebarStore(storage)

    first.togglePin('sales')
    first.toggleFolderCollapsed('finance')
    first.togglePinnedCollapsed()

    expect(first.getSnapshot().pinnedIds).toEqual(['sales'])
    expect(first.getSnapshot().collapsedFolderIds).toEqual(['finance'])
    expect(first.getSnapshot().pinnedCollapsed).toBe(true)

    const reloaded = createDashboardSidebarStore(storage)
    expect(reloaded.getSnapshot().pinnedIds).toEqual(['sales'])
    expect(reloaded.getSnapshot().collapsedFolderIds).toEqual(['finance'])
    expect(reloaded.getSnapshot().pinnedCollapsed).toBe(true)

    reloaded.expandFolder('finance')
    reloaded.togglePin('sales')
    expect(reloaded.getSnapshot().pinnedIds).toEqual([])
    expect(reloaded.getSnapshot().collapsedFolderIds).toEqual([])
  })

  test('inline folder creation re-opens a collapsed section, trims name, and forwards optional dashboardId', () => {
    const store = createDashboardSidebarStore(memoryStorage())
    const created: { name: string; dashboardId?: string }[] = []

    store.setSectionOpen(false)
    expect(store.getSnapshot().sectionOpen).toBe(false)

    store.startCreateFolder('sales')
    expect(store.getSnapshot().sectionOpen).toBe(true)
    store.editCreateFolderDraft('  Revenue  ')
    store.finishCreateFolder(true, (input) => {
      created.push(input)
    })
    store.finishCreateFolder(true, (input) => {
      created.push(input)
    })

    expect(created).toEqual([{ name: 'Revenue', dashboardId: 'sales' }])
    expect(store.getSnapshot().creatingFolder).toBeNull()

    store.startCreateFolder(null)
    store.editCreateFolderDraft('Ignored')
    store.finishCreateFolder(false, (input) => {
      created.push(input)
    })
    expect(created).toHaveLength(1)
  })

  test('organizes pinned shortcuts, folders, and ungrouped dashboards cleanly', () => {
    const dashboards = [dash('sales', 'Sales'), dash('ops', 'Ops'), dash('growth', 'Growth')]
    const folders = [
      { id: 'finance', name: 'Finance', color: '#5c8dd6', dashboards: ['sales', 'deleted_id'] },
      { id: 'empty', name: 'Empty', dashboards: [] },
    ]
    const organized = organizeDashboards(dashboards, folders, ['ops', 'missing', 'sales'])

    expect(organized.pinned.map((d) => d.id)).toEqual(['ops', 'sales'])
    expect(organized.folders.map((entry) => [entry.folder.id, entry.dashboards.map((d) => d.id)])).toEqual([
      ['finance', ['sales']],
      ['empty', []],
    ])
    expect(organized.ungrouped.map((d) => d.id)).toEqual(['ops', 'growth'])
    expect(organized.folderByDashboardId.get('sales')?.id).toBe('finance')
    expect(organized.folderByDashboardId.get('ops')).toBeUndefined()
  })
})

describe('sidebar-colors', () => {
  test('keeps curated presets unchanged, clamps extreme colors, and rejects invalid strings', () => {
    expect(clampSectionColor(FOLDER_COLORS[0]!.value)).toBe(FOLDER_COLORS[0]!.value)
    expect(clampSectionColor('#00ff00')).toMatch(/^#[0-9a-f]{6}$/)
    expect(clampSectionColor('#00ff00')).not.toBe('#00ff00')
    expect(clampSectionColor('not-a-color')).toBeUndefined()
    expect(sectionTintStyle('#5c8dd6') as Record<string, string>).toEqual({
      '--section-tint': '#5c8dd6',
      '--section-ink-dark': expect.stringMatching(/^#[0-9a-f]{6}$/),
      '--section-ink-light': expect.stringMatching(/^#[0-9a-f]{6}$/),
    })
  })
})
