import {
  isDerivedMetric,
  MAX_DERIVED_METRIC_DEPTH,
  type MetricDef,
  type SingleModelMetricDef,
} from '../shared/metrics.ts'

export type MetricDagResolution =
  | {
      ok: true
      depth: number
      ordered: MetricDef[]
      leaves: SingleModelMetricDef[]
      leafModels: string[]
    }
  | { ok: false; problem: string }

interface DagWalkState {
  metricsById: ReadonlyMap<string, MetricDef>
  unreadableById: ReadonlyMap<string, string>
  stack: string[]
  depths: Map<string, number>
  ordered: MetricDef[]
  leaves: Map<string, SingleModelMetricDef>
  leafModels: Set<string>
}

function knownValidIds(
  metricsById: ReadonlyMap<string, MetricDef>,
  unreadableById: ReadonlyMap<string, string>,
  excludeId: string,
): string {
  const valid = [...metricsById.keys()].filter((id) => id !== excludeId && !unreadableById.has(id)).sort()
  return valid.length > 0 ? valid.join(', ') : 'none yet'
}

function checkLegPresence(
  rootId: string,
  ownerId: string,
  legId: string,
  state: DagWalkState,
): string | null {
  const cycleStart = state.stack.indexOf(legId)
  if (cycleStart !== -1) {
    const path = [...state.stack.slice(cycleStart), legId].join(' -> ')
    return `Derived metric "${rootId}" has a circular reference: ${path}. Remove the cycle between metrics.`
  }
  const broken = state.unreadableById.get(legId)
  if (broken !== undefined) {
    return `Derived metric "${ownerId}" depends on unreadable metric "${legId}": ${broken}`
  }
  if (!state.metricsById.has(legId)) {
    const valid = knownValidIds(state.metricsById, state.unreadableById, rootId)
    return `Derived metric "${ownerId}" references unknown metric "${legId}". Valid metrics: ${valid}.`
  }
  return null
}

function visitMetricNode(rootId: string, id: string, state: DagWalkState): number | string {
  const cachedDepth = state.depths.get(id)
  if (cachedDepth !== undefined) return cachedDepth
  const metric = state.metricsById.get(id)
  if (!metric) return `Unknown metric "${id}".`
  if (!isDerivedMetric(metric)) {
    state.depths.set(id, 0)
    state.ordered.push(metric)
    state.leaves.set(metric.id, metric)
    state.leafModels.add(metric.model)
    return 0
  }
  state.stack.push(id)
  let maxChildDepth = 0
  for (const legId of Object.values(metric.metrics)) {
    const legProblem = checkLegPresence(rootId, id, legId, state)
    if (legProblem !== null) return legProblem
    const childDepth = visitMetricNode(rootId, legId, state)
    if (typeof childDepth === 'string') return childDepth
    if (childDepth > maxChildDepth) maxChildDepth = childDepth
  }
  state.stack.pop()
  const depth = maxChildDepth + 1
  if (depth > MAX_DERIVED_METRIC_DEPTH) {
    return `Derived metric "${id}" exceeds maximum nesting depth of ${MAX_DERIVED_METRIC_DEPTH} (depth ${depth}). Flatten intermediate derived metrics or move shared logic into a model.`
  }
  state.depths.set(id, depth)
  state.ordered.push(metric)
  return depth
}

export function resolveMetricDag(
  rootId: string,
  metricsById: ReadonlyMap<string, MetricDef>,
  unreadableById: ReadonlyMap<string, string> = new Map(),
): MetricDagResolution {
  const state: DagWalkState = {
    metricsById,
    unreadableById,
    stack: [],
    depths: new Map(),
    ordered: [],
    leaves: new Map(),
    leafModels: new Set(),
  }
  const depth = visitMetricNode(rootId, rootId, state)
  if (typeof depth === 'string') return { ok: false, problem: depth }
  return {
    ok: true,
    depth,
    ordered: state.ordered,
    leaves: [...state.leaves.values()],
    leafModels: [...state.leafModels].sort(),
  }
}

export function collectMetricSubgraph(
  rootIds: readonly string[],
  metricsById: ReadonlyMap<string, MetricDef>,
): MetricDagResolution {
  const state: DagWalkState = {
    metricsById,
    unreadableById: new Map(),
    stack: [],
    depths: new Map(),
    ordered: [],
    leaves: new Map(),
    leafModels: new Set(),
  }
  let maxDepth = 0
  for (const rootId of rootIds) {
    const depth = visitMetricNode(rootId, rootId, state)
    if (typeof depth === 'string') return { ok: false, problem: depth }
    if (depth > maxDepth) maxDepth = depth
  }
  return {
    ok: true,
    depth: maxDepth,
    ordered: state.ordered,
    leaves: [...state.leaves.values()],
    leafModels: [...state.leafModels].sort(),
  }
}
