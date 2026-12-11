import { z } from 'zod'
import type { MaskSecrets } from '../shared/masking.ts'
import type { DashboardDef, EngineEvent, FilterCapabilities } from '../shared/types.ts'
import { dashboardShape } from '../workspace/dashboard-shape.ts'
import type { History } from '../workspace/history.ts'
import type { ChangeContext } from '../workspace/project-change.ts'
import { unknownIdError, type Workspace } from '../workspace/workspace.ts'
import type { CheckDashboardOptions, DashboardCheck } from './dashboards.ts'
import { applyDraftEdit, type DraftEdit } from './draft-edits.ts'
import { DashboardDrafts, withProblems } from './drafts.ts'
import { dashboardFilterCapabilities } from './filter-capabilities.ts'
import { readFilterValues, type FilterValues } from './filters.ts'
import { isWidget } from './layout.ts'
import type { DashboardLifecycle } from './lifecycle.ts'
import { checkLiveValues, liveValueWidgetIds, type UnresolvedWritten } from './live-values.ts'
import { maskedErrors, maskedProblems } from './masked-errors.ts'
import { draftScope, type ForgetTarget, type WidgetResult, type WidgetScope } from './widgets.ts'

interface DraftRunner {
  buildModels(): Promise<unknown>
  checkDashboard(dashboard: DashboardDef, options?: CheckDashboardOptions): Promise<DashboardCheck>
  readDashboard(dashboard: DashboardDef, values: FilterValues, scope?: WidgetScope): Promise<WidgetResult[]>
  widgets(dashboard: DashboardDef, values: FilterValues, scope?: WidgetScope): Promise<WidgetResult[]>
  forgetWidgets(target: ForgetTarget): Promise<unknown>
}

export interface DraftLifecycleOptions {
  workspace: Workspace
  history: Pick<History, 'head'>
  runner: DraftRunner
  dashboards: DashboardLifecycle
  mask: MaskSecrets
  emit: (event: EngineEvent) => void
}

export interface DraftEditOptions {
  turnId: string | undefined
  unresolvedWritten: UnresolvedWritten
}

export interface DraftView {
  dashboard: DashboardDef
  widgets: WidgetResult[]
  filterProblems: Record<string, string>
  filterCapabilities: FilterCapabilities
  head: string | null
  draft: boolean
}

export class DraftLifecycle {
  private readonly drafts = new DashboardDrafts()
  private readonly discardEpochs = new Map<string, number>()
  private readonly draftVersions = new Map<string, number>()
  private readonly editQueues = new Map<string, Promise<void>>()
  private readonly options: DraftLifecycleOptions

  constructor(options: DraftLifecycleOptions) {
    this.options = options
  }

  private epochKey(subject: string, id: string) {
    return `${subject}\0${id}`
  }

  private epochOf(subject: string, id: string) {
    return this.discardEpochs.get(this.epochKey(subject, id)) ?? 0
  }

  private versionOf(subject: string, id: string) {
    return this.draftVersions.get(this.epochKey(subject, id)) ?? 0
  }

  private bumpVersion(subject: string, id: string) {
    const key = this.epochKey(subject, id)
    this.draftVersions.set(key, (this.draftVersions.get(key) ?? 0) + 1)
  }

  private async serializeEdit<T>(subject: string, id: string, run: () => Promise<T>): Promise<T> {
    const key = this.epochKey(subject, id)
    const previous = this.editQueues.get(key) ?? Promise.resolve()
    const next = Promise.withResolvers<void>()
    const tail = previous.then(() => next.promise)
    this.editQueues.set(key, tail)
    await previous
    try {
      return await run()
    } finally {
      next.resolve()
      if (this.editQueues.get(key) === tail) this.editQueues.delete(key)
    }
  }

  async read(subject: string, id: string, filterValues?: FilterValues): Promise<DraftView> {
    const held = this.drafts.get(subject, id)
    const head = held ? held.base : await this.options.history.head()
    const saved = await this.requireDashboard(id)
    const dashboard = held ? held.definition : saved
    const { values, problems } = readFilterValues(dashboard.filters ?? [], filterValues)
    const scope = held ? draftScope(subject, id) : undefined
    const results = withProblems(dashboard, await this.options.runner.readDashboard(dashboard, values, scope))
    const widgets = await maskedErrors(results, this.options.mask)
    const filterProblems = await maskedProblems(problems, this.options.mask)
    const filterCapabilities = dashboardFilterCapabilities(dashboard)
    return { dashboard, widgets, filterProblems, filterCapabilities, head, draft: held !== undefined }
  }

  async definition(subject: string, id: string) {
    return this.drafts.get(subject, id)?.definition ?? (await this.requireDashboard(id))
  }

  async replace(subject: string, id: string, definition: unknown, ifMatch?: string) {
    await this.requireDashboard(id)
    const shaped = dashboardShape.safeParse(definition)
    if (!shaped.success) {
      throw new Error(`The draft of "${id}" is not a dashboard: ${z.prettifyError(shaped.error)}`)
    }
    if (shaped.data.id !== id) {
      throw new Error(`The draft of "${id}" must keep its id; send it with id "${id}"`)
    }
    const started = this.drafts.get(subject, id)
    const base = started ? started.base : (ifMatch ?? (await this.options.history.head()))
    // zod: safeParse drops the keys an object doesn't declare.
    this.drafts.replace(subject, id, definition as DashboardDef, base)
    this.bumpVersion(subject, id)
    return { ok: true as const }
  }

  async edit(subject: string, id: string, edit: DraftEdit, options: DraftEditOptions) {
    const queuedDiscardEpoch = this.epochOf(subject, id)
    return this.serializeEdit(subject, id, async () => {
      const scope = draftScope(subject, id)
      if (this.epochOf(subject, id) !== queuedDiscardEpoch) {
        return this.discardedWhileEditing(subject, id, scope)
      }
      return this.runEdit(subject, id, edit, options, queuedDiscardEpoch, scope)
    })
  }

  private async runEdit(
    subject: string,
    id: string,
    edit: DraftEdit,
    { turnId, unresolvedWritten }: DraftEditOptions,
    discardEpoch: number,
    scope: WidgetScope,
  ) {
    const version = this.versionOf(subject, id)
    const { base, current } = await this.editTarget(subject, id)
    const applied = applyDraftEdit(current, edit)
    const shaped = dashboardShape.safeParse(applied.definition)
    if (!shaped.success) {
      throw new Error(`The draft of "${id}" would not be a dashboard: ${z.prettifyError(shaped.error)}`)
    }
    await this.options.runner.buildModels()
    const only = applied.run === 'all' ? undefined : applied.run
    const checkedDashboard = await this.options.runner.checkDashboard(applied.definition, { scope, only })
    const interruptedAfterCheck = await this.editInterrupted(subject, id, discardEpoch, version, scope, false)
    if (interruptedAfterCheck) return interruptedAfterCheck
    if (!checkedDashboard.ok) {
      return {
        applied: false as const,
        errors: await maskedErrors(checkedDashboard.errors, this.options.mask),
      }
    }
    const results = await this.liveValueResults(applied.definition, checkedDashboard.widgets, scope)
    const checked = await checkLiveValues(applied.definition, results, {
      mask: this.options.mask,
      written: applied.written,
      unresolvedWritten,
    })
    const interruptedAfterLive = await this.editInterrupted(subject, id, discardEpoch, version, scope, false)
    if (interruptedAfterLive) return interruptedAfterLive
    if (checked.refusals.length > 0) return { applied: false as const, errors: checked.refusals }
    await checkedDashboard.cacheResults()
    const interruptedAfterCache = await this.editInterrupted(subject, id, discardEpoch, version, scope, true)
    if (interruptedAfterCache) return interruptedAfterCache
    this.drafts.replace(subject, id, applied.definition, base)
    this.bumpVersion(subject, id)
    const { changed, filters, title } = applied
    const { liveValues, unresolved } = checked
    this.options.emit({
      type: 'draft-changed',
      dashboardId: id,
      by: subject,
      blocks: changed,
      filters,
      ...(turnId ? { turnId } : {}),
    })
    return { applied: true as const, changed, filters, title, liveValues, unresolved }
  }

  private async editInterrupted(
    subject: string,
    id: string,
    discardEpoch: number,
    version: number,
    scope: WidgetScope,
    cacheWritten: boolean,
  ) {
    if (this.epochOf(subject, id) !== discardEpoch) return this.discardedWhileEditing(subject, id, scope)
    if (this.versionOf(subject, id) !== version) {
      if (cacheWritten) await this.options.runner.forgetWidgets(scope).catch(() => {})
      return {
        applied: false as const,
        errors: [{ widget: '', error: 'The draft changed while this edit ran; try again.' }],
      }
    }
    return null
  }

  private async editTarget(subject: string, id: string) {
    const held = this.drafts.get(subject, id)
    if (held) return { base: held.base, current: held.definition }
    return { base: await this.options.history.head(), current: await this.requireDashboard(id) }
  }

  private async liveValueResults(
    dashboard: DashboardDef,
    checkedWidgets: readonly WidgetResult[],
    scope: WidgetScope,
  ): Promise<WidgetResult[]> {
    const checkedIds = new Set(checkedWidgets.map((widget) => widget.id))
    const needed = new Set(liveValueWidgetIds(dashboard).filter((widgetId) => !checkedIds.has(widgetId)))
    if (needed.size === 0) return [...checkedWidgets]
    const missingBlocks = dashboard.blocks.filter((block) => isWidget(block) && needed.has(block.id))
    if (missingBlocks.length === 0) return [...checkedWidgets]
    const extra = await this.options.runner.widgets({ ...dashboard, blocks: missingBlocks }, {}, scope)
    return [...checkedWidgets, ...extra]
  }

  private async discardedWhileEditing(subject: string, id: string, scope: WidgetScope) {
    if (!this.drafts.get(subject, id)) {
      await this.options.runner.forgetWidgets(scope).catch(() => {})
    }
    return {
      applied: false as const,
      errors: [{ widget: '', error: 'The draft was discarded while this edit ran; try again.' }],
    }
  }

  async save(id: string, { by, changes }: ChangeContext) {
    const held = this.drafts.get(by.id, id)
    if (!held) {
      await this.requireDashboard(id)
      throw new Error(`There is no draft of "${id}" to save; make a change in the editor first`)
    }
    const versionAtStart = this.versionOf(by.id, id)
    const ifMatch = held.base ?? undefined
    const saved = await this.options.dashboards.save(held.definition, {
      by,
      changes,
      ifMatch,
      unresolvedWritten: 'report',
    })
    if (!saved.result.saved) return { saved: false as const, errors: saved.result.errors }
    if (this.versionOf(by.id, id) === versionAtStart) {
      await this.discard(by.id, id)
    } else {
      this.drafts.rebase(by.id, id, held.base, saved.head)
    }
    const dashboard = await this.requireDashboard(id)
    const { unresolved } = saved.result
    return { saved: true as const, dashboard, commit: saved.commit, head: saved.head, unresolved }
  }

  async discard(subject: string, id: string) {
    const key = this.epochKey(subject, id)
    this.discardEpochs.set(key, (this.discardEpochs.get(key) ?? 0) + 1)
    this.bumpVersion(subject, id)
    if (!this.drafts.get(subject, id)) await this.requireDashboard(id)
    this.drafts.discard(subject, id)
    await this.options.runner.forgetWidgets(draftScope(subject, id))
  }

  private async requireDashboard(id: string) {
    const dashboard = await this.options.workspace.dashboard(id)
    if (dashboard) return dashboard
    const dashboards = await this.options.workspace.dashboards()
    const known = dashboards.map((candidate) => candidate.id)
    throw unknownIdError('dashboard', id, known)
  }
}
