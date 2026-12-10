import type { CellRule } from '~/lib/engine'

export type RuleKind = 'below' | 'above' | 'between'

export function ruleKind(rule: CellRule): RuleKind {
  if (rule.above !== undefined && rule.below !== undefined) return 'between'
  return rule.above === undefined ? 'below' : 'above'
}

export function withRuleKind(rule: CellRule, kind: RuleKind): CellRule {
  const { tone } = rule
  const bound = rule.below ?? rule.above ?? 0
  const step = Math.max(1, Math.abs(bound))
  switch (kind) {
    case 'below':
      return { below: bound, tone }
    case 'above':
      return { above: rule.above ?? bound, tone }
    case 'between':
      if (ruleKind(rule) === 'between') return rule
      return rule.above === undefined
        ? { above: bound - step, below: bound, tone }
        : { above: bound, below: bound + step, tone }
  }
}

export function parseBound(text: string): number | null {
  if (text.trim() === '') return null
  const value = Number(text)
  return Number.isFinite(value) ? value : null
}

export interface ColumnProblem {
  message: string
  rule: number | undefined
}

export function columnProblem(error: string | null | undefined, name: string): ColumnProblem | null {
  const prefix = `columns.${name}.`
  if (!error?.startsWith(prefix)) return null
  const rule = /^rules\[(\d+)\]/.exec(error.slice(prefix.length))
  return { message: error, rule: rule ? Number(rule[1]) : undefined }
}
