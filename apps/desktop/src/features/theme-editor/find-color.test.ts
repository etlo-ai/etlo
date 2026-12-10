import { describe, expect, test } from 'bun:test'
import { resolveTheme, STOCK_THEME } from '@etlo/theme'
import { drawsIn, findColors, ringColors, type Paint, type RoleColors } from './find-color'

const LIGHT: RoleColors = resolveTheme(STOCK_THEME, 'light').colors
const DARK: RoleColors = resolveTheme(STOCK_THEME, 'dark').colors

function color(part: Paint['part'], drawn: string, ...classes: string[]): Paint {
  return { part, drawn: { kind: 'color', color: drawn }, classes }
}

describe('naming the roles that draw what was clicked', () => {
  test('a card names card for its fill, and the roles of the same color apart', () => {
    const found = findColors(
      [color('fill', 'oklch(1 0 0)', 'bg-card text-card-foreground rounded-xl')],
      LIGHT,
    )
    expect(found).toEqual([
      {
        part: 'fill',
        roles: [{ role: 'card', share: 1 }],
        sameColor: ['background', 'popover', 'code'],
        unmatched: [],
      },
    ])
  })

  test('with no class naming one, every surface of that color is named for a fill', () => {
    const [fill] = findColors([color('fill', '#272b31', 'flex gap-2')], DARK)
    expect(fill!.roles.map((use) => use.role)).toEqual([
      'secondary',
      'muted',
      'accent',
      'sidebar-accent',
      'message',
    ])
    expect(fill!.sameColor).toEqual([])
  })

  test('a fill at part of its opacity says how much, through the classes a component writes', () => {
    const [fill] = findColors(
      [color('fill', 'rgb(39 43 49 / 0.6)', 'hover:bg-sidebar-accent data-active:bg-sidebar-accent/60!')],
      DARK,
    )
    expect(fill!.roles).toEqual([{ role: 'sidebar-accent', share: expect.closeTo(0.6, 3) }])
  })

  test('text takes the role its nearest element names', () => {
    const [text] = findColors(
      [color('text', '#1f2328', 'font-medium', 'text-popover-foreground', 'text-foreground')],
      LIGHT,
    )
    expect(text!.roles).toEqual([{ role: 'popover-foreground', share: 1 }])
  })

  test('a line drawn through a selector on its chart names that role', () => {
    const chart = "flex [&_.recharts-cartesian-grid_line[stroke='#ccc']]:stroke-chart-grid"
    const [line] = findColors(
      [color('line', 'oklch(1 0 0 / 5%)', 'recharts-cartesian-grid-horizontal', chart)],
      DARK,
    )
    expect(line!.roles).toEqual([{ role: 'chart-grid', share: 1 }])
    expect(line!.sameColor).toEqual(['sidebar-raised'])
  })

  test('a table’s shaded cell is the first chart color, at the strength it is mixed in', () => {
    const [fill] = findColors([color('fill', 'rgba(33, 110, 225, 0.18)')], LIGHT)
    expect(fill!.roles).toEqual([{ role: 'chart-1', share: expect.closeTo(0.18, 3) }])
  })

  test('the borders of one element are named together, each color once', () => {
    const parts = findColors(
      [
        color('border', 'oklch(1 0 0 / 10%)', 'border ring-1 ring-popover-outline'),
        color('border', 'oklch(1 0 0 / 10%)', 'border ring-1 ring-popover-outline'),
        color('border', DARK['popover-outline'], 'border ring-1 ring-popover-outline'),
      ],
      DARK,
    )
    expect(parts).toEqual([
      {
        part: 'border',
        roles: [
          { role: 'border', share: 1 },
          { role: 'popover-outline', share: 1 },
        ],
        sameColor: ['sidebar-border', 'sidebar-raised-border'],
        unmatched: [],
      },
    ])
  })

  test('a role drawn as it is beats one drawn fainter: a 10% white border is border, not input at two thirds', () => {
    const [border] = findColors([color('border', 'oklch(1 0 0 / 10%)', 'border-input')], DARK)
    expect(border!.roles).toEqual([{ role: 'border', share: 1 }])
  })

  test('something drawn by no role says so: a picture, and a color written out', () => {
    const parts = findColors(
      [{ part: 'fill', drawn: { kind: 'image' }, classes: [] }, color('text', 'rgb(18, 52, 86)')],
      LIGHT,
    )
    expect(parts).toEqual([
      { part: 'fill', roles: [], sameColor: [], unmatched: ['an image'] },
      { part: 'text', roles: [], sameColor: [], unmatched: ['rgb(18, 52, 86)'] },
    ])
  })

  test('the parts come fill, text, border and line, whatever order they were read in', () => {
    const parts = findColors(
      [color('line', LIGHT.border), color('text', LIGHT.foreground), color('fill', LIGHT.muted)],
      LIGHT,
    )
    expect(parts.map((part) => part.part)).toEqual(['fill', 'text', 'line'])
  })
})

describe('the rings an element draws', () => {
  test('a ring is a shadow with no blur and a spread; shadows and empty layers are not', () => {
    const shadow =
      'oklch(0.269 0 0) 0px 0px 0px 1px, rgba(0, 0, 0, 0) 0px 0px 0px 0px, rgba(0, 0, 0, 0.1) 0px 1px 3px 0px, rgb(1, 2, 3) 0px 0px 0px 2px inset'
    expect(ringColors(shadow)).toEqual(['oklch(0.269 0 0)', 'rgb(1, 2, 3)'])
    expect(ringColors('none')).toEqual([])
  })
})

describe('marking where a role is drawn', () => {
  test('an element is marked for the roles its own paint names', () => {
    const card = [color('fill', 'oklch(1 0 0)', 'bg-card')]
    expect(drawsIn(card, 'card', LIGHT)).toBe(true)
    expect(drawsIn(card, 'popover', LIGHT)).toBe(false)
    expect(drawsIn([color('fill', 'rgba(238, 240, 242, 0.5)', 'bg-muted/50')], 'muted', LIGHT)).toBe(true)
    expect(drawsIn([color('fill', 'rgb(18, 52, 86)')], 'muted', LIGHT)).toBe(false)
  })
})
