import { describe, expect, test } from 'bun:test'
import { palettePatch } from '~/features/dashboard-editor/settings/palette-picker'
import type { WidgetDef } from '~/lib/engine'

const widget: WidgetDef = {
  id: 'by_stage',
  title: 'By stage',
  type: 'bar',
  sql: 'select 1',
  series: 'stage',
  columns: {
    closed_won: { label: 'Closed won', color: '#059669' },
    closed_lost: { color: '#dc2626' },
    open: { color: 'chart-3' },
  },
}

describe('palettePatch', () => {
  test('choosing a palette lets it color the series that had a fixed color of their own', () => {
    expect(palettePatch('sunset', widget)).toEqual({
      palette: 'sunset',
      columns: { closed_won: { label: 'Closed won' }, open: { color: 'chart-3' } },
    })
  })

  test('the default palette is the field left out, and a widget without fixed colors keeps its columns', () => {
    expect(palettePatch('default', { ...widget, columns: undefined })).toEqual({ palette: undefined })
  })
})
