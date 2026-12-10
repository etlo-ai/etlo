export interface Misfit {
  column: string
  value: string
  error: string
}

export const MISFITS_FIELD = '_sync_errors'

const PREVIEW_LENGTH = 100

export function misfit(column: string, value: unknown, error: string): Misfit {
  return { column, value: preview(value), error }
}

export function addMisfit(record: Record<string, unknown>, found: Misfit) {
  const existing = record[MISFITS_FIELD]
  if (Array.isArray(existing) && existing.every(isMisfit)) {
    existing.push(found)
    return
  }
  record[MISFITS_FIELD] = [...misfitsOf(record), found]
}

function isMisfit(entry: unknown): entry is Misfit {
  if (entry === null || typeof entry !== 'object') return false
  const { column, value, error } = entry as Record<string, unknown>
  return typeof column === 'string' && typeof value === 'string' && typeof error === 'string'
}

export function misfitsOf(record: Record<string, unknown>): Misfit[] {
  const listed = record[MISFITS_FIELD]
  if (!Array.isArray(listed)) return []
  return listed.flatMap((entry: unknown) => {
    if (entry === null || typeof entry !== 'object') return []
    const { column, value, error } = entry as Record<string, unknown>
    if (typeof column !== 'string' || typeof error !== 'string') return []
    return [misfit(column, value, error)]
  })
}

function preview(value: unknown) {
  let text: string
  try {
    text = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value))
  } catch {
    text = String(value)
  }
  return text.length > PREVIEW_LENGTH ? `${text.slice(0, PREVIEW_LENGTH - 1)}…` : text
}
