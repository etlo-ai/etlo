import { COLOR_ROLES, type ColorRoleName } from '@etlo/theme'
import { drawsIn, findColors, ringColors, type FoundPart, type Paint, type RoleColors } from './find-color'

const LAYERS = '[data-slot="find-color-picker"], [data-slot="find-color-marks"]'
const OWN = `[data-slot="theme-editor"], ${LAYERS}`
const LINE_REACH_PX = 3
const MARK_LIMIT = 600
const MARK_TIME_MS = 1600

function readRoleColors(): RoleColors {
  const probe = document.createElement('div')
  probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none'
  const spans = COLOR_ROLES.map(({ name }) => {
    const span = document.createElement('span')
    span.style.color = `var(--${name})`
    probe.append(span)
    return [name, span] as const
  })
  document.body.append(probe)
  const colors = Object.fromEntries(spans.map(([name, span]) => [name, getComputedStyle(span).color]))
  probe.remove()
  return colors as RoleColors
}

function classesOf(element: Element, ancestors: boolean): string[] {
  const classes: string[] = []
  for (let at: Element | null = element; at; at = ancestors ? at.parentElement : null) {
    classes.push(at.getAttribute('class') ?? '')
  }
  return classes
}

function colorPaint(part: Paint['part'], color: string, classes: readonly string[]): Paint {
  return { part, drawn: { kind: 'color', color }, classes }
}

function painted(color: string) {
  return color !== 'transparent' && !/\/\s*0\)$|,\s*0\)$/.test(color.replaceAll(/\s+/g, ' ').trim())
}

function svgPaints(element: SVGElement, style: CSSStyleDeclaration): Paint[] {
  const classes = classesOf(element, true)
  const words = ['text', 'tspan', 'textPath'].includes(element.tagName)
  const paints: Paint[] = []
  const add = (value: string, own: Paint['part']) => {
    if (value === 'none' || value === '') return
    if (value.startsWith('url(')) paints.push({ part: own, drawn: { kind: 'image' }, classes })
    else if (painted(value)) paints.push(colorPaint(value === style.color ? 'text' : own, value, classes))
  }
  add(style.fill, words ? 'text' : 'fill')
  if (Number.parseFloat(style.strokeWidth) > 0) add(style.stroke, 'line')
  return paints
}

function borderPaints(element: Element, style: CSSStyleDeclaration): Paint[] {
  const classes = classesOf(element, false)
  const colors: string[] = []
  for (const side of ['Top', 'Right', 'Bottom', 'Left'] as const) {
    const width = Number.parseFloat(style.getPropertyValue(`border-${side.toLowerCase()}-width`))
    const lineStyle = style.getPropertyValue(`border-${side.toLowerCase()}-style`)
    if (width > 0 && lineStyle !== 'none' && lineStyle !== 'hidden') {
      colors.push(style.getPropertyValue(`border-${side.toLowerCase()}-color`))
    }
  }
  if (style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0) {
    colors.push(style.outlineColor)
  }
  colors.push(...ringColors(style.boxShadow))
  return colors.filter(painted).map((color) => colorPaint('border', color, classes))
}

function holdsText(element: Element) {
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) return true
  if (element instanceof HTMLSelectElement) return true
  return [...element.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim())
}

function ownFill(element: Element, style: CSSStyleDeclaration): Paint | undefined {
  const classes = classesOf(element, false)
  if (element instanceof HTMLImageElement || element instanceof HTMLCanvasElement) {
    return { part: 'fill', drawn: { kind: 'image' }, classes }
  }
  if (element instanceof HTMLVideoElement || style.backgroundImage !== 'none') {
    return { part: 'fill', drawn: { kind: 'image' }, classes }
  }
  return painted(style.backgroundColor) ? colorPaint('fill', style.backgroundColor, classes) : undefined
}

function ownPaints(element: Element): Paint[] {
  const style = getComputedStyle(element)
  if (element instanceof SVGElement) return element.tagName === 'svg' ? [] : svgPaints(element, style)
  const fill = ownFill(element, style)
  const text = holdsText(element) ? [colorPaint('text', style.color, classesOf(element, true))] : []
  return [...(fill ? [fill] : []), ...text, ...borderPaints(element, style)]
}

function boxBehind(element: Element): { box: Element; fill: Paint } | undefined {
  for (let box = element.parentElement; box; box = box.parentElement) {
    const fill = ownFill(box, getComputedStyle(box))
    if (fill) return { box, fill }
  }
  return undefined
}

function clickedPaints(element: Element): Paint[] {
  if (element instanceof SVGElement) return ownPaints(element)
  const own = ownPaints(element)
  const words = own.some((paint) => paint.part === 'text') || !element.textContent?.trim()
  const text = words ? [] : [colorPaint('text', getComputedStyle(element).color, classesOf(element, true))]
  const paints = [...own, ...text]
  if (own.some((paint) => paint.part === 'fill')) return paints
  const behind = boxBehind(element)
  if (!behind) return paints
  const { box, fill } = behind
  const borders = own.some((paint) => paint.part === 'border') ? [] : borderPaints(box, getComputedStyle(box))
  return [fill, ...paints, ...borders]
}

function appElementAt(x: number, y: number): Element | undefined {
  const top = document.elementsFromPoint(x, y).find((element) => !element.closest(LAYERS))
  return top?.closest(OWN) ? undefined : top
}

function isHairline(element: Element) {
  if (!(element instanceof SVGGeometryElement)) return false
  const style = getComputedStyle(element)
  return style.fill === 'none' && style.stroke !== 'none'
}

export function elementAt(x: number, y: number): Element | undefined {
  const direct = appElementAt(x, y)
  if (!direct || direct instanceof SVGGeometryElement) return direct
  for (let reach = 1; reach <= LINE_REACH_PX; reach++) {
    for (const [dx, dy] of [
      [0, -reach],
      [0, reach],
      [-reach, 0],
      [reach, 0],
    ] as const) {
      const near = appElementAt(x + dx, y + dy)
      if (near && isHairline(near)) return near
    }
  }
  return direct
}

export function findColorsOf(element: Element): FoundPart[] {
  return findColors(clickedPaints(element), readRoleColors())
}

export function scrollToRole(role: ColorRoleName) {
  document
    .querySelector(`[data-slot="theme-editor"] [data-color-role="${role}"]`)
    ?.scrollIntoView({ block: 'center' })
}

function marksLayer() {
  const held = document.querySelector<HTMLElement>('[data-slot="find-color-marks"]')
  if (held) return held
  const layer = document.createElement('div')
  layer.dataset.slot = 'find-color-marks'
  layer.className = 'pointer-events-none fixed inset-0 z-(--z-inspector)'
  document.body.append(layer)
  return layer
}

export function markUses(role: ColorRoleName): number {
  const roleColors = readRoleColors()
  const boxes: DOMRect[] = []
  for (const element of document.body.querySelectorAll('*')) {
    if (boxes.length >= MARK_LIMIT) break
    if (element.closest(OWN)) continue
    const box = element.getBoundingClientRect()
    const onScreen = box.right > 0 && box.bottom > 0 && box.left < innerWidth && box.top < innerHeight
    if (box.width === 0 || box.height === 0 || !onScreen) continue
    if (!drawsIn(ownPaints(element), role, roleColors)) continue
    const shown = shownPart(element, box)
    if (shown) boxes.push(shown)
  }
  const layer = marksLayer()
  layer.replaceChildren(
    ...boxes.map((box) => {
      const mark = document.createElement('div')
      mark.className = 'outline-primary ring-background absolute rounded outline-2 ring-2'
      Object.assign(mark.style, {
        left: `${box.left}px`,
        top: `${box.top}px`,
        width: `${box.width}px`,
        height: `${box.height}px`,
      })
      return mark
    }),
  )
  layer.getAnimations().forEach((animation) => animation.cancel())
  layer
    .animate([{ opacity: 1 }, { opacity: 1, offset: 0.7 }, { opacity: 0 }], { duration: MARK_TIME_MS })
    .finished.then(
      () => layer.replaceChildren(),
      () => undefined,
    )
  return boxes.length
}

function shownPart(element: Element, box: DOMRect): DOMRect | undefined {
  let [left, top] = [Math.max(box.left, 0), Math.max(box.top, 0)]
  let [right, bottom] = [Math.min(box.right, innerWidth), Math.min(box.bottom, innerHeight)]
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (getComputedStyle(parent).overflow === 'visible') continue
    const clip = parent.getBoundingClientRect()
    left = Math.max(left, clip.left)
    top = Math.max(top, clip.top)
    right = Math.min(right, clip.right)
    bottom = Math.min(bottom, clip.bottom)
  }
  return right > left && bottom > top ? new DOMRect(left, top, right - left, bottom - top) : undefined
}

function scrolls(element: Element) {
  const { overflowX, overflowY } = getComputedStyle(element)
  const free = (overflow: string) => overflow === 'auto' || overflow === 'scroll'
  return (
    (free(overflowY) && element.scrollHeight > element.clientHeight) ||
    (free(overflowX) && element.scrollWidth > element.clientWidth)
  )
}

export function scrollUnder(x: number, y: number, by: { x: number; y: number }) {
  for (let at = appElementAt(x, y); at; at = at.parentElement ?? undefined) {
    if (scrolls(at)) {
      at.scrollBy(by.x, by.y)
      return
    }
  }
}
