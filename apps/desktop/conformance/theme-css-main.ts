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

async function run() {
  if (!pageUrl || !probesFile || !userData) {
    throw new Error('theme-css-main needs ETLO_TEST_PAGE_URL, ETLO_TEST_PROBES and ETLO_TEST_USER_DATA')
  }
  const probes = JSON.parse(readFileSync(probesFile, 'utf8')) as Probe[]
  app.setPath('userData', userData)
  await app.whenReady()
  app.dock?.hide()
  const window = new BrowserWindow({ show: false, width: 800, height: 600, paintWhenInitiallyHidden: true })
  const allowed = new Set([pageUrl, new URL('page.js', pageUrl).href])
  let requests: string[] = []
  window.webContents.session.webRequest.onBeforeRequest((details, answer) => {
    if (allowed.has(details.url)) return answer({})
    requests.push(details.url)
    answer({ cancel: true })
  })
  await window.loadURL(pageUrl)
  const drawn: Drawn[] = []
  for (const probe of probes) {
    requests = []
    const kept = (await window.webContents.executeJavaScript(DRAW(probe)).catch((error: unknown) => {
      throw new Error(`The probe ${probe.name} didn't draw: ${String(error)}`)
    })) as string
    await settle()
    drawn.push({ name: probe.name, kept, requests })
    await window.webContents.executeJavaScript('window.drawProbe(undefined)')
  }
  console.log(`THEME_CSS ${JSON.stringify(drawn)}`)
}

run().then(
  () => app.exit(0),
  (error: unknown) => {
    console.error(error)
    app.exit(1)
  },
)
