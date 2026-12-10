export interface CellRange {
  min: number
  max: number
}

export function sum(cells: unknown[]) {
  const numbers = cells.filter((cell): cell is number => typeof cell === 'number')
  if (numbers.length === 0) return null
  return numbers.reduce((total, cell) => total + cell, 0)
}

export function rangeOf(cells: unknown[]): CellRange | null {
  const numbers = cells.filter((cell): cell is number => typeof cell === 'number')
  if (numbers.length === 0) return null
  return { min: Math.min(...numbers), max: Math.max(...numbers) }
}

export function heatLevel(value: unknown, range: CellRange | null) {
  if (typeof value !== 'number' || range === null) return null
  if (range.max === range.min) return 1
  return (value - range.min) / (range.max - range.min)
}
