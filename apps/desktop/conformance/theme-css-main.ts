import { readFileSync } from 'node:fs'
import { app, BrowserWindow } from 'electron'

const {
  ETLO_TEST_PAGE_URL: pageUrl,
  ETLO_TEST_PROBES: probesFile,
  ETLO_TEST_USER_DATA: userData,
} = process.env

interface Probe {
  name: string
  css: string
  raw?: boolean
}

interface Drawn {
  name: string
  kept: string
  requests: string[]
}

const WINDOW_CONCURRENCY = 6

const settle = () => new Promise((resolve) => setTimeout(resolve, 500))

const DRAW = (probe: Probe) => `(async () => {
  const css = ${JSON.stringify(probe.css)}
  let kept
  if (${probe.raw === true}) {
    const style = document.createElement('style')
    style.textContent = css
    document.head.append(style)
    kept = css
  } else {
    kept = window.drawProbe(css)
  }
  for (const element of document.querySelectorAll('.probe, .probe *')) getComputedStyle(element).backgroundImage
  await document.fonts.ready
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  return kept
})()`

async function runWorker(
  workerId: number,
  probes: readonly Probe[],
  nextIndex: () => number,
  results: Drawn[],
  allowed: Set<string>,
  url: string,
) {
  const window = new BrowserWindow({
    show: false,
    width: 800,
    height: 600,
    paintWhenInitiallyHidden: true,
    webPreferences: { partition: `theme-css-probe-${workerId}` },
  })
  let requests: string[] = []
  window.webContents.session.webRequest.onBeforeRequest((details, answer) => {
    if (allowed.has(details.url)) return answer({})
    requests.push(details.url)
    answer({ cancel: true })
  })
  try {
    await window.loadURL(url)
    for (;;) {
      const index = nextIndex()
      const probe = probes[index]
      if (!probe) break
      requests = []
      const kept = (await window.webContents.executeJavaScript(DRAW(probe)).catch((error: unknown) => {
        throw new Error(`The probe ${probe.name} didn't draw: ${String(error)}`)
      })) as string
      await settle()
      results[index] = { name: probe.name, kept, requests }
      await window.webContents.executeJavaScript('window.drawProbe(undefined)')
    }
  } finally {
    window.destroy()
  }
}

async function run() {
  if (!pageUrl || !probesFile || !userData) {
    throw new Error('theme-css-main needs ETLO_TEST_PAGE_URL, ETLO_TEST_PROBES and ETLO_TEST_USER_DATA')
  }
  const probes = JSON.parse(readFileSync(probesFile, 'utf8')) as Probe[]
  app.setPath('userData', userData)
  await app.whenReady()
  app.dock?.hide()
  const allowed = new Set([pageUrl, new URL('page.js', pageUrl).href])
  const results = Array.from<Drawn>({ length: probes.length })
  let cursor = 0
  const workers = Math.min(WINDOW_CONCURRENCY, probes.length)
  await Promise.all(
    Array.from({ length: workers }, (_, id) =>
      runWorker(id, probes, () => cursor++, results, allowed, pageUrl),
    ),
  )
  console.log(`THEME_CSS ${JSON.stringify(results)}`)
}

run().then(
  () => app.exit(0),
  (error: unknown) => {
    console.error(error)
    app.exit(1)
  },
)
