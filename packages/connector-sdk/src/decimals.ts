import type { ColumnType, DecimalType } from './connector.ts'

export interface DecimalShape {
  precision: number
  scale: number
}

const MAX_DECIMAL_PRECISION = 38

const DECIMAL_TYPE = /^DECIMAL\((\d{1,2}),(\d{1,2})\)$/
const DECIMAL_TEXT = /^([+-])?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d{1,6}))?$/

export function decimalShape(type: string): DecimalShape | undefined {
  const match = DECIMAL_TYPE.exec(type)
  if (!match) return undefined
  const precision = Number(match[1])
  const scale = Number(match[2])
  if (precision < 1 || precision > MAX_DECIMAL_PRECISION || scale > precision) return undefined
  if (String(precision) !== match[1] || String(scale) !== match[2]) return undefined
  return { precision, scale }
}

export const isDecimalType = (type: ColumnType): type is DecimalType => type.startsWith('DECIMAL(')

function digitsOf(value: unknown) {
  if (typeof value === 'bigint') {
    return { negative: value < 0n, digits: value < 0n ? -value : value, exponent: 0 }
  }
  const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : value
  const match = typeof text === 'string' ? DECIMAL_TEXT.exec(text.trim()) : null
  const whole = match?.[2] ?? ''
  const fraction = match?.[3] ?? ''
  if (!match || whole + fraction === '') throw new Error('not a number')
  return {
    negative: match[1] === '-',
    digits: BigInt(whole + fraction),
    exponent: Number(match[4] ?? 0) - fraction.length,
  }
}

export type DecimalRounding = 'half-away-from-zero' | 'refused'

function shifted(digits: bigint, by: number, precision: number) {
  if (by >= 0) return digits === 0n || by <= precision ? digits * 10n ** BigInt(by) : undefined
  if (-by > digits.toString().length) return 0n
  const unit = 10n ** BigInt(-by)
  const kept = digits / unit
  return 2n * (digits % unit) >= unit ? kept + 1n : kept
}

function rounds(digits: bigint, by: number) {
  if (by >= 0 || digits === 0n) return false
  return -by > digits.toString().length || digits % 10n ** BigInt(-by) !== 0n
}

export function scaledDecimal(
  value: unknown,
  { precision, scale }: DecimalShape,
  rounding: DecimalRounding,
): bigint {
  const { negative, digits, exponent } = digitsOf(value)
  if (rounding === 'refused' && rounds(digits, exponent + scale)) {
    throw new Error(`more than ${scale} digits after the decimal point`)
  }
  const scaled = shifted(digits, exponent + scale, precision)
  if (scaled === undefined || scaled >= 10n ** BigInt(precision)) {
    throw new Error(`more than ${precision - scale} digits before the decimal point`)
  }
  return negative ? -scaled : scaled
}
