export const INTEGER_TEXT = /^\s*[+-]?\d+\s*$/

const DECIMAL_TEXT = /^\s*[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?\s*$/

export function decimalNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && DECIMAL_TEXT.test(value)) return Number(value)
  return undefined
}

export const roundHalfAway = (number: number) => Math.sign(number) * Math.round(Math.abs(number))
