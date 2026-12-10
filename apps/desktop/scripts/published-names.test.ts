import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PUBLISHED_SLOTS, SLOT_DRAWS } from '@etlo/theme'
import { APP_SOURCE, publishedSlotsText, slotNamesIn } from './published-names'

const scratch = await mkdtemp(join(tmpdir(), 'published-names-'))
afterAll(() => rm(scratch, { recursive: true, force: true }))

describe('the published slot names', () => {
  test('are the slot names in the desktop app’s source, so a renamed or removed slot changes the reference (`bun run theme:names` writes it)', async () => {
    const inSource = await slotNamesIn(APP_SOURCE)
    expect([...PUBLISHED_SLOTS]).toEqual(inSource)
  })

  test('are written as the generator writes them', async () => {
    const reference = await Bun.file(
      join(import.meta.dir, '../../../packages/theme/src/published-slots.ts'),
    ).text()
    expect(reference).toBe(publishedSlotsText(await slotNamesIn(APP_SOURCE)))
  })

  test('each line on what a slot draws is for a published slot', () => {
    expect(Object.keys(SLOT_DRAWS).filter((name) => !PUBLISHED_SLOTS.includes(name))).toEqual([])
  })

  test('hold a chart’s parts, a widget’s card and title and a KPI’s value and change and a live value, each saying what it draws', () => {
    const parts = [
      'chart-line',
      'chart-area',
      'chart-bar',
      'chart-slice',
      'chart-grid',
      'chart-x-axis',
      'chart-y-axis',
      'chart-goal',
      'chart-goal-label',
      'chart-legend',
      'chart-legend-item',
      'widget',
      'widget-title',
      'kpi-value',
      'kpi-change',
      'live-value',
    ]
    expect(parts.filter((name) => !PUBLISHED_SLOTS.includes(name) || !SLOT_DRAWS[name])).toEqual([])
  })
})

describe('reading slot names from the source', () => {
  test('finds each form a component writes one in, and leaves tests out', async () => {
    const folder = join(scratch, 'forms')
    await Bun.write(join(folder, 'a.tsx'), `<div data-slot="card" /><text data-slot='chart-grid' />`)
    await Bun.write(
      join(folder, 'nested/b.tsx'),
      `useRender({ state: { slot: 'badge' } }); x = { 'data-slot': 'goal' }`,
    )
    await Bun.write(join(folder, 'c.ts'), `layer.dataset.slot = 'backdrop'`)
    await writeFile(join(folder, 'a.test.tsx'), `<div data-slot="only-in-a-test" />`)
    expect(await slotNamesIn(folder)).toEqual(['backdrop', 'badge', 'card', 'chart-grid', 'goal'])
  })
})
