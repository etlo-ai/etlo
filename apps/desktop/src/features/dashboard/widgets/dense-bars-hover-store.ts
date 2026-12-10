import type { Plot } from '~/features/dashboard/widgets/dense-bars'

export interface ColumnBand {
  x: number
  y: number
  width: number
  height: number
}

export function hoveredColumnBand(row: number | null, rowCount: number, plot: Plot): ColumnBand | null {
  if (row === null || rowCount <= 0 || row < 0 || row >= rowCount) return null
  const width = plot.width / rowCount
  return {
    x: plot.x + row * width,
    y: plot.y,
    width,
    height: plot.height,
  }
}
