import { app, BrowserWindow, type WebContents } from 'electron'
import type { ThemesState } from '../shared/theme-choices'
import { RemoteViews } from '../electron/remote-view'
import { remoteLook } from '../electron/remote-theme'

const { ETLO_TEST_ENGINE_URL: url, ETLO_TEST_USER_DATA: userData } = process.env

let dark = false
const state: ThemesState = {
  themes: [],
  unreadable: [],
  imageStamps: {},
  choices: { appearance: 'system', light: 'clay', dark: undefined, themeCss: true },
}

const READ_PAGE = `(() => {
  const root = document.documentElement
  const body = getComputedStyle(document.body)
  return {
    sidebar: getComputedStyle(root).getPropertyValue('--sidebar').trim(),
    darkClass: root.classList.contains('dark'),
    colorScheme: getComputedStyle(root).colorScheme,
    background: body.backgroundColor,
    text: body.color,
    reach: {
      etlo: typeof window.etlo,
      require: typeof window.require,
      process: typeof window.process,
      ipcRenderer: typeof window.ipcRenderer,
      electron: typeof window.electron,
      shellWorld: typeof window.etloShellAppearance,
    },
  }
})()`

const settle = () => new Promise((resolve) => setTimeout(resolve, 400))

async function read(contents: WebContents) {
  await settle()
  return contents.executeJavaScript(READ_PAGE)
}

async function run() {
  if (!url || !userData) {
    throw new Error('remote-view-main needs ETLO_TEST_ENGINE_URL and ETLO_TEST_USER_DATA')
  }
  app.setPath('userData', userData)
  await app.whenReady()
  app.dock?.hide()
  const window = new BrowserWindow({ show: false, width: 800, height: 600 })
  const remotes = new RemoteViews({ onChange: () => {}, look: () => remoteLook(state, { dark }) })
  await remotes.show(window, url, '#000000')
  const contents = remotes.visibleContents(window)

  const light = await read(contents)
  dark = true
  remotes.repaint()
  const turnedDark = await read(contents)
  const loaded = new Promise<void>((resolve) => contents.once('did-finish-load', () => resolve()))
  contents.reload()
  await loaded
  const reloaded = await read(contents)
  const preloads = contents.session.getPreloadScripts().length

  console.log(`REMOTE_VIEW ${JSON.stringify({ light, turnedDark, reloaded, preloads })}`)
}

run().then(
  () => app.exit(0),
  (error: unknown) => {
    console.error(error)
    app.exit(1)
  },
)
