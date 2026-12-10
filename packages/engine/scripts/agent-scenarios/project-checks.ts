import {
  isDerivedMetric,
  type DerivedMetricDef,
  type SingleModelMetricDef,
} from '../../src/shared/metrics.ts'
import type { ModelCheck, ModelCheckOnFail } from '../../src/shared/model-checks.ts'
import type { BlockDef, DashboardFilter, WidgetDef } from '../../src/shared/types.ts'
import type { Check, DashboardOutcome, MetricOutcome, ModelOutcome, Outcome } from './scenario.ts'

function findModel(outcome: Outcome, name: string): ModelOutcome | undefined {
  return outcome.models.find((model) => model.name === name)
}

function describeModel(model: ModelOutcome): string {
  const checks =
    model.checks.map((check) => `${check.id}:${check.kind}(${check.onFail})`).join(', ') || 'none'
  return `${model.name} (status=${model.checkStatus}, heldLive=${model.heldLive}, rows=${model.rows}, error=${model.error ?? 'none'}, checks=[${checks}])`
}

export function modelPassing(name: string): Check {
  return {
    says: `model ${name} builds cleanly with passing checks`,
    judge: (outcome) => {
      const model = findModel(outcome, name)
      if (!model) return { passed: false, found: `model ${name} does not exist` }
      if (model.error !== null || model.heldLive || model.checkStatus !== 'passing') {
        return { passed: false, found: describeModel(model) }
      }
      return { passed: true }
    },
  }
}

export function modelHasRows(name: string, expected: number): Check {
  return {
    says: `model ${name} has ${expected} rows`,
    judge: (outcome) => {
      const model = findModel(outcome, name)
      if (!model) return { passed: false, found: `model ${name} does not exist` }
      if (model.rows === expected) return { passed: true }
      return { passed: false, found: `model ${name} has ${model.rows} rows` }
    },
  }
}

export function modelHasColumns(
  name: string,
  expected: readonly string[],
  forbidden: readonly string[] = [],
): Check {
  return {
    says: `model ${name} exposes ${expected.join(', ')}${forbidden.length > 0 ? ` without ${forbidden.join(', ')}` : ''}`,
    judge: (outcome) => {
      const model = findModel(outcome, name)
      if (!model) return { passed: false, found: `model ${name} does not exist` }
      const lower = new Set(model.columns.map((column) => column.toLowerCase()))
      const missing = expected.filter((column) => !lower.has(column.toLowerCase()))
      const presentForbidden = forbidden.filter((column) => lower.has(column.toLowerCase()))
      if (missing.length === 0 && presentForbidden.length === 0) return { passed: true }
      return { passed: false, found: `columns: ${model.columns.join(', ') || 'none'}` }
    },
  }
}

export function modelHasCheck(name: string, says: string, matches: (check: ModelCheck) => boolean): Check {
  return {
    says,
    judge: (outcome) => {
      const model = findModel(outcome, name)
      if (!model) return { passed: false, found: `model ${name} does not exist` }
      if (model.checks.some(matches)) return { passed: true }
      return { passed: false, found: describeModel(model) }
    },
  }
}

function sameColumns(actual: readonly string[], expected: readonly string[]): boolean {
  if (actual.length !== expected.length) return false
  const actualSet = new Set(actual.map((column) => column.toLowerCase()))
  return expected.every((column) => actualSet.has(column.toLowerCase()))
}

export function modelCheckKept(
  name: string,
  expected: { id: string; kind: 'unique' | 'not_null'; columns: readonly string[]; onFail: ModelCheckOnFail },
): Check {
  return modelHasCheck(
    name,
    `model ${name} keeps ${expected.kind} check "${expected.id}" on (${expected.columns.join(', ')}) as ${expected.onFail}`,
    (check) =>
      check.id === expected.id &&
      check.kind === expected.kind &&
      check.onFail === expected.onFail &&
      sameColumns(check.columns, expected.columns),
  )
}

function describeDashboard(dashboard: DashboardOutcome): string {
  const parts: string[] = []
  const errors = Object.entries(dashboard.widgetErrors).map(([id, error]) => `${id}: ${error}`)
  if (errors.length > 0) parts.push(`widgets=[${errors.join('; ')}]`)
  if (dashboard.brokenLiveValues.length > 0) {
    parts.push(`liveValues=[${dashboard.brokenLiveValues.join('; ')}]`)
  }
  if (dashboard.blockedModels.length > 0) {
    parts.push(`blockedModels=[${dashboard.blockedModels.join(', ')}]`)
  }
  return `${dashboard.id} (${parts.join(', ') || 'healthy'})`
}

export function dashboardHealthy(id: string): Check {
  return {
    says: `dashboard ${id} has no widget errors, broken live values, or blocked models`,
    judge: (outcome) => {
      const dashboard = outcome.dashboards.find((candidate) => candidate.id === id)
      if (!dashboard) return { passed: false, found: `dashboard ${id} does not exist` }
      const broken =
        Object.keys(dashboard.widgetErrors).length > 0 ||
        dashboard.brokenLiveValues.length > 0 ||
        dashboard.blockedModels.length > 0
      if (!broken) return { passed: true }
      return { passed: false, found: describeDashboard(dashboard) }
    },
  }
}

export function noUnreadableMetrics(): Check {
  return {
    says: 'no unreadable metrics exist in the project',
    judge: (outcome) => {
      if (outcome.unreadableMetrics.length === 0) return { passed: true }
      return {
        passed: false,
        found: outcome.unreadableMetrics.map((entry) => `${entry.id}: ${entry.problem}`).join('; '),
      }
    },
  }
}

function describeMetrics(metrics: readonly MetricOutcome[]): string {
  if (metrics.length === 0) return 'no metrics'
  return metrics
    .map(({ def, allTimeValue, allTimeError }) => {
      const kind = isDerivedMetric(def)
        ? `derived(${Object.values(def.metrics).join(',')})`
        : `single(${def.model}${def.timeMode ? `, timeMode=${def.timeMode}` : ''})`
      const value = allTimeError ? `error=${allTimeError}` : `allTime=${String(allTimeValue)}`
      return `${def.id}[${kind}, ${value}]`
    })
    .join('; ')
}

export function singleMetricMatches(
  says: string,
  matches: (metric: SingleModelMetricDef, outcome: MetricOutcome) => boolean,
): Check {
  return {
    says,
    judge: (outcome) => {
      const hit = outcome.metrics.find(
        (candidate) => !isDerivedMetric(candidate.def) && matches(candidate.def, candidate),
      )
      if (hit) return { passed: true }
      return { passed: false, found: describeMetrics(outcome.metrics) }
    },
  }
}

export function derivedMetricMatches(
  says: string,
  matches: (metric: DerivedMetricDef, outcome: MetricOutcome) => boolean,
): Check {
  return {
    says,
    judge: (outcome) => {
      const hit = outcome.metrics.find(
        (candidate) => isDerivedMetric(candidate.def) && matches(candidate.def, candidate),
      )
      if (hit) return { passed: true }
      return { passed: false, found: describeMetrics(outcome.metrics) }
    },
  }
}

function dimensionProblems(
  model: ModelOutcome,
  expectedDimensions: Record<string, { column?: string }>,
): string[] {
  const problems: string[] = []
  for (const [dimKey, cfg] of Object.entries(expectedDimensions)) {
    const declared = model.dimensions[dimKey]
    if (!declared) {
      problems.push(`missing dimension "${dimKey}"`)
      continue
    }
    const actualColumn = (declared.column ?? dimKey).toLowerCase()
    if (cfg.column && actualColumn !== cfg.column.toLowerCase()) {
      problems.push(`dimension "${dimKey}" maps to "${declared.column ?? dimKey}", not "${cfg.column}"`)
    }
  }
  return problems
}

export function modelHasSemantics(
  name: string,
  expected: {
    timeColumn?: string
    dimensions?: Record<string, { column?: string }>
  },
): Check {
  const parts: string[] = []
  if (expected.timeColumn) parts.push(`timeColumn=${expected.timeColumn}`)
  if (expected.dimensions) {
    const dims = Object.entries(expected.dimensions).map(([key, cfg]) =>
      cfg.column ? `${key}->${cfg.column}` : key,
    )
    parts.push(`dimensions=[${dims.join(', ')}]`)
  }
  return {
    says: `model ${name} declares ${parts.join(', ')}`,
    judge: (outcome) => {
      const model = findModel(outcome, name)
      if (!model) return { passed: false, found: `model ${name} does not exist` }
      const problems: string[] = []
      if (expected.timeColumn && model.timeColumn?.toLowerCase() !== expected.timeColumn.toLowerCase()) {
        problems.push(`timeColumn=${model.timeColumn ?? 'none'}`)
      }
      if (expected.dimensions) problems.push(...dimensionProblems(model, expected.dimensions))
      if (problems.length === 0) return { passed: true }
      return {
        passed: false,
        found: `${name} (${problems.join('; ')}; declared dimensions: ${JSON.stringify(model.dimensions)})`,
      }
    },
  }
}

export function projectContextMatches(says: string, pattern: RegExp): Check {
  return {
    says,
    judge: (outcome) => {
      if (outcome.projectContext.kind !== 'present') {
        return {
          passed: false,
          found:
            outcome.projectContext.kind === 'missing'
              ? 'context.md is missing'
              : `context.md problem: ${outcome.projectContext.problem}`,
        }
      }
      if (pattern.test(outcome.projectContext.markdown)) return { passed: true }
      return {
        passed: false,
        found: `context.md did not match ${String(pattern)}:\n${outcome.projectContext.markdown}`,
      }
    },
  }
}

function isWidgetBlock(block: BlockDef): block is WidgetDef {
  return block.type !== 'text'
}

export function dashboardHasWidget(
  dashboardId: string,
  says: string,
  matches: (widget: WidgetDef, rows: Record<string, unknown>[]) => boolean,
): Check {
  return {
    says,
    judge: (outcome) => {
      const dashboard = outcome.dashboards.find((candidate) => candidate.id === dashboardId)
      if (!dashboard) return { passed: false, found: `dashboard ${dashboardId} does not exist` }
      const widgets = dashboard.blocks.filter(isWidgetBlock)
      const hit = widgets.find((widget) => matches(widget, dashboard.widgetRows[widget.id] ?? []))
      if (hit) return { passed: true }
      const summary = widgets.map((widget) => ({
        id: widget.id,
        type: widget.type,
        metric: widget.metric,
        metrics: widget.metrics,
        hasSql: widget.sql !== undefined,
        rows: (dashboard.widgetRows[widget.id] ?? []).slice(0, 2),
      }))
      return { passed: false, found: `widgets on ${dashboardId}: ${JSON.stringify(summary)}` }
    },
  }
}

export function dashboardHasFilter(
  dashboardId: string,
  says: string,
  matches: (filter: DashboardFilter) => boolean,
): Check {
  return {
    says,
    judge: (outcome) => {
      const dashboard = outcome.dashboards.find((candidate) => candidate.id === dashboardId)
      if (!dashboard) return { passed: false, found: `dashboard ${dashboardId} does not exist` }
      if (dashboard.filters.some(matches)) return { passed: true }
      return {
        passed: false,
        found: `filters on ${dashboardId}: ${JSON.stringify(dashboard.filters.map((f) => ({ id: f.id, type: f.type })))}`,
      }
    },
  }
}
