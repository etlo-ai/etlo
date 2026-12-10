import type { ForgetTarget, RemovedFromDashboard, WidgetResult } from './widgets.ts'
import type { MaskSecrets } from '../shared/masking.ts'
import type { Timings } from '../shared/timings.ts'
import type { DashboardDef } from '../shared/types.ts'
import { insertDashboardAfterInFolder, removeDashboardFromFolders } from '../workspace/dashboard-folders.ts'
import { PROJECT_FILE } from '../workspace/project-file.ts'
import { type ChangeContext, type RebuildAfterCommit, unchanged } from '../workspace/project-change.ts'
import { unknownIdError, validateId, type Workspace } from '../workspace/workspace.ts'
import { titleProblem, type DashboardCheck } from './dashboards.ts'
import { isText, replaceTextBlock } from './layout.ts'
import { checkLiveValues, type UnresolvedWritten } from './live-values.ts'
import { maskedErrors } from './masked-errors.ts'
import { widgetTimes } from './save-cost.ts'
import type { ProjectSnapshot } from './value-changes.ts'

export interface DashboardLifecycleOptions {
  workspace: Workspace
  rebuildAfterCommit: RebuildAfterCommit<ProjectSnapshot>
  beforeQuery: () => Promise<void>
  checkDashboard: (dashboard: DashboardDef) => Promise<DashboardCheck>
  widgets: (dashboard: DashboardDef) => Promise<WidgetResult[]>
  forgetWidgets: (target: ForgetTarget) => Promise<unknown>
  mask: MaskSecrets
}

export interface DashboardEdit extends ChangeContext {
  ifMatch?: string
}

export interface DashboardSave extends DashboardEdit {
  unresolvedWritten: UnresolvedWritten
}

interface InPlaceEdit {
  message: string
  transform: (current: DashboardDef) => DashboardDef
}

const MAX_DUPLICATE_ATTEMPTS = 5

class CopyIdTaken extends Error {}

export function deriveDashboardCopyId(sourceId: string, existingIds: ReadonlySet<string>): string {
  const base = sourceId.replace(/_copy(?:_\d+)?$/, '')
  const candidates = (index: number) => {
    const tail = index === 1 ? '_copy' : `_copy_${index}`
    return `${base.slice(0, 63 - tail.length)}${tail}`
  }
  for (let index = 1; index < 10_000; index += 1) {
    const candidate = candidates(index)
    if (existingIds.has(candidate)) continue
    try {
      validateId(candidate)
      return candidate
    } catch {}
  }
  throw new Error(`Could not pick a unique id for a copy of "${sourceId}"; delete some copies and try again`)
}

function checkTitle(title: string, previous: DashboardDef) {
  const trimmed = title.trim()
  if (trimmed === '') throw new Error(`A dashboard needs a title; type one, or keep "${previous.title}"`)
  const problem = titleProblem(trimmed)
  if (problem) throw new Error(problem)
  return trimmed
}

function removedFrom(dashboard: DashboardDef, previous: DashboardDef | undefined): RemovedFromDashboard {
  const gone = (before: { id: string }[] | undefined, after: { id: string }[] | undefined) => {
    const kept = new Set(after?.map((item) => item.id))
    return (before ?? []).map((item) => item.id).filter((id) => !kept.has(id))
  }
  return {
    widgetIds: gone(previous?.blocks, dashboard.blocks),
    filterIds: gone(previous?.filters, dashboard.filters),
  }
}

function writtenText(dashboard: DashboardDef, previous: DashboardDef | undefined) {
  const before = new Map(previous?.blocks.filter(isText).map((block) => [block.id, block.markdown]))
  return dashboard.blocks
    .filter(isText)
    .filter((block) => before.get(block.id) !== block.markdown)
    .map((block) => block.id)
}

export class DashboardLifecycle {
  private readonly workspace: Workspace
  private readonly rebuildAfterCommit: RebuildAfterCommit<ProjectSnapshot>
  private readonly beforeQuery: () => Promise<void>
  private readonly checkDashboard: (dashboard: DashboardDef) => Promise<DashboardCheck>
  private readonly widgets: (dashboard: DashboardDef) => Promise<WidgetResult[]>
  private readonly forgetWidgets: (target: ForgetTarget) => Promise<unknown>
  private readonly mask: MaskSecrets

  constructor(options: DashboardLifecycleOptions) {
    this.workspace = options.workspace
    this.rebuildAfterCommit = options.rebuildAfterCommit
    this.beforeQuery = options.beforeQuery
    this.checkDashboard = options.checkDashboard
    this.widgets = options.widgets
    this.forgetWidgets = options.forgetWidgets
    this.mask = options.mask
  }

  async save(dashboard: DashboardDef, { by, changes, ifMatch, unresolvedWritten }: DashboardSave) {
    validateId(dashboard.id)
    await this.beforeQuery()
    const checkedDashboard = await this.checkDashboard(dashboard)
    if (!checkedDashboard.ok) {
      return unchanged({
        saved: false as const,
        errors: await maskedErrors(checkedDashboard.errors, this.mask),
      })
    }
    const previousUnlessUnreadable = await this.workspace.dashboard(dashboard.id).catch(() => undefined)
    const checkedWidgets = checkedDashboard.widgets
    const checked = await checkLiveValues(dashboard, checkedWidgets, {
      mask: this.mask,
      written: writtenText(dashboard, previousUnlessUnreadable),
      unresolvedWritten,
    })
    if (checked.refusals.length > 0) return unchanged({ saved: false as const, errors: checked.refusals })
    const message = `Saved dashboard ${dashboard.title}`
    const saved = await changes.make({
      paths: [this.workspace.projectFile('dashboards', dashboard.id)],
      message,
      by,
      expectHead: ifMatch,
      run: () => this.workspace.saveDashboard(dashboard),
    })
    await this.forgetWidgets({
      kind: 'removed',
      dashboardId: dashboard.id,
      removed: removedFrom(dashboard, previousUnlessUnreadable),
    })
    await checkedDashboard.cacheResults()
    const rebuilt = await this.rebuildAfterCommit(message)
    const work: Timings = {
      models: [],
      widgets: [...widgetTimes(dashboard, checkedWidgets), ...(rebuilt?.timings.widgets ?? [])],
    }
    const { liveValues, unresolved } = checked
    const result = {
      saved: true as const,
      dashboard: dashboard.id,
      blocks: dashboard.blocks.length,
      liveValues,
      unresolved,
    }
    return { ...saved, result, work }
  }

  async delete(id: string, { by, changes }: ChangeContext) {
    validateId(id)
    const name = await this.removedName(id)
    const folders = await this.workspace.dashboardFolders()
    const inFolder = folders.some((folder) => folder.dashboards.includes(id))
    const paths = inFolder
      ? [this.workspace.projectFile('dashboards', id), PROJECT_FILE]
      : [this.workspace.projectFile('dashboards', id)]
    const removed = await changes.make({
      paths,
      scopes: inFolder ? ['dashboards', 'folders'] : ['dashboards'],
      message: `Removed dashboard ${name}`,
      by,
      run: async () => {
        if (inFolder) {
          const latest = await this.workspace.dashboardFolders()
          await this.workspace.saveDashboardFolders(removeDashboardFromFolders(latest, id))
        }
        await this.workspace.deleteDashboard(id)
      },
    })
    await this.forgetWidgets({ kind: 'dashboard', dashboardId: id })
    return removed
  }

  async duplicate(id: string, { by, changes, ifMatch }: DashboardEdit) {
    for (let attempt = 0; attempt < MAX_DUPLICATE_ATTEMPTS; attempt += 1) {
      const source = await this.requireDashboard(id)
      const existingIds = await this.knownDashboardIds()
      const copyId = deriveDashboardCopyId(source.id, existingIds)
      const copyTitle = `${source.title} (copy)`
      const folders = await this.workspace.dashboardFolders()
      const inFolder = folders.some((folder) => folder.dashboards.includes(source.id))
      const paths = inFolder
        ? [this.workspace.projectFile('dashboards', copyId), PROJECT_FILE]
        : [this.workspace.projectFile('dashboards', copyId)]
      try {
        return await changes.make({
          paths,
          scopes: inFolder ? ['dashboards', 'folders'] : ['dashboards'],
          message: `Duplicated dashboard ${source.title} → ${copyTitle}`,
          by,
          expectHead: ifMatch,
          check: async () => {
            if ((await this.knownDashboardIds()).has(copyId)) throw new CopyIdTaken()
          },
          run: async () => {
            const current = await this.requireDashboard(id)
            const saved = await this.workspace.saveDashboard({ ...current, id: copyId, title: copyTitle })
            if (inFolder) {
              const latest = await this.workspace.dashboardFolders()
              const next = insertDashboardAfterInFolder(latest, source.id, copyId)
              if (next) await this.workspace.saveDashboardFolders(next)
            }
            return saved
          },
        })
      } catch (error) {
        if (error instanceof CopyIdTaken) continue
        throw error
      }
    }
    throw new Error(`Could not duplicate "${id}" because another copy landed at the same time; try again`)
  }

  private async knownDashboardIds(): Promise<Set<string>> {
    const files = await this.workspace.dashboardFiles()
    return new Set([
      ...files.dashboards.map((dashboard) => dashboard.id),
      ...files.unreadable.map((dashboard) => dashboard.id),
    ])
  }

  private async removedName(id: string) {
    const { unreadable } = await this.workspace.dashboardFiles()
    if (unreadable.some((file) => file.id === id)) return id
    const dashboard = await this.requireDashboard(id)
    return dashboard.title
  }

  async rename(id: string, title: string, edit: DashboardEdit) {
    const previous = await this.requireDashboard(id)
    const trimmed = checkTitle(title, previous)
    return this.editInPlace(id, edit, {
      message: `Renamed dashboard: ${previous.title} → ${trimmed}`,
      transform: (current) => ({ ...current, title: trimmed }),
    })
  }

  async editText(id: string, blockId: string, markdown: string, edit: DashboardEdit) {
    const previous = await this.requireDashboard(id)
    const edited = await this.editInPlace(id, edit, {
      message: `Edited text: ${previous.title}`,
      transform: (current) => ({ ...current, blocks: replaceTextBlock(blockId, markdown, current.blocks) }),
    })
    return { ...edited, unresolved: await this.unresolved(edited.result) }
  }

  private async unresolved(dashboard: DashboardDef) {
    const options = { mask: this.mask, written: [], unresolvedWritten: 'report' as const }
    const checked = await checkLiveValues(dashboard, await this.widgets(dashboard), options)
    return checked.unresolved
  }

  private async requireDashboard(id: string) {
    const dashboard = await this.workspace.dashboard(id)
    if (dashboard) return dashboard
    const dashboards = await this.workspace.dashboards()
    const known = dashboards.map((candidate) => candidate.id)
    throw unknownIdError('dashboard', id, known)
  }

  private editInPlace(id: string, { by, changes, ifMatch }: DashboardEdit, edit: InPlaceEdit) {
    return changes.make({
      paths: [this.workspace.projectFile('dashboards', id)],
      message: edit.message,
      by,
      expectHead: ifMatch,
      run: async () => {
        const current = await this.requireDashboard(id)
        return this.workspace.saveDashboard(edit.transform(current))
      },
    })
  }
}
