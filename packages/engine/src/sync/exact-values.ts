const UUID_TEXT = /^\{?([0-9a-f]{8})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{12})\}?$/i
const TIME_TEXT = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/
const HEX_BYTES = /^\\x((?:[0-9a-f]{2})*)$/i
const HOUR_MICROS = 3_600_000_000n
const DAY_MICROS = 24n * HOUR_MICROS

export function uuidBits(value: unknown): bigint {
  const match = typeof value === 'string' ? UUID_TEXT.exec(value.trim()) : null
  if (!match) throw new Error('not a UUID')
  return BigInt(`0x${match.slice(1).join('')}`)
}

export function timeMicros(value: unknown): bigint {
  const match = typeof value === 'string' ? TIME_TEXT.exec(value.trim()) : null
  if (!match) throw new Error('not a time of day, as HH:MM[:SS[.ffffff]]')
  const [, hours = '', minutes = '', seconds = '0', fraction = ''] = match
  const [h, m, s] = [BigInt(hours), BigInt(minutes), BigInt(seconds)]
  const micros = BigInt(fraction.padEnd(6, '0').slice(0, 6))
  const total = h * HOUR_MICROS + m * 60_000_000n + s * 1_000_000n + micros
  if (m > 59n || s > 59n || total > DAY_MICROS) throw new Error('out of range: 00:00:00 to 24:00:00')
  return total
}

export function bytesOf(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  const hex = typeof value === 'string' ? HEX_BYTES.exec(value.trim())?.[1] : undefined
  if (hex === undefined) throw new Error('not bytes: send a Uint8Array, or text as \\x and hex digits')
  return Uint8Array.fromHex(hex)
}
