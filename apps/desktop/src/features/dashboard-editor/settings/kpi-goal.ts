import type { Result } from '~/features/dashboard/widgets/chart-series'

export function parseGoal(text: string): { goal: number | undefined } | null {
  const trimmed = text.trim()
  if (trimmed === '') return { goal: undefined }
  const goal = Number(trimmed)
  return Number.isFinite(goal) && goal > 0 ? { goal } : null
}

export function queryGoal(result: Result | null | undefined): { value: unknown } | null {
  if (!result?.columns.some((column) => column.name === 'goal')) return null
  return { value: result.rows.at(-1)?.goal ?? null }
}
