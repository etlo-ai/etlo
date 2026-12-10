import type { Day } from '@etlo/calendar'
import type { MaskSecrets } from '../shared/masking.ts'
import type { ModelChecksSnapshot } from '../shared/model-checks.ts'
import type { Named, Timings } from '../shared/timings.ts'
import type { QueryResult } from '../shared/types.ts'
import {
  causeKey,
  ownershipOf,
  type ModelDefinition,
  type OtherCause,
  type ProjectInputs,
  type SavedByTurn,
} from './change-causes.ts'
import { maskedErrors } from './masked-errors.ts'
import { compareResults, type ResultChange } from './result-comparison.ts'
import { pairKey } from './widget-pair.ts'
import type { WidgetKey } from './widgets.ts'

export type WidgetOutcome = { kind: 'result'; result: QueryResult } | { kind: 'error'; error: string }

export interface WidgetSnapshot {
  dashboard: Named
  widget: Named
  outcome: WidgetOutcome
  key: WidgetKey
}

interface ModelSnapshot {
  name: string
  error: string | null
}

export interface TableSnapshot {
  table: string
  revision: number
  fingerprint: string
  rows: number
}

export interface ProjectSnapshot {
  widgets: WidgetSnapshot[]
  models: ModelSnapshot[]
  tables: TableSnapshot[]
  modelDefinitions: ModelDefinition[]
  modelChecks: ModelChecksSnapshot[]
  timings: Timings
  takenDay?: Day
  dashboardHashes?: ReadonlyMap<string, string>
}

export function projectInputs(snapshot: Pick<ProjectSnapshot, 'tables' | 'modelDefinitions'>): ProjectInputs {
  return {
    revisions: new Map(snapshot.tables.map((table) => [table.table, table.revision])),
    modelDefinitions: snapshot.modelDefinitions,
  }
}

export interface ProjectSnapshots {
  refreshed(): Promise<ProjectSnapshot>
  current(before?: ProjectSnapshot, changedPaths?: readonly string[]): Promise<ProjectSnapshot>
  tables(): Promise<TableSnapshot[]>
  modelDefinitions(): Promise<ModelDefinition[]>
}

export type RowCount =
  | { kind: 'new-in-turn'; rowsAfter: number }
  | {
      kind: 'existed'
      rowsBefore: number
      rowsAfter: number
      contentsChanged: boolean
      alsoMovedBy?: OtherCause[]
    }

export function rowCount(before: TableSnapshot[], after: TableSnapshot[], table: string): RowCount {
  const earlier = before.find((snapshot) => snapshot.table === table)
  const later = after.find((snapshot) => snapshot.table === table)
  const rowsAfter = later?.rows ?? 0
  if (!earlier) return { kind: 'new-in-turn', rowsAfter }
  return {
    kind: 'existed',
    rowsBefore: earlier.rows,
    rowsAfter,
    contentsChanged: earlier.fingerprint !== later?.fingerprint,
  }
}

export async function maskedSnapshot(snapshot: ProjectSnapshot, mask: MaskSecrets): Promise<ProjectSnapshot> {
  const [widgets, models] = await Promise.all([
    maskedErrors(
      snapshot.widgets.map((widget) => ({
        widget,
        error: widget.outcome.kind === 'error' ? widget.outcome.error : null,
      })),
      mask,
    ),
    maskedErrors(snapshot.models, mask),
  ])
  return {
    ...snapshot,
    widgets: widgets.map(({ widget, error }) =>
      error === null ? widget : { ...widget, outcome: { kind: 'error', error } },
    ),
    models,
  }
}

type WidgetChange = ResultChange | { kind: 'fails'; error: string } | { kind: 'works-again' }

interface WidgetValueChange {
  dashboard: Named
  widget: Named
  changes: WidgetChange[]
  alsoMovedBy?: OtherCause[]
}

interface OthersMoved {
  widgets: number
  causes: (OtherCause & { widgets: number })[]
}

interface FailingModel {
  name: string
  error: string
}

function failingModels(before: ModelSnapshot[], after: ModelSnapshot[]): FailingModel[] {
  const builtBefore = new Set(before.filter((model) => model.error === null).map((model) => model.name))
  return after.flatMap((model) =>
    model.error !== null && builtBefore.has(model.name) ? [{ name: model.name, error: model.error }] : [],
  )
}

export interface ValueChanges {
  changed: WidgetValueChange[]
  failingModels: FailingModel[]
  notListed: number
  unchanged: number
  stillFailing: number
  added: number
  removed: number
  othersMoved: OthersMoved
}

export const MAX_LISTED_WIDGETS = 20

function outcomeChanges(before: WidgetOutcome, after: WidgetOutcome): WidgetChange[] {
  if (before.kind === 'result' && after.kind === 'result') return compareResults(before.result, after.result)
  if (before.kind === 'result' && after.kind === 'error') return [{ kind: 'fails', error: after.error }]
  if (before.kind === 'error' && after.kind === 'result') return [{ kind: 'works-again' }]
  return []
}

const fails = (widget: WidgetValueChange) => widget.changes.some((change) => change.kind === 'fails')

const keyedSide = (snapshot: WidgetSnapshot) => ({ dashboardId: snapshot.dashboard.id, key: snapshot.key })

class OthersMovedCount {
  private widgets = 0
  private readonly causes = new Map<string, OtherCause & { widgets: number }>()

  add(causes: OtherCause[]) {
    this.widgets++
    for (const cause of causes) {
      const counted = this.causes.get(causeKey(cause)) ?? { ...cause, widgets: 0 }
      counted.widgets++
      this.causes.set(causeKey(cause), counted)
    }
  }

  get total(): OthersMoved {
    return { widgets: this.widgets, causes: [...this.causes.values()] }
  }
}

function unchangedWidgetKind(
  paired: WidgetSnapshot,
  later: WidgetSnapshot,
): 'unchanged' | 'stillFailing' | null {
  if (paired === later || paired.outcome === later.outcome) {
    return paired.outcome.kind === 'error' ? 'stillFailing' : 'unchanged'
  }
  if (paired.outcome.kind === 'error' && later.outcome.kind === 'error') return 'stillFailing'
  return null
}

export function valueChanges(
  before: ProjectSnapshot,
  after: ProjectSnapshot,
  turn: SavedByTurn,
  maxListed: number,
): ValueChanges {
  const earlier = new Map(before.widgets.map((snapshot) => [pairKey(snapshot), snapshot]))
  const inputsBefore = projectInputs(before)
  const inputsAfter = projectInputs(after)
  const changed: WidgetValueChange[] = []
  const othersMoved = new OthersMovedCount()
  let unchanged = 0
  let stillFailing = 0
  let added = 0
  for (const later of after.widgets) {
    const paired = earlier.get(pairKey(later))
    if (!paired) {
      added++
      continue
    }
    earlier.delete(pairKey(later))
    const fast = unchangedWidgetKind(paired, later)
    if (fast !== null) {
      if (fast === 'stillFailing') stillFailing++
      else unchanged++
      continue
    }
    const changes = outcomeChanges(paired.outcome, later.outcome)
    if (changes.length === 0) {
      unchanged++
      continue
    }
    const ownership = ownershipOf(
      { project: inputsBefore, widget: keyedSide(paired) },
      { project: inputsAfter, widget: keyedSide(later) },
      turn,
    )
    if (ownership.kind === 'others') {
      othersMoved.add(ownership.causes)
      continue
    }
    const change: WidgetValueChange = { dashboard: later.dashboard, widget: later.widget, changes }
    if (ownership.alsoMovedBy.length > 0) change.alsoMovedBy = ownership.alsoMovedBy
    changed.push(change)
  }
  const failingFirst = [...changed.filter(fails), ...changed.filter((change) => !fails(change))]
  return {
    changed: failingFirst.slice(0, maxListed),
    failingModels: failingModels(before.models, after.models),
    notListed: Math.max(0, changed.length - maxListed),
    unchanged,
    stillFailing,
    added,
    removed: earlier.size,
    othersMoved: othersMoved.total,
  }
}
