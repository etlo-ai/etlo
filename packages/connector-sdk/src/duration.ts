const EPOCH_MS_IN_SEPTEMBER_2001 = 1e12

export const epochMs = (time: number) => (time > EPOCH_MS_IN_SEPTEMBER_2001 ? time : time * 1000)

export function formatDuration(ms: number) {
  if (ms >= 86_400_000) {
    const days = Math.round(ms / 86_400_000)
    return days === 1 ? '1 day' : `${days} days`
  }
  if (ms >= 7_200_000) return `${Math.round(ms / 3_600_000)} h`
  if (ms >= 60_000) return `${Math.round(ms / 60_000)} min`
  if (ms >= 1000) return `${Math.round(ms / 1000)} s`
  return `${ms} ms`
}

const AMOUNT = String.raw`(\d+(?:\.\d+)?)`
const DURATION = new RegExp(
  `^P(?:${AMOUNT}W)?(?:${AMOUNT}D)?(?:T(?:${AMOUNT}H)?(?:${AMOUNT}M)?(?:${AMOUNT}S)?)?$`,
)
const UNIT_MS = [604_800_000, 86_400_000, 3_600_000, 60_000, 1000]

export function parseDuration(text: string): { ms: number } | { error: string } {
  if (/^P[^T]*[YM]/.test(text)) {
    return {
      error: `"${text}" has years or months, whose length varies; write it in weeks or days, e.g. P30D`,
    }
  }
  const match = DURATION.exec(text)
  if (!match || text === 'P' || text.endsWith('T')) {
    return { error: `"${text}" isn't an ISO 8601 duration such as P30D, PT1H or P1DT12H` }
  }
  const amounts = match.slice(1).map((part) => Number(part ?? 0))
  const ms = amounts.reduce((total, amount, i) => total + amount * (UNIT_MS[i] ?? 0), 0)
  return { ms: Math.round(ms) }
}

export function durationMs(text: string | undefined) {
  if (text === undefined) return undefined
  const parsed = parseDuration(text)
  return 'ms' in parsed ? parsed.ms : undefined
}
