import { flushActiveMorphs } from '~/components/ui/chart-morph'
import { filterReading, resolveFilterOptions } from '~/features/dashboard/filters/filter-reading'
import { downloadBlob, sanitizeFilename } from '~/features/dashboard/widgets/csv'
import type { DashboardFilter, FilterOptions, FilterValues, WidgetDef } from '~/lib/engine'
import { formatCalendarDay } from '~/lib/format'

const MIN_EXPORT_SCALE = 3
const EXPORT_PADDING_PX = 20
const EXPORT_FOOTER_GAP_PX = 10
const EXPORT_FOOTER_HEIGHT_PX = 16

export interface ExportImageMeta {
  filters?: string[]
  asOf?: string | null
}

const HTML_STYLE_PROPERTIES = [
  'display',
  'position',
  'top',
  'right',
  'bottom',
  'left',
  'inset',
  'box-sizing',
  'width',
  'height',
  'min-width',
  'min-height',
  'max-width',
  'max-height',
  'margin',
  'padding',
  'flex',
  'flex-direction',
  'flex-wrap',
  'flex-grow',
  'flex-shrink',
  'flex-basis',
  'align-items',
  'align-self',
  'justify-content',
  'justify-items',
  'gap',
  'row-gap',
  'column-gap',
  'grid-template-columns',
  'grid-template-rows',
  'grid-column',
  'grid-column-start',
  'grid-column-end',
  'grid-row',
  'grid-row-start',
  'grid-row-end',
  'overflow',
  'overflow-x',
  'overflow-y',
  'background-color',
  'background-image',
  'color',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'font-variant-numeric',
  'line-height',
  'letter-spacing',
  'text-align',
  'text-decoration',
  'text-overflow',
  'white-space',
  'word-break',
  'border',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-radius',
  'box-shadow',
  'opacity',
  'transform',
  'vertical-align',
  '-webkit-font-smoothing',
] as const

const SVG_STYLE_PROPERTIES = [
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-linecap',
  'stroke-linejoin',
  'opacity',
  'color',
  'font-family',
  'font-size',
  'font-weight',
  'font-variant-numeric',
  'text-anchor',
  'dominant-baseline',
  'display',
  'visibility',
  'transform',
] as const

const SVG_LAYOUT_PROPERTIES = [
  'position',
  'top',
  'right',
  'bottom',
  'left',
  'inset',
  'width',
  'height',
  'min-width',
  'min-height',
  'max-width',
  'max-height',
  'flex-shrink',
  'overflow',
  'overflow-x',
  'overflow-y',
] as const

const SVG_ROOT_STYLE_PROPERTIES = [...SVG_STYLE_PROPERTIES, ...SVG_LAYOUT_PROPERTIES] as const

export function canCopyImage(type: WidgetDef['type'], viewAsTable: boolean): boolean {
  if (viewAsTable) return false
  switch (type) {
    case 'bar':
    case 'line':
    case 'area':
    case 'pie':
    case 'funnel':
    case 'waterfall':
    case 'kpi':
    case 'scatter':
      return true
    case 'table':
    case 'pivot':
    case 'cohort':
      return false
  }
}

export function pngFilename(widgetId: string): string {
  return `${sanitizeFilename(widgetId)}.png`
}

export function exportScale(devicePixelRatio: number): number {
  const safe = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? Math.ceil(devicePixelRatio) : 2
  return Math.max(MIN_EXPORT_SCALE, safe)
}

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

export function formatExportAsOf(computedAt: string | null | undefined): string | null {
  if (!computedAt) return null
  const date = new Date(computedAt)
  if (Number.isNaN(date.getTime())) return null
  return `As of ${formatCalendarDay(date)}`
}

function formatExportFilterEntry(
  filter: DashboardFilter,
  filterState: FilterValues,
  options?: FilterOptions,
): string | null {
  const value = filter.id in filterState ? (filterState[filter.id] ?? null) : (filter.default ?? null)
  const reading = filterReading({
    filter,
    value,
    labels: resolveFilterOptions(filter, options),
    resolvedGrain: null,
    problem: null,
  })
  if (filter.type === 'date_range') return reading.text
  if (!reading.active) return null
  return `${filter.label}: ${reading.text}`
}

export function activeExportFilters(
  widget: Pick<WidgetDef, 'ignoresFilters'>,
  appliedFilterIds: readonly string[] | undefined,
  filters: readonly DashboardFilter[],
  filterState: FilterValues,
  options?: FilterOptions,
): string[] {
  if (widget.ignoresFilters === true) return ['Unfiltered']
  const ignored = Array.isArray(widget.ignoresFilters) ? widget.ignoresFilters : []
  const ignoredSet = new Set(ignored)
  const active = (appliedFilterIds ?? []).flatMap((id) => {
    if (ignoredSet.has(id)) return []
    const filter = filters.find((candidate) => candidate.id === id)
    const entry = filter ? formatExportFilterEntry(filter, filterState, options) : null
    return entry ? [entry] : []
  })
  const fixed = ignored.flatMap((id) => {
    const filter = filters.find((candidate) => candidate.id === id)
    return filter ? [`Fixed ${filter.label}`] : []
  })
  return [...active, ...fixed]
}

export function exportImageToast(outcome: 'copied' | 'downloaded' | 'failed'): {
  title: string
  type: 'success' | 'error'
} {
  switch (outcome) {
    case 'copied':
      return { title: 'Copied image', type: 'success' }
    case 'downloaded':
      return { title: 'Downloaded image', type: 'success' }
    case 'failed':
      return { title: "Couldn't copy image; try downloading CSV instead.", type: 'error' }
  }
}

function buildFooterSvg(
  width: number,
  height: number,
  padding: number,
  options: {
    footerLeft?: string
    footerRight?: string
    footerColor?: string
    footerFont?: string
  },
): string {
  const color = escapeXml(options.footerColor ?? 'GrayText')
  const font = escapeXml(options.footerFont ?? 'system-ui, -apple-system, sans-serif')
  const y = padding + height + EXPORT_FOOTER_GAP_PX + 12
  const left = options.footerLeft
    ? `<text x="${padding + 2}" y="${y}" fill="${color}" font-family="${font}" font-size="11" font-weight="400">${escapeXml(options.footerLeft)}</text>`
    : ''
  const right = options.footerRight
    ? `<text x="${padding + width - 2}" y="${y}" text-anchor="end" fill="${color}" font-family="${font}" font-size="11" font-weight="400">${escapeXml(options.footerRight)}</text>`
    : ''
  return `${left}${right}`
}

export function buildCardSvg(
  xhtml: string,
  width: number,
  height: number,
  background: string,
  options: {
    scale?: number
    padding?: number
    footerLeft?: string
    footerRight?: string
    footerColor?: string
    footerFont?: string
  } = {},
): string {
  const scale = options.scale ?? MIN_EXPORT_SCALE
  const padding = options.padding ?? EXPORT_PADDING_PX
  const footer = buildFooterSvg(width, height, padding, options)
  const footerExtra = footer ? EXPORT_FOOTER_GAP_PX + EXPORT_FOOTER_HEIGHT_PX : 0
  const totalWidth = width + padding * 2
  const totalHeight = height + padding * 2 + footerExtra

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth * scale}" height="${totalHeight * scale}" viewBox="0 0 ${totalWidth} ${totalHeight}">`,
    `<rect width="100%" height="100%" fill="${background}" />`,
    `<foreignObject x="0" y="0" width="${totalWidth}" height="${height + padding * 2}">${xhtml}</foreignObject>`,
    footer,
    '</svg>',
  ].join('')
}

function stylePropertiesFor(element: Element): readonly string[] {
  if (!(element instanceof SVGElement)) return HTML_STYLE_PROPERTIES
  return element.localName === 'svg' ? SVG_ROOT_STYLE_PROPERTIES : SVG_STYLE_PROPERTIES
}

function copyComputedStyles(source: Element, target: Element): void {
  const computed = window.getComputedStyle(source)
  const targetElement = target as HTMLElement | SVGElement
  for (const property of stylePropertiesFor(source)) {
    const value = computed.getPropertyValue(property)
    if (value) targetElement.style.setProperty(property, value)
  }
  const sourceChildren = source.children
  const targetChildren = target.children
  const count = Math.min(sourceChildren.length, targetChildren.length)
  for (let i = 0; i < count; i++) {
    const sourceChild = sourceChildren[i]
    const targetChild = targetChildren[i]
    if (sourceChild && targetChild) copyComputedStyles(sourceChild, targetChild)
  }
}

function stripExportChrome(clone: HTMLElement): void {
  for (const node of clone.querySelectorAll('[data-slot="card-action"], [data-block-handle]')) {
    node.remove()
  }
  for (const node of clone.querySelectorAll<SVGElement | HTMLElement>(
    '[data-chart-motion], [class*="chart-"][class*="-draw-in"]',
  )) {
    node.style.animation = 'none'
    node.style.clipPath = 'none'
    node.style.transform = 'none'
    node.style.opacity = '1'
  }
  const header = clone.querySelector<HTMLElement>('[data-slot="card-header"]')
  if (header) {
    header.style.gridTemplateColumns = 'minmax(0, 1fr)'
  }
  const title = clone.querySelector<HTMLElement>('[data-slot="widget-title"]')
  if (title) {
    title.style.gridColumn = '1 / -1'
  }
  const description = clone.querySelector<HTMLElement>('[data-slot="card-description"]')
  if (description) {
    description.style.gridColumn = '1 / -1'
  }
}

function isOpaqueColor(color: string): boolean {
  if (!color || color === 'transparent') return false
  return !/,\s*0(?:\.0+)?\s*\)$/.test(color)
}

function resolveFrameBackground(element: HTMLElement): string {
  const bodyBg = window.getComputedStyle(document.body).backgroundColor
  if (isOpaqueColor(bodyBg)) return bodyBg
  const cardBg = window.getComputedStyle(element).backgroundColor
  if (isOpaqueColor(cardBg)) return cardBg
  return 'Canvas'
}

function resolveFooterStyle(element: HTMLElement): { color: string; font: string } {
  const muted = element.querySelector('[data-slot="card-description"]') ?? element
  const computed = window.getComputedStyle(muted)
  return {
    color: computed.color || 'GrayText',
    font: computed.fontFamily || 'system-ui, -apple-system, sans-serif',
  }
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.addEventListener('load', () => resolve(image), { once: true })
    image.addEventListener(
      'error',
      () => reject(new Error('Could not render widget image; try again after the chart finishes loading.')),
      { once: true },
    )
    image.src = src
  })
}

function canvasToPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob)
      else reject(new Error('Could not encode PNG image; try downloading CSV instead.'))
    }, 'image/png')
  })
}

export function prepareExportCard(
  element: HTMLElement,
  width: number,
  height: number,
  padding = EXPORT_PADDING_PX,
): HTMLElement {
  flushActiveMorphs()
  const clone = element.cloneNode(true) as HTMLElement
  copyComputedStyles(element, clone)
  stripExportChrome(clone)
  clone.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml')
  clone.style.margin = `${padding}px`
  clone.style.width = `${width}px`
  clone.style.height = `${height}px`
  return clone
}

const CONTENT_VISIBILITY_SELECTOR = '[data-content-visibility="auto"]'

function findContentVisibilityAncestors(element: HTMLElement): HTMLElement[] {
  const ancestors: HTMLElement[] = []
  let current: HTMLElement | null = element
  while (current !== null) {
    if (current.matches(CONTENT_VISIBILITY_SELECTOR)) ancestors.push(current)
    current = current.parentElement
  }
  return ancestors
}

const activeVisibilityLocks = new WeakMap<HTMLElement, { count: number; original: string }>()

export async function withVisibleAncestors<T>(element: HTMLElement, work: () => Promise<T> | T): Promise<T> {
  const ancestors = findContentVisibilityAncestors(element)
  for (const node of ancestors) {
    const existing = activeVisibilityLocks.get(node)
    if (existing) {
      existing.count += 1
    } else {
      activeVisibilityLocks.set(node, { count: 1, original: node.style.contentVisibility })
      node.style.contentVisibility = 'visible'
    }
  }
  try {
    return await work()
  } finally {
    for (const node of ancestors) {
      const existing = activeVisibilityLocks.get(node)
      if (!existing) continue
      existing.count -= 1
      if (existing.count === 0) {
        activeVisibilityLocks.delete(node)
        node.style.contentVisibility = existing.original
      }
    }
  }
}

async function renderCardPng(element: HTMLElement, meta?: ExportImageMeta): Promise<Blob> {
  return withVisibleAncestors(element, async () => {
    const rect = element.getBoundingClientRect()
    const width = Math.max(1, Math.ceil(rect.width))
    const height = Math.max(1, Math.ceil(rect.height))
    const scale = exportScale(window.devicePixelRatio)
    const clone = prepareExportCard(element, width, height, EXPORT_PADDING_PX)

    const background = resolveFrameBackground(element)
    const footerStyle = resolveFooterStyle(element)
    const footerLeft = meta?.filters && meta.filters.length > 0 ? meta.filters.join(' · ') : undefined
    const footerRight = meta?.asOf ?? undefined
    const hasFooter = Boolean(footerLeft || footerRight)
    const footerExtra = hasFooter ? EXPORT_FOOTER_GAP_PX + EXPORT_FOOTER_HEIGHT_PX : 0
    const totalWidth = width + EXPORT_PADDING_PX * 2
    const totalHeight = height + EXPORT_PADDING_PX * 2 + footerExtra

    const xhtml = new XMLSerializer().serializeToString(clone)
    const svg = buildCardSvg(xhtml, width, height, background, {
      scale,
      padding: EXPORT_PADDING_PX,
      footerLeft,
      footerRight,
      footerColor: footerStyle.color,
      footerFont: footerStyle.font,
    })
    const image = await loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`)

    const canvas = document.createElement('canvas')
    canvas.width = totalWidth * scale
    canvas.height = totalHeight * scale
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Could not create drawing canvas; try again.')
    context.imageSmoothingEnabled = true
    context.imageSmoothingQuality = 'high'
    context.fillStyle = background
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    return canvasToPng(canvas)
  })
}

export async function copyWidgetImage(
  element: HTMLElement,
  widgetId: string,
  meta?: ExportImageMeta,
): Promise<'copied' | 'downloaded'> {
  const blob = await renderCardPng(element, meta)
  if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
      return 'copied'
    } catch {
      downloadBlob(pngFilename(widgetId), blob)
      return 'downloaded'
    }
  }
  downloadBlob(pngFilename(widgetId), blob)
  return 'downloaded'
}
