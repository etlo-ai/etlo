import { defineProof } from '../../proof'

export default defineProof(async ({ page, goto, settled, audit, assertNoErrors }) => {
  await goto('/?dashboard=sales')
  await page.getByRole('button', { name: 'Next page' }).waitFor({ state: 'visible', timeout: 10_000 })

  await page.locator('[data-slot="widget-title"]', { hasText: 'Closed-won revenue by month' }).first().hover()
  await page.getByRole('button', { name: 'Explore Closed-won revenue by month' }).click()
  await settled()
  await page
    .getByRole('heading', { name: /Closed-won revenue by month/i })
    .waitFor({ state: 'visible', timeout: 10_000 })

  const dashboardExploreShapes = await page
    .locator(
      '[data-slot="chart"] [data-slot="chart-bar"], [data-slot="chart"] [data-slot="chart-line"], [data-slot="chart"] [data-slot="chart-area"]',
    )
    .count()
  if (dashboardExploreShapes === 0) {
    throw new Error('Exploring Closed-won revenue by month rendered no chart SVG series geometry')
  }

  await goto('/?dashboard=sales')
  await page.locator('[data-slot="widget-title"]', { hasText: 'Won revenue' }).first().hover()
  await page.getByRole('button', { name: 'Explore Won revenue' }).click()
  await settled()
  const kpiExploreLayout = await audit()
  if (kpiExploreLayout.violations.length > 0) {
    throw new Error(
      `Exploring Won revenue KPI had layout violations: ${JSON.stringify(kpiExploreLayout.violations)}`,
    )
  }

  await goto('/?metric=won_revenue')
  await page.getByRole('heading', { name: /Won revenue/i }).waitFor({ state: 'visible', timeout: 10_000 })

  const initialShapes = await page
    .locator('[data-slot="chart"] svg path, [data-slot="chart"] svg rect')
    .count()
  if (initialShapes === 0) {
    throw new Error('Metric Explore Won revenue rendered no chart SVG geometry')
  }

  await page.getByRole('radio', { name: 'Previous period' }).click()
  await settled()
  if (!page.url().includes('compare')) {
    throw new Error(`Expected Previous period comparison to sync to URL, got ${page.url()}`)
  }

  await page.getByRole('radio', { name: 'Country' }).click()
  await settled()
  if (!page.url().includes('country')) {
    throw new Error(`Expected Country breakdown to sync to URL, got ${page.url()}`)
  }

  await page.getByRole('button', { name: 'Table', exact: true }).click()
  await settled()
  const tableRows = await page.locator('tbody tr').count()
  if (tableRows === 0) {
    throw new Error('Switching Explore Won revenue to Table view rendered 0 rows')
  }

  await page.getByRole('button', { name: 'Bar', exact: true }).click()
  await settled()

  await page.getByRole('button', { name: 'View SQL' }).click()
  await settled()
  const sqlVisible = await page
    .getByText(/SELECT/i)
    .first()
    .isVisible()
  if (!sqlVisible) {
    throw new Error('Clicking View SQL in Explore did not display compiled SQL')
  }

  await page.reload({ waitUntil: 'load' })
  await settled()
  const countryChecked = await page.getByRole('radio', { name: 'Country' }).getAttribute('aria-checked')
  if (countryChecked !== 'true') {
    throw new Error(`Expected Country breakdown to persist across reload, got aria-checked=${countryChecked}`)
  }

  const layout = await audit()
  if (layout.violations.length > 0) {
    throw new Error(`Explore view had layout violations: ${JSON.stringify(layout.violations)}`)
  }
  assertNoErrors()
  return { initialShapes, tableRows, sqlVisible, countryChecked }
})
