import { isMetricWidget, type DashboardDef } from '../shared/types.ts'
import { declarationStructureProblem } from './compile/index.ts'
import { queryBlocks } from './layout.ts'
import { completePeriodsProblem, drawableTypes, widgetProblem } from './widget-validation.ts'
import type { WidgetResult } from './widgets.ts'

export interface DashboardDraft {
  definition: DashboardDef
  base: string | null
}

export class DashboardDrafts {
  private readonly drafts = new Map<string, DashboardDraft>()

  get(subject: string, id: string) {
    return this.drafts.get(draftKey(subject, id))
  }

  replace(subject: string, id: string, definition: DashboardDef, base: string | null) {
    const key = draftKey(subject, id)
    const started = this.drafts.get(key)
    this.drafts.set(key, { definition, base: started ? started.base : base })
  }

  rebase(subject: string, id: string, fromBase: string | null, toBase: string | null) {
    const key = draftKey(subject, id)
    const current = this.drafts.get(key)
    if (current && current.base === fromBase) {
      this.drafts.set(key, { definition: current.definition, base: toBase })
    }
  }

  discard(subject: string, id: string) {
    return this.drafts.delete(draftKey(subject, id))
  }
}

const draftKey = (subject: string, id: string) => JSON.stringify([subject, id])

export function withProblems(dashboard: DashboardDef, results: WidgetResult[]): WidgetResult[] {
  const widgets = new Map(queryBlocks(dashboard).map((widget) => [widget.id, widget]))
  return results.map((outcome) => {
    const raw = widgets.get(outcome.id)
    if (!raw || !outcome.result || outcome.error) return outcome
    const widget = outcome.resolved ? { ...raw, ...outcome.resolved } : raw
    const types = drawableTypes(widget, outcome.result, outcome.breakdown)
    const structureProblem = isMetricWidget(raw)
      ? null
      : declarationStructureProblem(widget, dashboard.filters)
    const problem =
      structureProblem ??
      completePeriodsProblem(widget, outcome.grain) ??
      widgetProblem(widget, outcome.result)
    return problem ? { ...outcome, types, error: problem } : { ...outcome, types }
  })
}
