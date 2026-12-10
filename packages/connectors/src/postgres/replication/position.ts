export type WalPosition = bigint

const positionText = /^([0-9A-F]{1,8})\/([0-9A-F]{1,8})$/i
const halfBits = 32n
const lowHalfMask = 0xffff_ffffn

export function parseWalPosition(text: string): WalPosition {
  const match = positionText.exec(text)
  if (!match) {
    throw new Error(
      `'${text}' is not a write-ahead log position: Postgres writes one as two hexadecimal halves, like 16/B374D848.`,
    )
  }
  const [, high = '', low = ''] = match
  return (BigInt(`0x${high}`) << halfBits) | BigInt(`0x${low}`)
}

export function formatWalPosition(position: WalPosition): string {
  const high = (position >> halfBits).toString(16).toUpperCase()
  const low = (position & lowHalfMask).toString(16).toUpperCase().padStart(8, '0')
  return `${high}/${low}`
}
