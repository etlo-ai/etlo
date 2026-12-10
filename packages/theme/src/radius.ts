export const RADIUS_RANGE = { min: 0, max: 16 } as const

export const STOCK_RADIUS = 10

export function isRadius(value: unknown): value is number {
  return typeof value === 'number' && value >= RADIUS_RANGE.min && value <= RADIUS_RANGE.max
}

export function radiusCss(radius: number) {
  return `${radius / 16}rem`
}
