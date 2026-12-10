import { diffModelChecks } from '../shared/check-diff.ts'
import type { Timings } from '../shared/timings.ts'
import type { DashboardDef } from '../shared/types.ts'
import { tableCauses, type SavedByTurn } from './change-causes.ts'
import { keptValueChanges, MAX_KEPT_WIDGETS, type TurnValueChanges } from './kept-value-changes.ts'
import {
  MAX_LISTED_WIDGETS,
  projectInputs,
  rowCount,
  valueChanges,
  type ProjectSnapshot,
  type ProjectSnapshots,
  type RowCount,
  type ValueChanges,
} from './value-changes.ts'
import { saveCost, type SaveCost } from './save-cost.ts'

type Before = { kind: 'not-taken' } | { kind: 'taken'; snapshot: ProjectSnapshot }

export interface TurnProject {
  dashboards(): Promise<DashboardDef[]>
  differsFromHead(paths: string[]): Promise<boolean>
}

const COMPARED_PATHS = ['models/', 'metrics/', 'dashboards/']

const isCompared = (path: string) => COMPARED_PATHS.some((prefix) => path.startsWith(prefix))

const namesIn = (paths: string[], folder: string, extension: string) =>
  new Set(
    paths
      .filter((path) => path.startsWith(`${folder}/`) && path.endsWith(extension))
      .map((path) => path.slice(folder.length + 1, -extension.length)),
  )

function savedByTurn(paths: string[]): SavedByTurn {
  return {
    models: new Set([...namesIn(paths, 'models', '.sql'), ...namesIn(paths, 'models', '.json')]),
    dashboards: namesIn(paths, 'dashboards', '.json'),
    metrics: namesIn(paths, 'metrics', '.json'),
  }
}

export class TurnValues {
  private before: Before = { kind: 'not-taken' }
  private readonly comparedPaths = new Set<string>()

  constructor(
    private readonly snapshots: ProjectSnapshots,
    private readonly project: TurnProject,
  ) {}

  async beforeChange(paths: string[]) {
    const compared = paths.filter(isCompared)
    for (const path of compared) this.comparedPaths.add(path)
    if (this.before.kind === 'taken' || compared.length === 0) return
    this.before = { kind: 'taken', snapshot: await this.snapshots.refreshed() }
  }

  drop() {
    this.before = { kind: 'not-taken' }
    this.comparedPaths.clear()
  }

  async soFar(): Promise<ValueChanges> {
    const snapshot = this.taken()
    const after = await this.snapshots.current(snapshot, [...this.comparedPaths])
    return valueChanges(snapshot, after, this.saved(), MAX_LISTED_WIDGETS)
  }

  async rowCountSoFar(table: string): Promise<RowCount> {
    const snapshot = this.taken()
    const after = await this.snapshots.tables()
    const counted = rowCount(snapshot.tables, after, table)
    if (counted.kind !== 'existed' || !counted.contentsChanged) return counted
    const alsoMovedBy = tableCauses(
      projectInputs(snapshot),
      projectInputs({ tables: after, modelDefinitions: await this.snapshots.modelDefinitions() }),
      this.saved(),
      table,
    )
    return alsoMovedBy.length > 0 ? { ...counted, alsoMovedBy } : counted
  }

  costOf(save: Timings): SaveCost {
    return saveCost(this.taken().timings, save)
  }

  async kept(): Promise<TurnValueChanges> {
    if (this.before.kind === 'not-taken') return { kind: 'nothing-to-show' }
    if (!(await this.project.differsFromHead([...this.comparedPaths]))) return { kind: 'nothing-to-show' }
    const after = await this.snapshots.current(this.before.snapshot, [...this.comparedPaths])
    const changes = valueChanges(this.before.snapshot, after, this.saved(), MAX_KEPT_WIDGETS)
    const checkChanges = diffModelChecks(this.before.snapshot.modelChecks, after.modelChecks)
    return {
      kind: 'kept',
      changes: keptValueChanges(changes, await this.project.dashboards(), checkChanges),
    }
  }

  private saved() {
    return savedByTurn([...this.comparedPaths])
  }

  private taken() {
    if (this.before.kind === 'not-taken') {
      throw new Error(
        'This turn has changed no model or dashboard yet, so there is nothing to compare its widgets with',
      )
    }
    return this.before.snapshot
  }
}
