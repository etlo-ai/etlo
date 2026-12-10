const EM_NARROW = 0.25
const EM_DASH = 0.4
const EM_DIGIT = 0.64
const EM_UPPER = 0.68
const EM_WIDE = 0.9
const EM_OTHER = 0.56

const ASCII_EM = new Float32Array(128).fill(EM_OTHER)
for (let c = 0; c <= 0x20; c++) ASCII_EM[c] = EM_NARROW
for (const ch of ",.:;'|!il") ASCII_EM[ch.charCodeAt(0)] = EM_NARROW
ASCII_EM[0x2d] = EM_DASH
for (let c = 0x30; c <= 0x39; c++) ASCII_EM[c] = EM_DIGIT
ASCII_EM[0x24] = EM_DIGIT
for (let c = 0x41; c <= 0x5a; c++) ASCII_EM[c] = EM_UPPER
for (const ch of '%MWmw@') ASCII_EM[ch.charCodeAt(0)] = EM_WIDE

function advance(char: string) {
  const code = char.charCodeAt(0)
  if (code < 128) return ASCII_EM[code] ?? EM_OTHER
  if (code === 0xa0) return EM_NARROW
  if (code === 0x20ac || code === 0x2014) return EM_WIDE
  return EM_OTHER
}

export function textWidth(text: string, fontSize: number) {
  let ems = 0
  for (const char of text) ems += advance(char)
  return ems * fontSize
}

const ELLIPSIS = '…'

export function fitText(text: string, width: number, fontSize: number) {
  if (textWidth(text, fontSize) <= width) return text
  const room = width - EM_OTHER * fontSize
  let ems = 0
  let kept = ''
  for (const char of text) {
    const next = ems + advance(char)
    if (next * fontSize > room) break
    ems = next
    kept += char
  }
  return kept.trimEnd() + ELLIPSIS
}

// Tailwind: text-xs, the chart container's tick size, is 12px.
export const TICK_FONT_SIZE = 12
export const TICK_GAP = 10
export const LABEL_SHARE = 0.4
export const LABEL_AXIS_MAX = 200
const UNMEASURED_AXIS_MAX = 120

export function labelAxisWidth(chartWidth: number, labels: string[]) {
  const longest = Math.max(0, ...labels.map((label) => textWidth(label, TICK_FONT_SIZE)))
  const wanted = Math.ceil(longest + TICK_GAP)
  if (chartWidth <= 0) return Math.min(wanted, UNMEASURED_AXIS_MAX)
  return Math.min(wanted, Math.floor(chartWidth * LABEL_SHARE), LABEL_AXIS_MAX)
}

const LEGEND_SWATCH_PX = 14
const LEGEND_GAP_PX = 16
export const LEGEND_LINE_PX = 20
export const LEGEND_PADDING_PX = 8

export function legendHeight(chartWidth: number, labels: string[]) {
  if (labels.length === 0) return 0
  let lines = 1
  let used = 0
  for (const label of labels) {
    const item = LEGEND_SWATCH_PX + textWidth(label, TICK_FONT_SIZE)
    const next = used === 0 ? item : used + LEGEND_GAP_PX + item
    if (next > chartWidth && used > 0) {
      lines += 1
      used = item
    } else {
      used = next
    }
  }
  return LEGEND_PADDING_PX + lines * LEGEND_LINE_PX
}

export const BAR_ROW_PX = 28
export const BAR_ROW_MIN_PX = 24
export const BAR_CHART_MIN_PX = 120

export type BarFit = { type: 'fill' } | { type: 'scroll'; heightPx: number }

export function barFit({ rows, legendPx, boxPx }: { rows: number; legendPx: number; boxPx: number }): BarFit {
  const tightestPx = Math.max(BAR_CHART_MIN_PX, rows * BAR_ROW_MIN_PX + legendPx)
  if (boxPx <= 0 || tightestPx <= boxPx) return { type: 'fill' }
  return { type: 'scroll', heightPx: Math.max(BAR_CHART_MIN_PX, rows * BAR_ROW_PX + legendPx) }
}
