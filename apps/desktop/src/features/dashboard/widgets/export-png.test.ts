import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  activeExportFilters,
  buildCardSvg,
  canCopyImage,
  copyWidgetImage,
  exportImageToast,
  exportScale,
  formatExportAsOf,
  pngFilename,
  prepareExportCard,
  withVisibleAncestors,
} from './export-png'

let registeredHere = false

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register()
    registeredHere = true
  }
})

afterAll(async () => {
  if (registeredHere) {
    registeredHere = false
    await GlobalRegistrator.unregister()
  }
})

describe('canCopyImage', () => {
  test('enables visual widgets and disables tables, pivots, and charts flipped to table view', () => {
    expect(canCopyImage('bar', false)).toBe(true)
    expect(canCopyImage('line', false)).toBe(true)
    expect(canCopyImage('area', false)).toBe(true)
    expect(canCopyImage('pie', false)).toBe(true)
    expect(canCopyImage('funnel', false)).toBe(true)
    expect(canCopyImage('waterfall', false)).toBe(true)
    expect(canCopyImage('kpi', false)).toBe(true)
    expect(canCopyImage('bar', true)).toBe(false)
    expect(canCopyImage('table', false)).toBe(false)
    expect(canCopyImage('pivot', false)).toBe(false)
    expect(canCopyImage('scatter', false)).toBe(true)
    expect(canCopyImage('cohort', false)).toBe(false)
  })
})

describe('export-png helpers', () => {
  test('sanitizes png filenames from widget ids', () => {
    expect(pngFilename('mrr_trend')).toBe('mrr_trend.png')
    expect(pngFilename('MRR / Q1')).toBe('MRR-Q1.png')
    expect(pngFilename('')).toBe('widget.png')
  })

  test('uses at least 3x raster scale for crisp Retina/5K exports', () => {
    expect(exportScale(1)).toBe(3)
    expect(exportScale(2)).toBe(3)
    expect(exportScale(3)).toBe(3)
    expect(exportScale(4)).toBe(4)
  })

  test('formats computedAt into a concise As of date label', () => {
    expect(formatExportAsOf('2026-11-30T09:00:00Z')).toBe('As of Nov 30, 2026')
    expect(formatExportAsOf(null)).toBeNull()
    expect(formatExportAsOf('not-a-date')).toBeNull()
  })

  test('renders SVG at scaled pixel dimensions with framed viewBox, foreignObject, and context footer', () => {
    const svg = buildCardSvg('<div xmlns="http://www.w3.org/1999/xhtml">Hello</div>', 420, 260, '#111111', {
      scale: 3,
      padding: 20,
      footerLeft: 'Last 90 days · Region: EMEA',
      footerRight: 'As of Nov 30, 2026',
    })
    expect(svg).toContain('width="1380"')
    expect(svg).toContain('height="978"')
    expect(svg).toContain('viewBox="0 0 460 326"')
    expect(svg).toContain('fill="#111111"')
    expect(svg).toContain('<foreignObject x="0" y="0" width="460" height="300">')
    expect(svg).toContain('Last 90 days · Region: EMEA')
    expect(svg).toContain('As of Nov 30, 2026')
  })

  test('pads the cloned card inside foreignObject and copies layout CSS onto root svg elements', () => {
    const card = document.createElement('div')
    card.style.boxShadow = '0 0 0 1px rgb(200, 200, 200)'
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.style.position = 'absolute'
    svg.style.top = '0px'
    svg.style.left = '0px'
    svg.style.width = '12px'
    svg.style.height = '12px'
    svg.style.flexShrink = '0'
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    path.style.fill = 'rgb(14, 165, 233)'
    path.style.position = 'absolute'
    svg.append(path)
    card.append(svg)
    document.body.append(card)
    try {
      const clone = prepareExportCard(card, 420, 260, 20)
      expect(clone.style.margin).toBe('20px')
      expect(clone.style.width).toBe('420px')
      expect(clone.style.height).toBe('260px')

      const clonedSvg = clone.querySelector('svg') as SVGSVGElement
      expect(clonedSvg.style.position).toBe('absolute')
      expect(clonedSvg.style.top).toBe('0px')
      expect(clonedSvg.style.left).toBe('0px')
      expect(clonedSvg.style.width).toBe('12px')
      expect(clonedSvg.style.height).toBe('12px')
      expect(clonedSvg.style.flexShrink).toBe('0')

      const clonedPath = clone.querySelector('path') as SVGPathElement
      expect(clonedPath.style.fill).toBe('rgb(14, 165, 233)')
    } finally {
      card.remove()
    }
  })

  test('exports a card cleanly when its parent block uses content-visibility: auto', () => {
    const wrapper = document.createElement('div')
    wrapper.setAttribute('data-content-visibility', 'auto')
    wrapper.style.contentVisibility = 'auto'
    wrapper.style.containIntrinsicBlockSize = '320px'
    const card = document.createElement('div')
    card.style.height = '320px'
    card.style.width = '420px'
    const heading = document.createElement('span')
    heading.textContent = 'Revenue'
    card.append(heading)
    wrapper.append(card)
    document.body.append(wrapper)
    try {
      const clone = prepareExportCard(card, 420, 320, 20)
      expect(clone.style.width).toBe('420px')
      expect(clone.style.height).toBe('320px')
      expect(clone.style.contentVisibility).toBe('')
      expect(clone.textContent).toBe('Revenue')
    } finally {
      wrapper.remove()
    }
  })

  test('forces ancestor data-content-visibility="auto" elements visible during export and restores them even on failure', async () => {
    const outer = document.createElement('div')
    outer.setAttribute('data-content-visibility', 'auto')
    outer.style.contentVisibility = 'auto'
    const inner = document.createElement('div')
    inner.setAttribute('data-content-visibility', 'auto')
    const card = document.createElement('div')
    inner.append(card)
    outer.append(inner)
    document.body.append(outer)

    const observedDuringExport: { outer: string; inner: string }[] = []
    card.getBoundingClientRect = () => {
      observedDuringExport.push({
        outer: outer.style.contentVisibility,
        inner: inner.style.contentVisibility,
      })
      throw new Error('simulated export failure')
    }

    try {
      const value = await withVisibleAncestors(card, () => {
        expect(outer.style.contentVisibility).toBe('visible')
        expect(inner.style.contentVisibility).toBe('visible')
        return 'ok'
      })
      expect(value).toBe('ok')
      expect(outer.style.contentVisibility).toBe('auto')
      expect(inner.style.contentVisibility).toBe('')

      await expect(copyWidgetImage(card, 'revenue')).rejects.toThrow('simulated export failure')
      expect(observedDuringExport).toEqual([{ outer: 'visible', inner: 'visible' }])
      expect(outer.style.contentVisibility).toBe('auto')
      expect(inner.style.contentVisibility).toBe('')

      const first = Promise.withResolvers<void>()
      const second = Promise.withResolvers<void>()
      const run1 = withVisibleAncestors(card, () => first.promise)
      const run2 = withVisibleAncestors(card, () => second.promise)
      expect(outer.style.contentVisibility).toBe('visible')
      expect(inner.style.contentVisibility).toBe('visible')
      first.resolve()
      await run1
      expect(outer.style.contentVisibility).toBe('visible')
      expect(inner.style.contentVisibility).toBe('visible')
      second.resolve()
      await run2
      expect(outer.style.contentVisibility).toBe('auto')
      expect(inner.style.contentVisibility).toBe('')
    } finally {
      outer.remove()
    }
  })

  test('activeExportFilters formats applied filter values and marks unfiltered widgets', () => {
    const filters = [
      { id: 'period', label: 'Period', type: 'date_range' as const, default: 'this_month' },
      { id: 'region', label: 'Region', type: 'select' as const, multiple: true },
      { id: 'plan', label: 'Plan', type: 'select' as const, default: 'pro' },
    ]
    expect(activeExportFilters({ ignoresFilters: true }, ['period'], filters, {})).toEqual(['Unfiltered'])
    expect(
      activeExportFilters({ ignoresFilters: false }, ['period', 'region', 'plan'], filters, {
        region: ['EU', 'US'],
      }),
    ).toEqual(['This month', 'Region: EU, US', 'Plan: pro'])
    expect(
      activeExportFilters({ ignoresFilters: ['period'] }, ['region', 'plan'], filters, {
        region: ['EU', 'US'],
      }),
    ).toEqual(['Region: EU, US', 'Plan: pro', 'Fixed Period'])
    expect(
      activeExportFilters({ ignoresFilters: ['period', 'plan'] }, ['region'], filters, {
        region: ['EU'],
      }),
    ).toEqual(['Region: EU', 'Fixed Period', 'Fixed Plan'])
    expect(
      activeExportFilters({ ignoresFilters: false }, ['region', 'plan'], filters, {
        region: { exclude: ['Test'] },
        plan: [null],
      }),
    ).toEqual(['Region: not Test', 'Plan: (none)'])
    expect(
      activeExportFilters({ ignoresFilters: false }, ['region', 'plan'], filters, {
        region: { exclude: ['Test', null] },
        plan: { exclude: [null] },
      }),
    ).toEqual(['Region: not 2 selected', 'Plan: not (none)'])

    const opFilters = [
      { id: 'deal', label: 'Deal', type: 'text' as const },
      { id: 'amount', label: 'Amount', type: 'number' as const },
    ]
    expect(
      activeExportFilters({ ignoresFilters: false }, ['deal', 'amount'], opFilters, {
        deal: { op: 'contains', value: 'acme' },
        amount: { op: 'gte', value: 5000 },
      }),
    ).toEqual(['Deal: contains acme', 'Amount: ≥ 5,000'])
  })

  test('exportImageToast maps copied, downloaded, and failed outcomes', () => {
    expect(exportImageToast('copied')).toEqual({ title: 'Copied image', type: 'success' })
    expect(exportImageToast('downloaded')).toEqual({ title: 'Downloaded image', type: 'success' })
    expect(exportImageToast('failed')).toEqual({
      title: "Couldn't copy image; try downloading CSV instead.",
      type: 'error',
    })
  })
})
