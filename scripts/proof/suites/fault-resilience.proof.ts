import { defineProof } from '../../proof'

export default defineProof(async ({ newPage }) => {
  const fault = await newPage()
  await fault.page.route('**/api/dashboards/sales/stream*', async (route) => {
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Injected 500 stream failure' }),
    })
  })
  await fault.goto('/?dashboard=sales')
  if (fault.errors.page.length > 0 || fault.errors.csp.length > 0) {
    throw new Error(`Stream 500 caused uncaught/CSP errors: ${JSON.stringify(fault.errors)}`)
  }
  const retryVisible = await fault.page.getByRole('button', { name: 'Retry' }).isVisible()
  if (!retryVisible) {
    throw new Error('Expected Retry button to render when dashboard stream returns HTTP 500')
  }
  const faultLayout = await fault.audit()
  if (faultLayout.violations.length > 0) {
    throw new Error(`Fault state had layout violations: ${JSON.stringify(faultLayout.violations)}`)
  }

  const race = await newPage()
  await race.page.route('**/api/**', async (route) => {
    const url = route.request().url()
    if (url.includes('/stream') || url.includes('/filters')) {
      await new Promise((resolve) => setTimeout(resolve, 350))
    }
    await route.continue()
  })
  await race.goto('/?dashboard=sales')
  await race.go({ kind: 'data' })
  await race.go({ kind: 'dashboard', id: 'sales' })
  await race.go({ kind: 'connectors' })
  await race.go({ kind: 'dashboard', id: 'sales' })
  await race.settled()
  race.assertNoErrors()
  const raceLayout = await race.audit()
  if (raceLayout.violations.length > 0) {
    throw new Error(`Rapid view switching left layout violations: ${JSON.stringify(raceLayout.violations)}`)
  }

  return { retryVisible, raceControlsChecked: raceLayout.controlsChecked }
})
