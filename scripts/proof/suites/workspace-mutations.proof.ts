import { defineProof } from '../../proof'

const CONTEXT_MARKER = 'Proof-Persistence-Marker-2026'

export default defineProof(async ({ page, goto, settled, audit, assertNoErrors }) => {
  await goto('/?view=data')

  const editButton = page.getByRole('button', { name: 'Edit', exact: true })
  await editButton.scrollIntoViewIfNeeded()
  await editButton.click()
  const textarea = page.getByLabel('Project context')
  await textarea.waitFor({ state: 'visible', timeout: 5_000 })
  const original = await textarea.inputValue()
  await textarea.fill(`${original}\n\n${CONTEXT_MARKER}`)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await editButton.waitFor({ state: 'visible', timeout: 10_000 })
  await settled()

  await page.reload({ waitUntil: 'load' })
  await settled()
  const persisted = await page.getByText(CONTEXT_MARKER).isVisible()
  if (!persisted) {
    throw new Error(`Edited Project context did not persist across reload (missing "${CONTEXT_MARKER}")`)
  }

  await page.getByRole('button', { name: 'Open models.deals' }).click()
  await settled()
  await page.locator('tbody tr').first().waitFor({ state: 'visible', timeout: 10_000 })
  const dealRows = await page.locator('tbody tr').count()
  if (dealRows === 0) {
    throw new Error('Opening models.deals from Data view rendered 0 table rows')
  }

  const layout = await audit()
  if (layout.violations.length > 0) {
    throw new Error(`Table view had layout violations: ${JSON.stringify(layout.violations)}`)
  }
  assertNoErrors()
  return { persisted, dealRows }
})
