import type { Page } from 'playwright-core'
import { defineProof } from '../../proof'

interface ProofBrowserDoc {
  document: {
    querySelector: (selector: string) => { textContent: string | null; innerText: string } | null
  }
}

function formatMillions(amount: number): string {
  return `$${(amount / 1_000_000).toFixed(1)}M`
}

async function waitForSalesStream(page: Page) {
  await page.getByRole('button', { name: 'Next page' }).waitFor({ state: 'visible', timeout: 10_000 })
}

async function waitForFirstKpi(page: Page, expected: string) {
  await page.waitForFunction(
    (target: string) => {
      const globals = globalThis as typeof globalThis & ProofBrowserDoc
      const first = globals.document.querySelector('[data-slot="kpi-value"]')
      return (first?.textContent ?? '').trim() === target
    },
    expected,
    { timeout: 10_000 },
  )
}

async function verifyInitialKpisAndCharts(page: Page, expectedTotal: string) {
  const kpiTexts = await page.locator('[data-slot="kpi-value"]').allInnerTexts()
  if (kpiTexts[0]?.trim() !== expectedTotal) {
    throw new Error(
      `Open pipeline KPI mismatch: expected ${expectedTotal} from DuckDB, got ${JSON.stringify(kpiTexts)}`,
    )
  }
  const zeroKpi = kpiTexts.find((text) => /^\$?0(?:\.0+)?%?$/.test(text.trim()))
  if (zeroKpi) throw new Error(`KPI rendered zero value unexpectedly: ${JSON.stringify(kpiTexts)}`)
  const chartShapes = await page
    .locator(
      '[data-slot="chart"] [data-slot="chart-bar"], [data-slot="chart"] [data-slot="chart-line"], [data-slot="chart"] [data-slot="chart-area"]',
    )
    .count()
  if (chartShapes === 0) {
    throw new Error('Expected dashboard charts to render non-empty chart SVG series geometry')
  }
  return chartShapes
}

async function verifyTablePagination(page: Page) {
  const firstRowPage1 = await page.locator('[role="grid"] tbody tr').first().innerText()
  await page.getByRole('button', { name: 'Next page' }).click()
  await page.waitForFunction(
    (previous: string) => {
      const globals = globalThis as typeof globalThis & ProofBrowserDoc
      const row = globals.document.querySelector('[role="grid"] tbody tr')
      return Boolean(row && row.innerText.trim().length > 0 && row.innerText !== previous)
    },
    firstRowPage1,
    { timeout: 5_000 },
  )
  const firstRowPage2 = await page.locator('[role="grid"] tbody tr').first().innerText()
  if (firstRowPage2 === firstRowPage1) {
    throw new Error('Clicking Next page on Stalled deals table did not advance rows')
  }
  return { page1Row: firstRowPage1.slice(0, 40), page2Row: firstRowPage2.slice(0, 40) }
}

export default defineProof(async ({ page, goto, settled, api, audit, assertNoErrors }) => {
  const totalQuery = await api.query(
    "select sum(amount) as total from models.deals where stage not in ('closed_won', 'closed_lost')",
  )
  const adaQuery = await api.query(
    "select sum(amount) as total from models.deals where owner = 'Ada Lovelace' and stage not in ('closed_won', 'closed_lost')",
  )
  const expectedTotal = formatMillions(Number(totalQuery.rows[0]?.total ?? 0))
  const expectedAda = formatMillions(Number(adaQuery.rows[0]?.total ?? 0))
  if (expectedTotal === expectedAda) {
    throw new Error(
      `Expected filtered owner total (${expectedAda}) to differ from overall (${expectedTotal})`,
    )
  }

  await goto('/?dashboard=sales')
  await waitForSalesStream(page)
  const chartShapes = await verifyInitialKpisAndCharts(page, expectedTotal)

  const filterBar = page.getByRole('toolbar', { name: 'Dashboard filters' })
  await filterBar.getByRole('button', { name: 'Owner' }).click()
  await page.locator('[data-slot="popover-content"]').getByRole('option', { name: 'Ada Lovelace' }).click()
  await page.keyboard.press('Escape')
  await waitForFirstKpi(page, expectedAda)

  if (!page.url().includes('Ada')) {
    throw new Error(`Expected active Owner filter to sync to URL, got ${page.url()}`)
  }

  await page.reload({ waitUntil: 'load' })
  await settled()
  await waitForSalesStream(page)
  await waitForFirstKpi(page, expectedAda)

  await filterBar.getByRole('button', { name: 'Reset', exact: true }).click()
  await waitForFirstKpi(page, expectedTotal)

  const pagination = await verifyTablePagination(page)
  const layout = await audit()
  if (layout.violations.length > 0) {
    throw new Error(
      `Layout violations after filter & pagination journey: ${JSON.stringify(layout.violations)}`,
    )
  }
  assertNoErrors()
  return { expectedTotal, expectedAda, chartShapes, ...pagination }
})
