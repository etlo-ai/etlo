export function splitsLine(index: number): boolean {
  return index > 0
}

export const DONE_SUFFIX = '__done'
export const OPEN_SUFFIX = '__open'

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function openAnchorIndex(
  rows: readonly Record<string, unknown>[],
  key: string,
  openIndex: number,
  connectNulls: boolean,
): number {
  if (!connectNulls || !isFiniteNumber(rows[openIndex]?.[key])) return openIndex - 1
  for (let i = openIndex - 1; i >= 0; i--) {
    if (isFiniteNumber(rows[i]?.[key])) return i
  }
  return openIndex - 1
}

export function splitOpenSegment(
  rows: Record<string, unknown>[],
  keys: readonly string[],
  index: number,
  connectNulls = false,
): Record<string, unknown>[] {
  if (!splitsLine(index)) return rows
  const anchors = new Map(keys.map((key) => [key, openAnchorIndex(rows, key, index, connectNulls)]))
  return rows.map((row, i) => {
    const copy: Record<string, unknown> = { ...row }
    for (const key of keys) {
      copy[`${key}${DONE_SUFFIX}`] = i < index ? row[key] : null
      copy[`${key}${OPEN_SUFFIX}`] = i === index || i === anchors.get(key) ? row[key] : null
    }
    return copy
  })
}
