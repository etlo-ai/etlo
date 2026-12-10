function isNumeric(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value)
}

export function isolatedPointIndices(
  rows: readonly Record<string, unknown>[],
  key: string,
): ReadonlySet<number> {
  const isolated = new Set<number>()
  for (let i = 0; i < rows.length; i += 1) {
    if (!isNumeric(rows[i]?.[key])) continue
    const hasPrev = i > 0 && isNumeric(rows[i - 1]?.[key])
    const hasNext = i < rows.length - 1 && isNumeric(rows[i + 1]?.[key])
    if (!hasPrev && !hasNext) isolated.add(i)
  }
  return isolated
}
