export type DomainBound = number | 'auto' | 'dataMin' | 'dataMax'
export type NumericDomain = readonly [DomainBound, DomainBound]

export interface LinearScaleOptions {
  dataMin: number
  dataMax: number
  rangeStartPx: number
  rangeEndPx: number
  domain?: NumericDomain | undefined
  targetTicks?: number
  paddingPx?: { start: number; end: number } | undefined
}

export interface LinearScale {
  readonly domain: readonly [number, number]
  readonly range: readonly [number, number]
  readonly ticks: readonly number[]
  readonly map: (value: number) => number
  readonly invert: (px: number) => number
}

export interface CategoryScaleOptions {
  count: number
  rangeStartPx: number
  rangeEndPx: number
  banded: boolean
}

export interface CategoryScale {
  readonly count: number
  readonly banded: boolean
  readonly bandWidthPx: number
  readonly xOf: (index: number) => number
  readonly bandStartPx: (index: number) => number
  readonly indexAt: (px: number) => number | null
}

const EPS = 1e-14
const MAX_CORRECTION_STEPS = 32
const MAX_TICKS = 64

function getDigitCount(value: number): number {
  if (value === 0 || !Number.isFinite(value)) return 1
  return Math.floor(Math.log10(Math.abs(value)) + 1e-14) + 1
}

function cleanFloat(value: number, step: number): number {
  if (!Number.isFinite(value)) return value
  if (step > 0 && Math.abs(value) < step * 1e-12) return 0
  if (step > 0 && Math.abs(value) > step * 1e12) return value
  return Number(value.toPrecision(15))
}

function adaptiveStep(roughStep: number, correctionFactor: number): number {
  if (!Number.isFinite(roughStep) || roughStep <= 0) return 0
  const digitCount = getDigitCount(roughStep)
  const digitCountValue = Math.pow(10, digitCount)
  if (!Number.isFinite(digitCountValue) || digitCountValue <= 0) return roughStep
  const stepRatio = roughStep / digitCountValue
  const stepRatioScale = digitCount !== 1 ? 0.05 : 0.1
  const amendRatio = (Math.ceil(stepRatio / stepRatioScale - EPS) + correctionFactor) * stepRatioScale
  const raw = amendRatio * digitCountValue
  return cleanFloat(raw, raw)
}

function singleValueStepAndMiddle(value: number, count: number): { step: number; middle: number } {
  if (value === 0) return { step: 1, middle: Math.floor((count - 1) / 2) }
  if (Number.isInteger(value)) return { step: 1, middle: value }
  const absVal = Math.abs(value)
  if (absVal > 1) return { step: 1, middle: Math.floor(value) }
  const pow = Math.pow(10, getDigitCount(value) - 1)
  if (pow > Number.MIN_VALUE * 2 && Number.isFinite(value / pow)) {
    return { step: pow, middle: Math.floor(value / pow + EPS) * pow }
  }
  return { step: 1, middle: value < 0 ? -1 : 0 }
}

function ticksForSingleValue(value: number, tickCount: number): number[] {
  const count = Math.max(2, tickCount)
  const { step, middle } = singleValueStepAndMiddle(value, count)
  const middleIndex = Math.floor((count - 1) / 2)
  const ticks: number[] = []
  for (let i = 0; i < count; i += 1) {
    ticks.push(cleanFloat(middle + (i - middleIndex) * step, step))
  }
  return ticks
}

function anchorMiddle(min: number, max: number, step: number): number {
  if (min <= 0 && max >= 0) return 0
  const mid = min + (max - min) / 2
  const rem = mid % step
  return Number.isFinite(rem) ? mid - rem : min
}

interface StepFit {
  readonly step: number
  readonly tickMin: number
  readonly tickMax: number
}

function padFitCounts(
  belowCount: number,
  upCount: number,
  count: number,
  max: number,
): { belowCount: number; upCount: number } {
  const deficit = count - (belowCount + upCount + 1)
  if (deficit <= 0) return { belowCount, upCount }
  return max > 0 ? { belowCount, upCount: upCount + deficit } : { belowCount: belowCount + deficit, upCount }
}

function calculateAdaptiveFit(min: number, max: number, tickCount: number, correction: number): StepFit {
  const count = min < 0 && max > 0 ? Math.max(tickCount, 3) : Math.max(tickCount, 2)
  const roughStep = max / (count - 1) - min / (count - 1)
  const step = adaptiveStep(roughStep, correction)
  if (step <= 0 || !Number.isFinite(step)) return { step: 0, tickMin: min, tickMax: max }
  const middle = anchorMiddle(min, max, step)
  const rawBelow = Math.ceil((middle - min) / step - EPS)
  const rawUp = Math.ceil((max - middle) / step - EPS)
  if (rawBelow + rawUp + 1 > count && correction < MAX_CORRECTION_STEPS) {
    return calculateAdaptiveFit(min, max, count, correction + 1)
  }
  const { belowCount, upCount } = padFitCounts(rawBelow, rawUp, count, max)
  const tickMin = cleanFloat(middle - belowCount * step, step)
  const tickMax = cleanFloat(middle + upCount * step, step)
  if (!Number.isFinite(tickMin) || !Number.isFinite(tickMax)) return { step: 0, tickMin: min, tickMax: max }
  return { step, tickMin, tickMax }
}

function rangeStepTicks(start: number, stopExclusive: number, step: number): number[] {
  if (step <= 0 || !Number.isFinite(step)) return [start]
  const ticks: number[] = []
  for (let i = 0; i < MAX_TICKS; i += 1) {
    const value = i === 0 ? start : cleanFloat(start + i * step, step)
    if (value >= stopExclusive - step * 1e-12) break
    const prev = ticks[ticks.length - 1]
    if (prev !== undefined && value <= prev) break
    ticks.push(value)
  }
  return ticks
}

function autoNiceTickValues(lo: number, hi: number, tickCount: number): number[] {
  const count = Math.max(2, tickCount)
  if (hi - lo <= Math.max(Math.abs(lo), Math.abs(hi)) * Number.EPSILON * 4) {
    return ticksForSingleValue(lo, count)
  }
  const fit = calculateAdaptiveFit(lo, hi, count, 0)
  if (fit.step <= 0) return [lo, hi]
  const stop = fit.tickMax + fit.step * 0.1
  const ticks = Number.isFinite(stop)
    ? rangeStepTicks(fit.tickMin, stop, fit.step)
    : [fit.tickMin, fit.tickMax]
  return ticks.length >= 2 ? ticks : [fit.tickMin, fit.tickMax]
}

function fixedDomainTickValues(lo: number, hi: number, tickCount: number): number[] {
  if (lo === hi) return [lo]
  const count = Math.max(2, tickCount)
  const step = adaptiveStep((hi - lo) / (count - 1), 0)
  if (step <= 0) return [lo, hi]
  const values = rangeStepTicks(lo, hi, step)
  const last = values[values.length - 1]
  if (last === undefined || hi > last) values.push(hi)
  return values.length >= 2 ? values : [lo, hi]
}

function normalizeExtent(dataMin: number, dataMax: number): [number, number] {
  const min = Number.isFinite(dataMin) ? dataMin : 0
  const max = Number.isFinite(dataMax) ? dataMax : 0
  return min <= max ? [min, max] : [max, min]
}

function resolveBound(
  bound: DomainBound | undefined,
  fallback: number,
  dataMin: number,
  dataMax: number,
): number {
  if (typeof bound === 'number' && Number.isFinite(bound)) return bound
  if (bound === 'dataMin') return dataMin
  if (bound === 'dataMax') return dataMax
  return fallback
}

function isFixedBound(bound: DomainBound | undefined): boolean {
  return typeof bound === 'number' && Number.isFinite(bound)
}

function nearlyMatchesBound(autoBound: number, fixedBound: number): boolean {
  return Math.abs(autoBound - fixedBound) <= EPS * Math.max(1, Math.abs(fixedBound))
}

function resolveFixedNiceTicks(
  lo: number,
  hi: number,
  fixedLo: boolean,
  fixedHi: boolean,
  count: number,
): { domain: readonly [number, number]; ticks: readonly number[] } {
  if (fixedLo && fixedHi) {
    return { domain: [lo, hi], ticks: fixedDomainTickValues(lo, hi, count) }
  }
  const auto = autoNiceTickValues(lo, hi, count)
  const autoLo = auto[0] ?? lo
  const autoHi = auto[auto.length - 1] ?? hi
  const matched = fixedLo ? nearlyMatchesBound(autoLo, lo) : nearlyMatchesBound(autoHi, hi)
  if (matched) return { domain: [autoLo, autoHi], ticks: auto }
  const finalLo = fixedLo ? lo : autoLo
  const finalHi = fixedHi ? hi : autoHi
  return { domain: [finalLo, finalHi], ticks: fixedDomainTickValues(finalLo, finalHi, count) }
}

function resolveOrderedBounds(
  dataMin: number,
  dataMax: number,
  explicitDomain?: NumericDomain,
): { lo: number; hi: number; fixedLo: boolean; fixedHi: boolean } {
  const [normMin, normMax] = normalizeExtent(dataMin, dataMax)
  const rawMin = resolveBound(explicitDomain?.[0], normMin, normMin, normMax)
  const rawMax = resolveBound(explicitDomain?.[1], normMax, normMin, normMax)
  const fixed0 = isFixedBound(explicitDomain?.[0])
  const fixed1 = isFixedBound(explicitDomain?.[1])
  return rawMin <= rawMax
    ? { lo: rawMin, hi: rawMax, fixedLo: fixed0, fixedHi: fixed1 }
    : { lo: rawMax, hi: rawMin, fixedLo: fixed1, fixedHi: fixed0 }
}

export function niceTicks(
  dataMin: number,
  dataMax: number,
  targetCount = 5,
  explicitDomain?: NumericDomain,
): { domain: readonly [number, number]; ticks: readonly number[] } {
  const { lo, hi, fixedLo, fixedHi } = resolveOrderedBounds(dataMin, dataMax, explicitDomain)
  if (fixedLo || fixedHi) return resolveFixedNiceTicks(lo, hi, fixedLo, fixedHi, targetCount)
  const ticks = autoNiceTickValues(lo, hi, targetCount)
  return { domain: [ticks[0] ?? lo, ticks[ticks.length - 1] ?? hi], ticks }
}

export function createLinearScale(options: LinearScaleOptions): LinearScale {
  const { domain, ticks } = niceTicks(
    options.dataMin,
    options.dataMax,
    options.targetTicks ?? 5,
    options.domain,
  )
  const dir = options.rangeEndPx >= options.rangeStartPx ? 1 : -1
  const startPx = options.rangeStartPx + dir * (options.paddingPx?.start ?? 0)
  const endPx = options.rangeEndPx - dir * (options.paddingPx?.end ?? 0)
  const domainSpan = domain[1] - domain[0]
  const rangeSpan = endPx - startPx

  const map = (value: number): number => {
    if (!Number.isFinite(value)) return Number.NaN
    if (domainSpan === 0) return (startPx + endPx) / 2
    return startPx + ((value - domain[0]) / domainSpan) * rangeSpan
  }

  const invert = (px: number): number => {
    if (rangeSpan === 0) return domain[0]
    return domain[0] + ((px - startPx) / rangeSpan) * domainSpan
  }

  return { domain, range: [startPx, endPx], ticks, map, invert }
}

export function createCategoryScale(options: CategoryScaleOptions): CategoryScale {
  const count = Math.max(0, options.count)
  const spanPx = options.rangeEndPx - options.rangeStartPx
  const bandWidthPx = count > 0 ? spanPx / count : 0

  const xOf = (index: number): number => {
    if (count <= 0) return options.rangeStartPx
    if (options.banded) return options.rangeStartPx + (index + 0.5) * bandWidthPx
    if (count === 1) return options.rangeStartPx + spanPx / 2
    return options.rangeStartPx + (index / (count - 1)) * spanPx
  }

  const bandStartPx = (index: number): number => options.rangeStartPx + index * bandWidthPx

  const indexAt = (px: number): number | null => {
    if (count <= 0 || spanPx === 0) return null
    const rel = (px - options.rangeStartPx) / spanPx
    if (rel < 0 || rel > 1) return null
    if (options.banded) return Math.min(count - 1, Math.max(0, Math.floor(rel * count)))
    if (count === 1) return 0
    return Math.min(count - 1, Math.max(0, Math.round(rel * (count - 1))))
  }

  return { count, banded: options.banded, bandWidthPx, xOf, bandStartPx, indexAt }
}
