import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act, type ReactNode } from 'react'
import type { ChartPick } from '~/features/dashboard/drill/drill-actions'
import type { DashboardFilter, WidgetData, WidgetDef } from '~/lib/engine'

const HAPPY_DOM_OPTIONS = {
  settings: {
    navigation: {
      disableMainFrameNavigation: true,
      disableChildPageNavigation: true,
    },
  },
}

GlobalRegistrator.register(HAPPY_DOM_OPTIONS)
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { TableWidget } = await import('~/features/dashboard/widgets/table-widget')
const { PivotWidget } = await import('~/features/dashboard/widgets/pivot-widget')
const { KpiValue } = await import('~/features/dashboard/widgets/kpi-widget')
const { KpiPoint } = await import('~/features/dashboard/widgets/kpi-point')

type Result = NonNullable<WidgetData['result']>

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register(HAPPY_DOM_OPTIONS)
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const cleanups: (() => void)[] = []
afterEach(() => {
  for (let cleanup = cleanups.pop(); cleanup; cleanup = cleanups.pop()) cleanup()
})

function mount(node: ReactNode) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() => {
    root.render(node)
  })
  cleanups.push(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
  })
  return container
}

function stubClientSize(size: { clientWidth: number; clientHeight: number }) {
  for (const [side, px] of Object.entries(size)) {
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, side)
    Object.defineProperty(HTMLElement.prototype, side, { configurable: true, get: () => px })
    cleanups.push(() => {
      if (original) Object.defineProperty(HTMLElement.prototype, side, original)
      else Reflect.deleteProperty(HTMLElement.prototype, side)
    })
  }
}

const trendingKpi: { widget: WidgetDef; result: Result } = {
  widget: { id: 'mrr', title: 'MRR', type: 'kpi', format: 'currency', sql: '' },
  result: {
    columns: [
      { name: 'month', type: 'VARCHAR', kind: 'string' },
      { name: 'value', type: 'DOUBLE', kind: 'number' },
    ],
    rows: [
      { month: '2026-01-01', value: 80_000 },
      { month: '2026-02-01', value: 90_000 },
      { month: '2026-03-01', value: 100_000 },
    ],
  },
}

test('KpiValue draws its sparkline as tall as the room the card has left for it', () => {
  stubClientSize({ clientWidth: 240, clientHeight: 14 })
  const container = mount(<KpiValue {...trendingKpi} comparison={null} currency="USD" />)
  const svg = container.querySelector('[data-slot="kpi-sparkline"]')!
  expect(svg.getAttribute('height')).toBe('14')
  expect(svg.getAttribute('viewBox')).toBe('0 0 240 14')
})

test('KpiValue draws no sparkline when the card has no room left for one', () => {
  stubClientSize({ clientWidth: 240, clientHeight: 6 })
  const container = mount(<KpiValue {...trendingKpi} comparison={null} currency="USD" />)
  expect(container.querySelector('[data-slot="kpi-value"]')).not.toBeNull()
  expect(container.querySelector('[data-slot="kpi-sparkline"]')).toBeNull()
})

function stubClipboard() {
  const writes: string[] = []
  const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: (text: string) => {
        writes.push(text)
        return Promise.resolve()
      },
    },
  })
  cleanups.push(() => {
    if (original) Object.defineProperty(navigator, 'clipboard', original)
    else Reflect.deleteProperty(navigator, 'clipboard')
  })
  return writes
}

test('TableWidget pins header, handles quiet Cmd+F search, multi-sort, URLs, nulls, filter pick, and copy', () => {
  const writes = stubClipboard()
  const picks: ChartPick[] = []
  const regionFilter: DashboardFilter = { id: 'region', label: 'Region', type: 'select' }
  const rows = Array.from({ length: 12 }, (_, i) => ({
    region: i % 2 === 0 ? 'EMEA' : 'US',
    customer: i === 0 ? null : `Customer ${i}`,
    website: i === 1 ? 'https://etlo.dev' : null,
    revenue: (i + 1) * 100,
  }))
  const result: Result = {
    columns: [
      { name: 'region', type: 'VARCHAR', kind: 'string' },
      { name: 'customer', type: 'VARCHAR', kind: 'string' },
      { name: 'website', type: 'VARCHAR', kind: 'string' },
      { name: 'revenue', type: 'DOUBLE', kind: 'number' },
    ],
    rows,
  }
  const widget: WidgetDef = { id: 'accounts', title: 'Accounts', type: 'table', sql: '' }

  const container = mount(
    <TableWidget
      widget={widget}
      result={result}
      filters={[regionFilter]}
      onPick={(pick) => picks.push(pick)}
    />,
  )

  const thead = container.querySelector('thead')!
  expect(thead.className).toContain('sticky')
  expect(thead.className).toContain('top-0')
  expect(container.querySelector('[data-table-search]')).toBeNull()

  const link = container.querySelector('a[href="https://etlo.dev"]') as HTMLAnchorElement | null
  expect(link).not.toBeNull()
  expect(link?.target).toBe('_blank')
  act(() => {
    link!.click()
  })
  expect(picks).toHaveLength(0)
  expect(writes).toHaveLength(0)

  const bodyRows = container.querySelectorAll('tbody tr')
  expect(bodyRows[0]!.children[1]!.textContent).toBe('—')

  act(() => {
    ;(bodyRows[0]!.children[0] as HTMLElement).dispatchEvent(
      new MouseEvent('click', { bubbles: true, metaKey: true }),
    )
  })
  expect(picks).toHaveLength(1)
  expect(picks[0]!.x).toEqual({ column: 'region', value: 'EMEA' })
  expect(picks[0]!.direct).toBe(true)

  act(() => {
    ;(bodyRows[1]!.children[1] as HTMLElement).click()
  })
  expect(writes).toEqual(['Customer 1'])

  const tableWrapper = container.firstElementChild as HTMLElement
  act(() => {
    tableWrapper.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true }))
  })
  const searchBar = container.querySelector('[data-table-search]')
  expect(searchBar).not.toBeNull()
  expect(searchBar?.textContent).toContain('12 of 12')

  const input = searchBar!.querySelector('input') as HTMLInputElement
  act(() => {
    ;(
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value') as {
        set: (this: HTMLInputElement, value: string) => void
      }
    ).set.call(input, 'Customer 1')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(searchBar?.textContent).toContain('3 of 12')

  const closeBtn = searchBar!.querySelector('button[aria-label="Close search"]') as HTMLButtonElement
  act(() => {
    closeBtn.click()
  })
  expect(container.querySelector('[data-table-search]')).toBeNull()
  expect(container.querySelectorAll('tbody tr')).toHaveLength(12)

  const headers = container.querySelectorAll('thead button')
  act(() => {
    ;(headers[0] as HTMLButtonElement).click()
  })
  act(() => {
    ;(headers[3] as HTMLButtonElement).dispatchEvent(
      new MouseEvent('click', { bubbles: true, shiftKey: true }),
    )
  })
  const sortedRows = container.querySelectorAll('tbody tr')
  expect(sortedRows[0]!.children[0]!.textContent).toBe('EMEA')
  expect(sortedRows[0]!.children[3]!.textContent).toBe('1,100')
})

test('PivotWidget pins headers with z-20 corner, sorts columns and Total, and formats percent modes', () => {
  const result: Result = {
    columns: [
      { name: 'driver', type: 'VARCHAR', kind: 'string' },
      { name: 'round', type: 'VARCHAR', kind: 'string' },
      { name: 'points', type: 'DOUBLE', kind: 'number' },
    ],
    rows: [
      { driver: 'Norris', round: 'R1', points: 20 },
      { driver: 'Norris', round: 'R2', points: 80 },
      { driver: 'Piastri', round: 'R1', points: 60 },
      { driver: 'Piastri', round: 'R2', points: 40 },
    ],
  }
  const widget: WidgetDef = {
    id: 'points',
    title: 'Points',
    type: 'pivot',
    x: 'driver',
    series: 'round',
    y: 'points',
    heat: true,
    sql: '',
  }

  const container = mount(<PivotWidget widget={widget} result={result} displayMode="row-percent" />)

  const thead = container.querySelector('thead')!
  expect(thead.className).toContain('sticky')
  const corner = thead.querySelector('th')!
  expect(corner.className).toContain('z-20')

  const initialRows = container.querySelectorAll('tbody tr')
  expect(initialRows[0]!.querySelector('th')!.textContent).toBe('Norris')
  expect(initialRows[0]!.querySelectorAll('td')[0]!.textContent).toBe('20%')
  expect(initialRows[0]!.querySelectorAll('td')[1]!.textContent).toBe('80%')

  const r1Header = container.querySelectorAll('thead button')[0] as HTMLButtonElement
  act(() => {
    r1Header.click()
  })
  const sortedRows = container.querySelectorAll('tbody tr')
  expect(sortedRows[0]!.querySelector('th')!.textContent).toBe('Piastri')
  expect(sortedRows[0]!.querySelectorAll('td')[0]!.textContent).toBe('60%')
})

test('KpiValue copies full value on click, shows signed delta in tooltip, and scrubs sparkline', () => {
  stubClientSize({ clientWidth: 240, clientHeight: 32 })
  const writes = stubClipboard()
  const result: Result = {
    columns: [
      { name: 'month', type: 'VARCHAR', kind: 'string' },
      { name: 'value', type: 'DOUBLE', kind: 'number' },
      { name: 'previous', type: 'DOUBLE', kind: 'number' },
    ],
    rows: [
      { month: '2026-01-01', value: 80_000, previous: 70_000 },
      { month: '2026-02-01', value: 90_000, previous: 80_000 },
      { month: '2026-03-01', value: 100_000, previous: 87_600 },
    ],
  }
  const widget: WidgetDef = {
    id: 'mrr',
    title: 'MRR',
    type: 'kpi',
    format: 'currency',
    sql: '',
  }

  const container = mount(
    <KpiValue
      widget={widget}
      result={result}
      comparison={{ kind: 'previous', from: '2026-02-01', to: '2026-03-01' }}
      currency="USD"
    />,
  )

  const valueButton = container.querySelector('[data-slot="kpi-value"]') as HTMLButtonElement
  act(() => {
    valueButton.click()
  })
  expect(writes).toEqual(['$100,000'])

  const comparison = container.querySelector('[data-slot="kpi-change"]')!.parentElement!
  expect(comparison.dataset.slot).toBe('tooltip-trigger')
  const tips = [...document.querySelectorAll('[data-slot="tooltip-content"]')].map((tip) => tip.textContent)
  expect(tips.filter((text) => text.includes('+$12,400'))).toHaveLength(1)

  const svg = container.querySelector('[data-slot="kpi-sparkline"]') as SVGSVGElement
  expect(svg).not.toBeNull()
  svg.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: 0, width: 240, height: 32 })

  act(() => {
    svg.dispatchEvent(new PointerEvent('pointermove', { clientX: 4, bubbles: true }))
  })
  const tooltip = container.querySelector('[data-kpi-sparkline-tooltip]')
  expect(tooltip).not.toBeNull()
  expect(tooltip?.textContent).toContain('Jan 2026')
  expect(tooltip?.textContent).toContain('$80,000')
  expect(container.querySelector('[data-kpi-sparkline-dot]')).not.toBeNull()

  act(() => {
    svg.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }))
  })
  expect(container.querySelectorAll('[data-kpi-sparkline-tooltip]')).toHaveLength(0)
})

test('a KPI whose number is a point opens the point on a click, and is one button that copies nothing', () => {
  stubClientSize({ clientWidth: 240, clientHeight: 32 })
  const writes = stubClipboard()
  const picks: ChartPick[] = []
  const container = mount(
    <KpiPoint title="MRR" onPick={(pick) => picks.push(pick)}>
      <KpiValue {...trendingKpi} comparison={null} currency="USD" numberIsPoint />
    </KpiPoint>,
  )

  const number = container.querySelector('[data-slot="kpi-value"]') as HTMLElement
  expect(number.tagName).toBe('DIV')
  expect(container.querySelectorAll('button')).toHaveLength(1)
  act(() => {
    number.click()
  })
  expect(picks).toHaveLength(1)
  expect(writes).toEqual([])
})

test('TableWidget renders mixed column total aggregates, omits default percent total, and formats count as a plain integer', () => {
  const result: Result = {
    columns: [
      { name: 'account', type: 'VARCHAR', kind: 'string' },
      { name: 'mrr', type: 'DOUBLE', kind: 'number' },
      { name: 'avg_deal', type: 'DOUBLE', kind: 'number' },
      { name: 'deals', type: 'BIGINT', kind: 'number' },
      { name: 'margin', type: 'DOUBLE', kind: 'number' },
    ],
    rows: [
      { account: 'Acme', mrr: 400, avg_deal: 100, deals: 500, margin: 0.4 },
      { account: 'Beta', mrr: 600, avg_deal: 300, deals: 700, margin: 0.6 },
    ],
  }
  const widget: WidgetDef = {
    id: 'accounts',
    title: 'Accounts',
    type: 'table',
    sql: '',
    totals: true,
    columns: {
      mrr: { format: 'currency' },
      avg_deal: { format: 'currency', total: 'avg' },
      deals: { format: 'currency', total: 'count' },
      margin: { format: 'percent' },
    },
  }

  const container = mount(<TableWidget widget={widget} result={result} currency="USD" />)
  const footerCells = [...container.querySelectorAll('tfoot td')].map((cell) => cell.textContent?.trim())
  expect(footerCells).toEqual(['Total', '$1,000', 'Avg$200', 'Count2', ''])
})

test('TableWidget renders inline sparklines with end dots, single-point dots, em-dash for empty, and copies series text', () => {
  const writes = stubClipboard()
  const result: Result = {
    columns: [
      { name: 'account', type: 'VARCHAR', kind: 'string' },
      { name: 'trend', type: 'INTEGER[]', kind: 'other' },
    ],
    rows: [
      { account: 'Acme', trend: [10, 25, 40] },
      { account: 'Beta', trend: '[15]' },
      { account: 'Gamma', trend: null },
    ],
  }
  const widget: WidgetDef = {
    id: 'trends',
    title: 'Trends',
    type: 'table',
    sql: '',
    columns: {
      trend: { style: 'sparkline', format: 'currency' },
    },
  }

  const container = mount(<TableWidget widget={widget} result={result} currency="USD" />)
  const bodyRows = container.querySelectorAll('tbody tr')

  const multiSvg = bodyRows[0]!.querySelector('[data-slot="table-sparkline"]')
  expect(multiSvg).not.toBeNull()
  expect(multiSvg?.querySelector('path')).not.toBeNull()
  expect(multiSvg?.querySelector('circle')).not.toBeNull()
  expect(multiSvg?.getAttribute('aria-label')).toBe('$10 → $40 · $10 / $40')

  const singleSvg = bodyRows[1]!.querySelector('[data-slot="table-sparkline"]')
  expect(singleSvg).not.toBeNull()
  expect(singleSvg?.querySelector('path')).toBeNull()
  expect(singleSvg?.querySelector('circle')).not.toBeNull()
  expect(singleSvg?.getAttribute('aria-label')).toBe('$15')

  expect(bodyRows[2]!.querySelector('[data-slot="table-sparkline"]')).toBeNull()
  expect(bodyRows[2]!.children[1]!.textContent).toBe('—')

  act(() => {
    ;(bodyRows[0]!.children[1] as HTMLElement).click()
  })
  expect(writes).toEqual(['10, 25, 40'])
})
