import type { WidgetKey } from './widgets.ts'

export type OtherCause =
  | { kind: 'sync'; source: string }
  | { kind: 'clock' }
  | { kind: 'project-timezone' }
  | { kind: 'dashboard-saved-elsewhere'; dashboard: string }
  | { kind: 'model-saved-elsewhere'; model: string }
  | { kind: 'metric-saved-elsewhere'; metric: string }

type Cause = { kind: 'turn' } | OtherCause

export interface SavedByTurn {
  models: ReadonlySet<string>
  dashboards: ReadonlySet<string>
  metrics?: ReadonlySet<string>
}

export interface ModelDefinition {
  name: string
  sql: string
  dependencies: string[]
}

export interface ProjectInputs {
  revisions: ReadonlyMap<string, number>
  modelDefinitions: ModelDefinition[]
}

export interface KeyedSide {
  dashboardId: string
  key: WidgetKey
}

export type Ownership = { kind: 'turn'; alsoMovedBy: OtherCause[] } | { kind: 'others'; causes: OtherCause[] }

const MODEL_SCHEMA = 'models.'

export const causeKey = (cause: OtherCause) => JSON.stringify(cause)

class CauseTrace {
  private readonly found = new Map<string, Cause>()
  private readonly visited = new Set<string>()
  private readonly modelsBefore: Map<string, ModelDefinition>
  private readonly modelsAfter: Map<string, ModelDefinition>

  constructor(
    private readonly before: ProjectInputs,
    private readonly after: ProjectInputs,
    private readonly turn: SavedByTurn,
    private readonly openedWith: ReadonlyMap<string, number>,
  ) {
    this.modelsBefore = new Map(before.modelDefinitions.map((model) => [model.name, model]))
    this.modelsAfter = new Map(after.modelDefinitions.map((model) => [model.name, model]))
  }

  causes() {
    return [...this.found.values()]
  }

  add(cause: Cause) {
    this.found.set(cause.kind === 'turn' ? 'turn' : causeKey(cause), cause)
  }

  definition(dashboardId: string) {
    if (this.turn.dashboards.has(dashboardId)) this.add({ kind: 'turn' })
    else this.add({ kind: 'dashboard-saved-elsewhere', dashboard: dashboardId })
  }

  metric(metricId: string) {
    if (this.turn.metrics?.has(metricId)) this.add({ kind: 'turn' })
    else this.add({ kind: 'metric-saved-elsewhere', metric: metricId })
  }

  modelMetadata(modelName: string) {
    if (this.turn.models.has(modelName)) this.add({ kind: 'turn' })
    else this.add({ kind: 'model-saved-elsewhere', model: modelName })
  }

  private traceModelDependencies(earlier: ModelDefinition | undefined, later: ModelDefinition | undefined) {
    const dependencies = new Set([...(earlier?.dependencies ?? []), ...(later?.dependencies ?? [])])
    for (const dependency of dependencies) {
      const now = this.after.revisions.get(dependency)
      if (this.before.revisions.get(dependency) !== now || this.openedWith.get(dependency) !== now) {
        this.table(dependency)
      }
    }
  }

  table(table: string) {
    if (this.visited.has(table)) return
    this.visited.add(table)
    if (!table.startsWith(MODEL_SCHEMA)) {
      this.add({ kind: 'sync', source: table.slice(0, table.indexOf('.')) })
      return
    }
    const name = table.slice(MODEL_SCHEMA.length)
    const earlier = this.modelsBefore.get(name)
    const later = this.modelsAfter.get(name)
    if (this.turn.models.has(name)) this.add({ kind: 'turn' })
    else if (earlier?.sql !== later?.sql) this.add({ kind: 'model-saved-elsewhere', model: name })
    this.traceModelDependencies(earlier, later)
  }
}

const boundsMoved = (earlier: ReadonlyMap<string, string>, later: ReadonlyMap<string, string>) =>
  [...earlier].some(([placeholder, bound]) => later.has(placeholder) && later.get(placeholder) !== bound)

const keyedInputs = (project: ProjectInputs, key: WidgetKey): ProjectInputs =>
  key.kind === 'compiled' ? { ...project, revisions: key.keyedWith } : project

const othersIn = (causes: Cause[]) => causes.filter((cause): cause is OtherCause => cause.kind !== 'turn')

export function tableCauses(
  before: ProjectInputs,
  after: ProjectInputs,
  turn: SavedByTurn,
  table: string,
): OtherCause[] {
  const trace = new CauseTrace(before, after, turn, before.revisions)
  trace.table(table)
  return othersIn(trace.causes())
}

function traceMetricSnapshots(
  trace: CauseTrace,
  earlier: ReadonlyMap<string, string> | undefined,
  later: ReadonlyMap<string, string> | undefined,
) {
  const keys = new Set([...(earlier?.keys() ?? []), ...(later?.keys() ?? [])])
  for (const id of keys) {
    if (earlier?.get(id) !== later?.get(id)) trace.metric(id)
  }
}

function traceModelMetadataSnapshots(
  trace: CauseTrace,
  earlier: ReadonlyMap<string, string> | undefined,
  later: ReadonlyMap<string, string> | undefined,
) {
  const keys = new Set([...(earlier?.keys() ?? []), ...(later?.keys() ?? [])])
  for (const name of keys) {
    if (earlier?.get(name) !== later?.get(name)) trace.modelMetadata(name)
  }
}

type CompiledWidgetKey = Extract<WidgetKey, { kind: 'compiled' }>

function traceUncompiledChange(trace: CauseTrace, dashboardId: string, turn: SavedByTurn) {
  if (turn.dashboards.has(dashboardId) || (turn.metrics?.size ?? 0) > 0 || turn.models.size > 0) {
    trace.add({ kind: 'turn' })
  } else {
    trace.definition(dashboardId)
  }
}

function traceCompiledChange(
  trace: CauseTrace,
  dashboardId: string,
  earlier: CompiledWidgetKey,
  later: CompiledWidgetKey,
) {
  const sameFilters = earlier.filterDefinitions === later.filterDefinitions
  const sameTimezone = earlier.timezone === later.timezone
  if (earlier.definition !== later.definition || !sameFilters) trace.definition(dashboardId)
  traceMetricSnapshots(trace, earlier.metricSnapshots, later.metricSnapshots)
  traceModelMetadataSnapshots(trace, earlier.modelMetadataSnapshots, later.modelMetadataSnapshots)
  if (sameFilters && sameTimezone && boundsMoved(earlier.filterBounds, later.filterBounds)) {
    trace.add({ kind: 'clock' })
  }
  for (const table of new Set([...earlier.tables.keys(), ...later.tables.keys()])) {
    if (earlier.keyedWith.get(table) !== later.keyedWith.get(table)) trace.table(table)
  }
  if (earlier.clockBucket !== later.clockBucket) trace.add({ kind: 'clock' })
  if (!sameTimezone) trace.add({ kind: 'project-timezone' })
}

export function ownershipOf(
  before: { project: ProjectInputs; widget: KeyedSide },
  after: { project: ProjectInputs; widget: KeyedSide },
  turn: SavedByTurn,
): Ownership {
  const earlier = before.widget.key
  const later = after.widget.key
  const trace = new CauseTrace(
    keyedInputs(before.project, earlier),
    keyedInputs(after.project, later),
    turn,
    before.project.revisions,
  )
  if (earlier.kind === 'not-compiled' || later.kind === 'not-compiled') {
    traceUncompiledChange(trace, after.widget.dashboardId, turn)
  } else {
    traceCompiledChange(trace, after.widget.dashboardId, earlier, later)
  }
  const causes = trace.causes()
  const others = othersIn(causes)
  const turnsOwn = causes.length === 0 || causes.some((cause) => cause.kind === 'turn')
  return turnsOwn ? { kind: 'turn', alsoMovedBy: others } : { kind: 'others', causes: others }
}
