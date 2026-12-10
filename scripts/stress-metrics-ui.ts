import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { chromium, type Browser, type Page } from 'playwright-core'
import {
  DEFAULT_100X_SCALE,
  seedStressWorkspace,
  type SeedScale,
} from '../packages/engine/scripts/stress-metrics/seed'
import { summarizeLatencies } from '../packages/engine/scripts/stress-metrics/stats'
import { Engine } from '../packages/engine/src/engine'
import { SyncLine } from '../packages/engine/src/sync/sync-line'
import { memorySecrets } from '../packages/engine/src/testing/memory-secrets'
import { startIsolatedBrowserServer } from './dev-isolated'
import { launchChromeProcess } from './proof/chrome'
import {
  BrowserTelemetryHarness,
  TELEMETRY_INIT_SCRIPT,
  type ScenarioTelemetry,
} from './stress-metrics-ui-telemetry'

function parseCli() {
  const { values } = parseArgs({
    options: {
      rows: { type: 'string', default: '2000000' },
      metrics: { type: 'string', default: '204' },
      widgets: { type: 'string', default: '28' },
      out: { type: 'string' },
      keep: { type: 'boolean', default: false },
    },
  })
  const eventRows = Number(values.rows)
  const ratio = eventRows / DEFAULT_100X_SCALE.eventRows
  const scale: SeedScale = {
    eventRows,
    spendRows: Math.max(20_000, Math.round(DEFAULT_100X_SCALE.spendRows * ratio)),
    snapshotRows: Math.max(20_000, Math.round(DEFAULT_100X_SCALE.snapshotRows * ratio)),
    extraModels: DEFAULT_100X_SCALE.extraModels,
    targetMetrics: Number(values.metrics),
    denseWidgets: Number(values.widgets),
    extraDashboards: DEFAULT_100X_SCALE.extraDashboards,
  }
  return { scale, out: values.out, keep: values.keep }
}

async function withFreshPage<T>(
  browser: Browser,
  consoleErrors: string[],
  pageErrors: string[],
  work: (page: Page, harness: BrowserTelemetryHarness) => Promise<T>,
): Promise<T> {
  const context = await browser.newContext({
    viewport: { width: 1600, height: 1000 },
    colorScheme: 'dark',
  })
  await context.addInitScript(TELEMETRY_INIT_SCRIPT)
  const page = await context.newPage()
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('pageerror', (err) => pageErrors.push(err.message))
  const cdp = await context.newCDPSession(page)
  const harness = new BrowserTelemetryHarness(page, cdp)
  await harness.init()
  try {
    return await work(page, harness)
  } finally {
    await context.close()
  }
}

async function waitForRafSettled(page: Page, frames = 3): Promise<void> {
  await page.evaluate(`new Promise((resolve) => {
    let left = ${frames};
    const step = () => {
      left -= 1;
      if (left <= 0) resolve();
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  })`)
}

async function measureMetricsCatalogScenarios(
  page: Page,
  webUrl: string,
  harness: BrowserTelemetryHarness,
): Promise<ScenarioTelemetry[]> {
  const results: ScenarioTelemetry[] = []

  const beforeLoad = await harness.resetCounters()
  const loadStart = performance.now()
  await page.goto(`${webUrl}/?view=data`, { waitUntil: 'domcontentloaded' })
  await page.getByLabel('Search metrics').waitFor({ state: 'visible', timeout: 30_000 })
  await page
    .getByRole('button', { name: 'Explore Net Revenue', exact: true })
    .waitFor({ state: 'visible', timeout: 30_000 })
  await waitForRafSettled(page)
  const rowCount = await page.locator('button[aria-label^="Explore "]').count()
  results.push(
    await harness.finishScenario(
      'UI-1a: Data -> Metrics catalog initial render (204 metrics)',
      loadStart,
      beforeLoad,
      undefined,
      {
        renderedMetricRows: rowCount,
      },
    ),
  )

  const beforeChip = await harness.resetCounters()
  const chipStart = performance.now()
  await page.getByRole('button', { name: /^Efficiency \(/ }).click()
  await waitForRafSettled(page)
  const filteredRows = await page.locator('button[aria-label^="Explore "]').count()
  await page.getByRole('button', { name: /^All \(/ }).click()
  await waitForRafSettled(page)
  const allRowsAfter = await page.locator('button[aria-label^="Explore "]').count()
  results.push(
    await harness.finishScenario(
      'UI-1b: Metrics catalog category chip filter (All -> Efficiency -> All)',
      chipStart,
      beforeChip,
      undefined,
      { filteredRows, allRowsAfter },
    ),
  )

  const beforeSearch = await harness.resetCounters()
  const searchInput = page.getByLabel('Search metrics')
  await searchInput.click()
  const keystrokeMs: number[] = []
  const searchStart = performance.now()
  await harness.startFrameSampler()
  for (const ch of 'revenue') {
    const k0 = performance.now()
    await page.keyboard.type(ch)
    await waitForRafSettled(page, 1)
    keystrokeMs.push(performance.now() - k0)
  }
  const searchFrames = await harness.stopFrameSampler()
  const matchedRows = await page.locator('button[aria-label^="Explore "]').count()
  await page.getByLabel('Clear search').click()
  await waitForRafSettled(page)
  results.push(
    await harness.finishScenario(
      'UI-1c: Metrics catalog search typing ("revenue", 7 keystrokes)',
      searchStart,
      beforeSearch,
      searchFrames,
      { keystrokeLatency: summarizeLatencies(keystrokeMs), matchedRows },
    ),
  )

  return results
}

async function measureProjectContextScenario(
  page: Page,
  harness: BrowserTelemetryHarness,
): Promise<ScenarioTelemetry[]> {
  const results: ScenarioTelemetry[] = []
  const editButton = page.getByRole('button', { name: 'Edit', exact: true })
  await editButton.scrollIntoViewIfNeeded()
  await editButton.waitFor({ state: 'visible', timeout: 15_000 })

  const beforeEdit = await harness.resetCounters()
  const editStart = performance.now()
  await editButton.click()
  const textarea = page.getByLabel('Project context')
  await textarea.waitFor({ state: 'visible', timeout: 10_000 })
  await textarea.click()
  await page.keyboard.press('End')
  const typeSamples: number[] = []
  for (const ch of ' #stress!') {
    const t0 = performance.now()
    await page.keyboard.type(ch)
    await waitForRafSettled(page, 1)
    typeSamples.push(performance.now() - t0)
  }
  const saveButton = page.getByRole('button', { name: 'Save', exact: true })
  const saveStart = performance.now()
  await saveButton.click()
  await editButton.waitFor({ state: 'visible', timeout: 15_000 })
  const saveRoundTripMs = Math.round((performance.now() - saveStart) * 100) / 100
  await waitForRafSettled(page)

  results.push(
    await harness.finishScenario(
      'UI-2: Project context 8KB editor (open + 9 keystrokes + save commit)',
      editStart,
      beforeEdit,
      undefined,
      { keystrokeLatency: summarizeLatencies(typeSamples), saveRoundTripMs },
    ),
  )
  return results
}

async function measureDenseDashboardScenarios(
  page: Page,
  webUrl: string,
  harness: BrowserTelemetryHarness,
): Promise<ScenarioTelemetry[]> {
  const results: ScenarioTelemetry[] = []

  const beforeDash = await harness.resetCounters()
  const dashStart = performance.now()
  await page.goto(`${webUrl}/?dashboard=exec_dense`, { waitUntil: 'domcontentloaded' })
  await harness.startFrameSampler()
  await page.locator('[data-metric-info]').first().waitFor({ state: 'visible', timeout: 30_000 })
  await page.waitForFunction(`document.querySelectorAll('[data-metric-info]').length >= 20`, undefined, {
    timeout: 30_000,
  })
  await waitForRafSettled(page, 5)
  const dashFrames = await harness.stopFrameSampler()
  const metricInfoButtons = await page.locator('[data-metric-info]').count()
  results.push(
    await harness.finishScenario(
      'UI-3a: Dense metric dashboard initial render & streaming (28 widgets)',
      dashStart,
      beforeDash,
      dashFrames,
      { renderedMetricInfoButtons: metricInfoButtons },
    ),
  )

  const beforeScroll = await harness.resetCounters()
  const scrollStart = performance.now()
  await harness.startFrameSampler()
  await page.evaluate(`(async () => {
    const scroller =
      document.querySelector('[data-slot="workspace-scroll"]') ??
      document.querySelector('main') ??
      document.scrollingElement;
    if (!scroller) return;
    const maxScroll = Math.max(1200, scroller.scrollHeight);
    for (let y = 0; y <= maxScroll; y += 220) {
      scroller.scrollTop = y;
      await new Promise((r) => requestAnimationFrame(r));
    }
    scroller.scrollTop = 0;
  })()`)
  await waitForRafSettled(page, 3)
  const scrollFrames = await harness.stopFrameSampler()
  results.push(
    await harness.finishScenario(
      'UI-3b: Dense dashboard scroll responsiveness across 28 metric widgets',
      scrollStart,
      beforeScroll,
      scrollFrames,
    ),
  )

  const popTrigger = page
    .locator('button[aria-label="Metric info for North Star Efficiency Index (D4)"]')
    .last()
  await popTrigger.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await waitForRafSettled(page, 2)
  const beforePopover = await harness.resetCounters()
  const popStart = performance.now()
  await popTrigger.click()
  await page.getByText('Compiled SQL').waitFor({ state: 'visible', timeout: 10_000 })
  await waitForRafSettled(page, 2)
  await page.keyboard.press('Escape')
  await waitForRafSettled(page, 2)
  results.push(
    await harness.finishScenario(
      'UI-3c: MetricInfoPopover open + Shiki SQL highlight on D4 derived widget',
      popStart,
      beforePopover,
    ),
  )

  const regionBtn = page.getByRole('button', { name: /Region/ }).first()
  if (await regionBtn.isVisible()) {
    const beforeFilter = await harness.resetCounters()
    const filterStart = performance.now()
    await harness.startFrameSampler()
    await regionBtn.click()
    const naOption = page.getByRole('option', { name: 'NA', exact: true }).first()
    const naCheck = page.getByText('NA', { exact: true }).first()
    if (await naOption.isVisible().catch(() => false)) await naOption.click()
    else await naCheck.click()
    await page.keyboard.press('Escape')
    await page
      .waitForResponse((res) => res.url().includes('/api/dashboards/exec_dense/stream'), {
        timeout: 20_000,
      })
      .catch(() => {})
    await waitForRafSettled(page, 6)
    const filterFrames = await harness.stopFrameSampler()
    results.push(
      await harness.finishScenario(
        'UI-3d: Dense dashboard filter change round-trip (Region = NA across 28 widgets)',
        filterStart,
        beforeFilter,
        filterFrames,
      ),
    )
  }

  return results
}

async function measureExploreScenarios(
  browser: Browser,
  webUrl: string,
  consoleErrors: string[],
  pageErrors: string[],
): Promise<ScenarioTelemetry[]> {
  const results: ScenarioTelemetry[] = []

  results.push(
    await withFreshPage(browser, consoleErrors, pageErrors, async (page, harness) => {
      const beforeOpen = await harness.resetCounters()
      const openStart = performance.now()
      await page.goto(`${webUrl}/?metric=d4_north_star_index`, { waitUntil: 'domcontentloaded' })
      await harness.startFrameSampler()
      await page.locator('[data-slot="explore-view"]').waitFor({ state: 'visible', timeout: 30_000 })
      await page.getByRole('heading', { name: 'North Star Efficiency Index (D4)' }).waitFor({
        state: 'visible',
        timeout: 30_000,
      })
      await waitForRafSettled(page, 5)
      const openFrames = await harness.stopFrameSampler()
      return harness.finishScenario(
        'UI-4a: Explore view direct open on D4 derived metric (waterfall check)',
        openStart,
        beforeOpen,
        openFrames,
      )
    }),
  )

  results.push(
    await withFreshPage(browser, consoleErrors, pageErrors, async (page, harness) => {
      const beforeHighCard = await harness.resetCounters()
      const hcStart = performance.now()
      const hcParams = new URLSearchParams({
        metric: 'roas',
        'explore.breakdown': JSON.stringify('account_id'),
      })
      await page.goto(`${webUrl}/?${hcParams.toString()}`, { waitUntil: 'domcontentloaded' })
      await page.locator('[data-slot="explore-view"]').waitFor({ state: 'visible', timeout: 30_000 })
      await page.getByText('Other').first().waitFor({ state: 'visible', timeout: 30_000 })
      await waitForRafSettled(page, 5)
      return harness.finishScenario(
        'UI-4b: Explore view high-cardinality breakdown (ROAS by account_id 50k -> top-5 + Other)',
        hcStart,
        beforeHighCard,
      )
    }),
  )

  results.push(
    await withFreshPage(browser, consoleErrors, pageErrors, async (page, harness) => {
      const beforeNarrow = await harness.resetCounters()
      const narrowStart = performance.now()
      const narrowParams = new URLSearchParams({
        metric: 'd4_north_star_index',
        'explore.narrowings': JSON.stringify([['region', 'NA']]),
        'explore.compare': 'previous',
      })
      await page.goto(`${webUrl}/?${narrowParams.toString()}`, { waitUntil: 'domcontentloaded' })
      await page.locator('[data-slot="explore-view"]').waitFor({ state: 'visible', timeout: 30_000 })
      await page
        .waitForFunction(`(document.body.textContent ?? '').includes('Previous')`, undefined, {
          timeout: 15_000,
        })
        .catch(() => {})
      await waitForRafSettled(page, 6)
      return harness.finishScenario(
        'UI-4c: Explore view D4 derived + narrowing (region=NA) + comparison (probe waterfall)',
        narrowStart,
        beforeNarrow,
      )
    }),
  )

  results.push(
    await withFreshPage(browser, consoleErrors, pageErrors, async (page, harness) => {
      const beforeRows = await harness.resetCounters()
      const rowsStart = performance.now()
      const rowsParams = new URLSearchParams({
        metric: 'd4_north_star_index',
        'explore.point': JSON.stringify({ x: '2026-11-01' }),
      })
      await page.goto(`${webUrl}/?${rowsParams.toString()}`, { waitUntil: 'domcontentloaded' })
      await page.locator('[data-slot="explore-view"]').waitFor({ state: 'visible', timeout: 30_000 })
      await page.locator('[data-slot="rows-behind"]').waitFor({ state: 'visible', timeout: 30_000 })
      const tabs = page.locator('[aria-label="Metric legs"] [role="tab"]')
      await tabs.first().waitFor({ state: 'visible', timeout: 30_000 })
      await waitForRafSettled(page, 5)
      const legTabCount = await tabs.count()
      const tabSwitchSamples: number[] = []
      for (let i = 1; i < Math.min(legTabCount, 4); i++) {
        const t0 = performance.now()
        await tabs.nth(i).click()
        await waitForRafSettled(page, 2)
        tabSwitchSamples.push(performance.now() - t0)
      }
      const nextPageBtn = page.getByRole('button', { name: /Next/i }).first()
      let paginationMs = 0
      if (await nextPageBtn.isVisible().catch(() => false)) {
        const p0 = performance.now()
        await nextPageBtn.click()
        await waitForRafSettled(page, 3)
        paginationMs = Math.round((performance.now() - p0) * 100) / 100
      }
      return harness.finishScenario(
        'UI-4d: Explore per-leg Rows behind open + tab switches + pagination (D4 7 legs)',
        rowsStart,
        beforeRows,
        undefined,
        { legTabCount, tabSwitchLatency: summarizeLatencies(tabSwitchSamples), paginationMs },
      )
    }),
  )

  return results
}

async function measureChatTurnScenario(
  page: Page,
  webUrl: string,
  harness: BrowserTelemetryHarness,
): Promise<ScenarioTelemetry[]> {
  const results: ScenarioTelemetry[] = []
  const beforeChat = await harness.resetCounters()
  const chatStart = performance.now()
  await page.goto(`${webUrl}/?view=chat`, { waitUntil: 'domcontentloaded' })
  await harness.startFrameSampler()
  const promptBox = page.locator('textarea').first()
  await promptBox.waitFor({ state: 'visible', timeout: 20_000 })
  await promptBox.fill('Summarize net revenue and ROAS across regions using context.md rules')
  await page.keyboard.press('Enter')
  await page.waitForTimeout(2_000)
  await waitForRafSettled(page, 4)
  const chatFrames = await harness.stopFrameSampler()
  results.push(
    await harness.finishScenario(
      'UI-5: Chat turn streaming against 204-metric + 8KB context.md workspace',
      chatStart,
      beforeChat,
      chatFrames,
    ),
  )
  return results
}

async function main() {
  const { scale, out, keep } = parseCli()
  const root = await mkdtemp(join(tmpdir(), 'etlo-stress-ui-'))
  console.error(
    `[stress-ui] Seeding workspace at ${root} (events=${scale.eventRows.toLocaleString()}, models=${scale.extraModels + 4}, metrics=${scale.targetMetrics}, denseWidgets=${scale.denseWidgets})...`,
  )
  const seeded = await seedStressWorkspace(root, scale)

  const buildEngine = await Engine.open({
    root,
    connectors: [],
    secrets: memorySecrets(),
    syncLineOfTheProcess: new SyncLine(4),
  })
  try {
    await buildEngine.refresh()
  } finally {
    await buildEngine.close()
  }

  console.error('[stress-ui] Starting isolated browser server (engine + Vite + mock-agent)...')
  const server = await startIsolatedBrowserServer({
    workspace: root,
    modes: { mockAgent: true, fakeSignIns: false, auth: false },
    privateNetwork: false,
    watch: false,
    quietVite: true,
  })
  const chrome = await launchChromeProcess()
  const consoleErrors: string[] = []
  const pageErrors: string[] = []
  const scenarios: ScenarioTelemetry[] = []

  try {
    const browser = await chromium.connectOverCDP(chrome.wsUrl)
    try {
      await withFreshPage(browser, consoleErrors, pageErrors, async (page, harness) => {
        console.error('[stress-ui] Running UI-1 Metrics catalog scenarios...')
        scenarios.push(...(await measureMetricsCatalogScenarios(page, server.webUrl, harness)))

        console.error('[stress-ui] Running UI-2 8KB context.md editor scenario...')
        scenarios.push(...(await measureProjectContextScenario(page, harness)))
      })

      await withFreshPage(browser, consoleErrors, pageErrors, async (page, harness) => {
        console.error('[stress-ui] Running UI-3 28-widget dense dashboard scenarios...')
        scenarios.push(...(await measureDenseDashboardScenarios(page, server.webUrl, harness)))
      })

      console.error('[stress-ui] Running UI-4 Explore & per-leg Rows behind scenarios...')
      scenarios.push(...(await measureExploreScenarios(browser, server.webUrl, consoleErrors, pageErrors)))

      await withFreshPage(browser, consoleErrors, pageErrors, async (page, harness) => {
        console.error('[stress-ui] Running UI-5 Chat streaming scenario...')
        scenarios.push(...(await measureChatTurnScenario(page, server.webUrl, harness)))
      })
    } finally {
      await browser.close()
    }
  } finally {
    await chrome.close()
    await server.close()
    if (!keep) await rm(root, { recursive: true, force: true })
  }

  const report = {
    timestamp: new Date().toISOString(),
    seeded,
    scenarios,
    consoleErrors,
    pageErrors,
  }
  const json = `${JSON.stringify(report, null, 2)}\n`
  if (out) {
    const outPath = resolve(out)
    await mkdir(dirname(outPath), { recursive: true })
    await writeFile(outPath, json, 'utf8')
    console.error(`[stress-ui] Wrote JSON report to ${outPath}`)
  }
  console.log(json)
}

await main()
