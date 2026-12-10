import { COLOR_ROLES, drawnIn, type ColorRoleName } from '@etlo/theme'

export type PaintPart = 'fill' | 'text' | 'border' | 'line'

export type RoleColors = Readonly<Record<ColorRoleName, string>>

export interface Paint {
  part: PaintPart
  drawn: { kind: 'color'; color: string } | { kind: 'image' }
  classes: readonly string[]
}

interface RoleUse {
  role: ColorRoleName
  share: number
}

export interface FoundPart {
  part: PaintPart
  roles: RoleUse[]
  sameColor: ColorRoleName[]
  unmatched: string[]
}

const EXACT = 0.01

const PARTS: readonly PaintPart[] = ['fill', 'text', 'border', 'line']

const PREFIXES: Record<PaintPart, readonly string[]> = {
  fill: ['bg-', 'fill-'],
  // SVG: a text element's words are painted with its fill.
  text: ['text-', 'fill-'],
  border: [
    'border-',
    ...['t', 'r', 'b', 'l', 'x', 'y', 's', 'e'].map((side) => `border-${side}-`),
    'ring-',
    'inset-ring-',
    'outline-',
  ],
  line: ['stroke-'],
}

const STYLESHEET: Record<PaintPart, ColorRoleName | undefined> = {
  fill: 'background',
  text: 'foreground',
  border: 'border',
  line: undefined,
}

const KINDS: Record<PaintPart, readonly string[]> = {
  fill: ['surface', 'mark'],
  text: ['text'],
  border: ['mark'],
  line: ['mark'],
}

const KIND_OF = new Map<string, string>(COLOR_ROLES.map((role) => [role.name, role.kind]))

function utilityOf(token: string) {
  let depth = 0
  let start = 0
  for (let index = 0; index < token.length; index++) {
    const char = token[index]
    if (char === '[') depth++
    else if (char === ']') depth--
    else if (char === ':' && depth === 0) start = index + 1
  }
  return token
    .slice(start)
    .replace(/^!|!$/g, '')
    .replace(/\/(\d+(\.\d+)?|\[[^\]]*\])$/, '')
}

function hintsOf(part: PaintPart, classes: readonly string[]): ColorRoleName[] {
  const hints: ColorRoleName[] = []
  for (const text of classes) {
    for (const token of text.split(/\s+/)) {
      const utility = utilityOf(token)
      for (const prefix of PREFIXES[part]) {
        const name = utility.startsWith(prefix) ? utility.slice(prefix.length) : undefined
        if (name && KIND_OF.has(name)) hints.push(name as ColorRoleName)
      }
    }
  }
  const stylesheet = STYLESHEET[part]
  return stylesheet ? [...hints, stylesheet] : hints
}

function findPaint(paint: Paint, roleColors: RoleColors): FoundPart {
  const { part, drawn } = paint
  if (drawn.kind === 'image') return { part, roles: [], sameColor: [], unmatched: ['an image'] }
  const fits = (role: ColorRoleName) => {
    const kind = KIND_OF.get(role)
    return kind !== undefined && KINDS[part].includes(kind)
  }
  const all = COLOR_ROLES.flatMap(({ name }) => {
    const share = drawnIn(drawn.color, roleColors[name])
    return share === undefined ? [] : [{ role: name, share }]
  })
  const exact = all.filter((use) => use.share > 1 - EXACT)
  const matches = exact.length > 0 ? exact : all
  if (matches.length === 0) return { part, roles: [], sameColor: [], unmatched: [drawn.color] }
  const hinted = hintsOf(part, paint.classes).flatMap((hint) => matches.filter((use) => use.role === hint))
  const named = hinted.length > 0 ? hinted.slice(0, 1) : matches.filter((use) => fits(use.role))
  const roles = named.length > 0 ? named : matches
  const sameColor = matches.filter((use) => !roles.includes(use) && fits(use.role)).map((use) => use.role)
  return { part, roles, sameColor, unmatched: [] }
}

function addEach<T>(list: T[], items: readonly T[], same: (one: T, other: T) => boolean) {
  for (const item of items) if (!list.some((held) => same(held, item))) list.push(item)
}

export function findColors(paints: readonly Paint[], roleColors: RoleColors): FoundPart[] {
  const found: FoundPart[] = []
  for (const part of PARTS) {
    const ofPart = paints.filter((paint) => paint.part === part)
    if (ofPart.length === 0) continue
    const merged: FoundPart = { part, roles: [], sameColor: [], unmatched: [] }
    for (const paint of ofPart) {
      const one = findPaint(paint, roleColors)
      addEach(merged.roles, one.roles, (held, use) => held.role === use.role)
      addEach(merged.sameColor, one.sameColor, (held, role) => held === role)
      addEach(merged.unmatched, one.unmatched, (held, text) => held === text)
    }
    merged.sameColor = merged.sameColor.filter((role) => !merged.roles.some((use) => use.role === role))
    found.push(merged)
  }
  return found
}

export function drawsIn(paints: readonly Paint[], role: ColorRoleName, roleColors: RoleColors): boolean {
  return findColors(paints, roleColors).some((part) => part.roles.some((use) => use.role === role))
}

function layersOf(text: string) {
  const layers: string[] = []
  let depth = 0
  let start = 0
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (char === '(') {
      depth++
    } else if (char === ')') {
      depth--
    } else if (char === ',' && depth === 0) {
      layers.push(text.slice(start, index))
      start = index + 1
    }
  }
  layers.push(text.slice(start))
  return layers.map((layer) => layer.trim())
}

// Tailwind: `ring-*` is a box-shadow layer with no blur and a spread, and the layers it leaves unset have a
// spread of 0.
export function ringColors(boxShadow: string): string[] {
  if (boxShadow.trim() === 'none') return []
  return layersOf(boxShadow).flatMap((layer) => {
    const color = /^[a-z-]+\([^)]*\)|^#[0-9a-f]+/i.exec(layer)?.[0]
    if (!color) return []
    const lengths = layer
      .slice(color.length)
      .replace('inset', '')
      .trim()
      .split(/\s+/)
      .map((length) => Number.parseFloat(length))
    const [, , blur = 0, spread = 0] = lengths
    return blur === 0 && spread !== 0 ? [color] : []
  })
}
