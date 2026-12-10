import { defineProof } from '../../proof'

const CORE_VIEWS = [
  '/?dashboard=sales',
  '/?metric=won_revenue',
  '/?view=data',
  '/?view=connectors',
  '/?view=history',
  '/?view=chat',
] as const

export default defineProof(
  async ({
    page,
    goto,
    settled,
    audit,
    gridlines,
    telemetry,
    resetTelemetry,
    snapshot,
    assertNoErrors,
    newPage,
  }) => {
    const summary: { path: string; controls: number; apiRequests: number; duplicateFetches: number }[] = []

    for (const path of CORE_VIEWS) {
      await resetTelemetry()
      await goto(path)
      const layout = await audit()
      if (layout.violations.length > 0) {
        throw new Error(`Layout violations on ${path}: ${JSON.stringify(layout.violations)}`)
      }
      const grid = await gridlines(`core-${path.replaceAll(/[^a-z0-9]/gi, '_')}`)
      if (grid.report.issues.length > 0) {
        throw new Error(`Gridline issues on ${path}: ${JSON.stringify(grid.report.issues)}`)
      }
      const stats = await telemetry()
      if (stats.duplicateFetches.length > 0) {
        throw new Error(`Duplicate API fetches on ${path}: ${JSON.stringify(stats.duplicateFetches)}`)
      }
      summary.push({
        path,
        controls: layout.controlsChecked,
        apiRequests: stats.apiRequests,
        duplicateFetches: stats.duplicateFetches.length,
      })
    }

    await goto('/?dashboard=sales')
    await page.getByRole('button', { name: 'Next page' }).waitFor({ state: 'visible', timeout: 10_000 })
    const firstSnapshot = await snapshot()

    const peerContext = await newPage({ colorScheme: 'dark' })
    await peerContext.goto('/?dashboard=sales')
    await peerContext.page
      .getByRole('button', { name: 'Next page' })
      .waitFor({ state: 'visible', timeout: 10_000 })
    const peerSnapshot = await peerContext.snapshot()
    if (firstSnapshot.length === 0 || firstSnapshot.length !== peerSnapshot.length) {
      throw new Error(
        `Snapshot component count drifted across identical contexts (${firstSnapshot.length} vs ${peerSnapshot.length})`,
      )
    }
    peerContext.assertNoErrors()

    const narrowLight = await newPage({ width: 1024, height: 768, colorScheme: 'light' })
    await narrowLight.goto('/?dashboard=sales')
    const narrowLayout = await narrowLight.audit()
    if (narrowLayout.violations.length > 0) {
      throw new Error(
        `Narrow light layout violations on /?dashboard=sales: ${JSON.stringify(narrowLayout.violations)}`,
      )
    }

    await goto('/?view=connectors')
    await page.getByRole('button', { name: 'Build a connector' }).click()
    await settled()
    const connectorsChatLayout = await audit()
    if (connectorsChatLayout.violations.length > 0) {
      throw new Error(
        `Connectors floating chat layout violations: ${JSON.stringify(connectorsChatLayout.violations)}`,
      )
    }

    narrowLight.assertNoErrors()
    assertNoErrors()
    return { viewsChecked: summary.length, summary, snapshotComponents: firstSnapshot.length }
  },
)
