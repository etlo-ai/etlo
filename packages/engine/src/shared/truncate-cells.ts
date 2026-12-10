function truncatedCell(value: unknown, max: number, nested: boolean) {
  if (typeof value === 'string') return value.length > max ? `${value.slice(0, max)}…` : value
  if (!nested || value === null || typeof value !== 'object') return value
  const json = JSON.stringify(value)
  return json.length > max ? `${json.slice(0, max)}…` : value
}

function truncatedRow(row: Record<string, unknown>, max: number, nested: boolean): Record<string, unknown> {
  let copy: Record<string, unknown> | undefined
  for (const key in row) {
    if (!Object.hasOwn(row, key)) continue
    const value = row[key]
    const next = truncatedCell(value, max, nested)
    if (copy !== undefined) {
      copy[key] = next
    } else if (next !== value) {
      copy = { ...row, [key]: next }
    }
  }
  return copy ?? row
}

export function truncateCells(
  rows: readonly Record<string, unknown>[],
  max: number,
  { nested = true } = {},
): Record<string, unknown>[] {
  let copy: Record<string, unknown>[] | undefined
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    if (!row) continue
    const next = truncatedRow(row, max, nested)
    if (copy !== undefined) {
      copy.push(next)
    } else if (next !== row) {
      copy = rows.slice(0, i)
      copy.push(next)
    }
  }
  return copy ?? (rows as Record<string, unknown>[])
}
