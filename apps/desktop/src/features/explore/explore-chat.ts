import type { Result } from '~/features/dashboard/widgets/chart-series'
import { withValue, type ClickedPoint } from '~/features/explore/ask-why'
import type {
  ExploreCalculation,
  ExploreComparison,
  ExploreComparisonData,
  ExploreCut,
  ExploreNarrowing,
  ExplorePoint,
  FilterValues,
  Grain,
  WidgetDef,
  WidgetType,
} from '~/lib/engine'

export interface SentFromExplore {
  widgetId: string
  filters: FilterValues
  grain?: Grain
  breakdown?: string | null
  narrowings: ExploreNarrowing[]
  chartType: WidgetType
  comparison?: ExploreComparison
  calculation?: ExploreCalculation
  paceTarget?: number
  point?: ClickedPoint
}

interface Answered {
  breakdown: string | null
  comparison: ExploreComparison | null
  calculation: ExploreCalculation | null
  comparisonData: ExploreComparisonData | null
  widget: { grain: Grain | null; result: Result | null }
}

export interface ExploreShown {
  widget: WidgetDef
  cut: ExploreCut
  point: ExplorePoint | undefined
  data: Answered | undefined
  currency: string | undefined
}

function analysisFields(
  comparison: ExploreComparison | null,
  calculation: ExploreCalculation | null,
  paceTarget: number | null,
) {
  return {
    ...(comparison !== null ? { comparison } : {}),
    ...(calculation !== null ? { calculation } : {}),
    ...(paceTarget !== null ? { paceTarget } : {}),
  }
}

function drawnCut(cut: ExploreCut, data: Answered | undefined) {
  const asked = {
    ...(cut.breakdown === undefined ? {} : { breakdown: cut.breakdown }),
    ...analysisFields(cut.comparison ?? null, cut.calculation ?? null, null),
  }
  if (!data) return asked
  const grain = data.widget.grain === null ? {} : { grain: data.widget.grain }
  return {
    ...grain,
    breakdown: data.breakdown,
    ...analysisFields(data.comparison, data.calculation, data.comparisonData?.paceTarget ?? null),
  }
}

function openPoint({ widget, point, data, currency }: ExploreShown): ClickedPoint | undefined {
  if (!point || !data) return point
  const { result, grain } = data.widget
  return withValue(point, {
    widget,
    result,
    breakdown: data.breakdown,
    grain,
    currency,
    comparison: data.comparison,
    calculation: data.calculation,
    comparisonData: data.comparisonData,
  })
}

export function sentFromExplore(shown: ExploreShown): SentFromExplore {
  const { widget, cut, data } = shown
  const point = openPoint(shown)
  return {
    widgetId: widget.id,
    filters: cut.filters ?? {},
    ...drawnCut(cut, data),
    narrowings: cut.narrowings ?? [],
    chartType: widget.type,
    ...(point ? { point } : {}),
  }
}

export function askedFromExplore(
  view: SentFromExplore | null,
  asked: ClickedPoint | undefined,
): SentFromExplore | undefined {
  if (!view) return undefined
  return asked ? { ...view, point: asked } : view
}
