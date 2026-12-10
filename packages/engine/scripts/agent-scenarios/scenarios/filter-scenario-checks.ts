import { computeFilterCapabilities } from '../../../src/dashboards/filter-capabilities.ts'
import { scanFilterPlaceholders } from '../../../src/dashboards/filters.ts'
import type { BlockDef, DashboardFilter, WidgetDef } from '../../../src/shared/types.ts'
import type { Check, DashboardOutcome, Outcome } from '../scenario.ts'

export function approxEqual(actual: number | null | undefined, expected: number, tolerance = 0.01): boolean {
  return typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance
}

function isWidgetBlock(block: BlockDef): block is WidgetDef {
  return block.type !== 'text'
}

export function sameStringSet(actual: unknown, expected: readonly string[]): boolean {
  if (!Array.isArray(actual)) return false
  const got = actual.filter((item): item is string => typeof item === 'string').sort()
  const want = [...expected].sort()
  return got.length === want.length && got.every((item, index) => item === want[index])
}

function resolveTarget(
  outcome: Outcome,
  source: { kind: 'dashboard'; id: string } | { kind: 'draft' },
): DashboardOutcome | undefined {
  return source.kind === 'draft'
    ? outcome.draft
    : outcome.dashboards.find((candidate) => candidate.id === source.id)
}

export function filterSupportsConditionsCheck(
  source: { kind: 'dashboard'; id: string } | { kind: 'draft' },
  filterIds: readonly string[],
): Check {
  const target = source.kind === 'draft' ? 'draft' : `dashboard ${source.id}`
  return {
    says: `${target} unlocks supportsConditions on ${filterIds.join(', ')}`,
    judge: (outcome) => {
      const dash = resolveTarget(outcome, source)
      if (!dash) return { passed: false, found: `${target} does not exist` }
      const caps = computeFilterCapabilities(dash.filters, dash.blocks.filter(isWidgetBlock))
      const failing = filterIds.filter((id) => caps[id]?.supportsConditions !== true)
      if (failing.length === 0) return { passed: true }
      return { passed: false, found: `capabilities: ${JSON.stringify(caps)}` }
    },
  }
}

export function linkedSelectReferencesParents(
  source: { kind: 'dashboard'; id: string } | { kind: 'draft' },
  childId: string,
  parentIds: readonly string[],
): Check {
  const target = source.kind === 'draft' ? 'draft' : `dashboard ${source.id}`
  return {
    says: `${target} filter "${childId}" links to ${parentIds.join(', ')} via column-bound placeholders`,
    judge: (outcome) => {
      const dash = resolveTarget(outcome, source)
      if (!dash) return { passed: false, found: `${target} does not exist` }
      const child = dash.filters.find((f) => f.id === childId)
      if (!child || child.type !== 'select' || typeof child.options !== 'string') {
        return { passed: false, found: `filter ${childId}: ${JSON.stringify(child ?? null)}` }
      }
      const refs = scanFilterPlaceholders(child.options)
      const missing = parentIds.filter(
        (parent) => !refs.some((ref) => ref.id === parent && ref.column !== null),
      )
      if (missing.length === 0) return { passed: true }
      return { passed: false, found: `options SQL: ${child.options} (missing: ${missing.join(', ')})` }
    },
  }
}

export function draftHealthy(): Check {
  return {
    says: 'dashboard draft exists with no widget errors, broken live values, or blocked models',
    judge: (outcome) => {
      const draft = outcome.draft
      if (!draft) return { passed: false, found: 'no draft was captured' }
      const broken =
        Object.keys(draft.widgetErrors).length > 0 ||
        draft.brokenLiveValues.length > 0 ||
        draft.blockedModels.length > 0
      if (!broken) return { passed: true }
      return {
        passed: false,
        found: JSON.stringify({
          widgetErrors: draft.widgetErrors,
          brokenLiveValues: draft.brokenLiveValues,
          blockedModels: draft.blockedModels,
        }),
      }
    },
  }
}

export function draftHasFilter(says: string, matches: (filter: DashboardFilter) => boolean): Check {
  return {
    says,
    judge: (outcome) => {
      const draft = outcome.draft
      if (!draft) return { passed: false, found: 'no draft was captured' }
      if (draft.filters.some(matches)) return { passed: true }
      return { passed: false, found: `draft filters: ${JSON.stringify(draft.filters)}` }
    },
  }
}

export function draftHasWidget(
  says: string,
  matches: (widget: WidgetDef, rows: Record<string, unknown>[]) => boolean,
): Check {
  return {
    says,
    judge: (outcome) => {
      const draft = outcome.draft
      if (!draft) return { passed: false, found: 'no draft was captured' }
      const widgets = draft.blocks.filter(isWidgetBlock)
      if (widgets.some((w) => matches(w, draft.widgetRows[w.id] ?? []))) return { passed: true }
      return { passed: false, found: `draft widgets: ${JSON.stringify(widgets)}` }
    },
  }
}
