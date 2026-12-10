import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, session, shell } from 'electron'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DEFAULT_CHOICES, themesOf, type ThemesState } from '../shared/theme-choices'
import { appWindowAppearance, paintAppWindows, themeMenu, windowBackground } from './appearance'
import { ConnectionStore, normalizeConnectionUrl } from './connections'
import { Discovery, type DiscoveredEngine } from './discovery'
import { EngineHost } from './engine-host'
import { EngineLog } from './engine-log'
import { ElectronBrowserHost } from './browser-host'
import { HostLink } from './host-link'
import { clearHttpCacheOnce, remotePartitions } from './http-cache'
import { buildAppMenu } from './menu'
import { RemoteViews } from './remote-view'
import { sharingRequest } from './share-modes'
import type { EngineInfo } from './sidecar'
import { tailscaleStatus } from './tailscale'
import { chooseThemeImport, exportTheme } from './theme-dialogs'
import { ThemeStore } from './theme-store'
import { remoteLook } from './remote-theme'
import { setupUpdates } from './updater'

const here = dirname(fileURLToPath(import.meta.url))
const devServerUrl = process.env.VITE_DEV_SERVER_URL

// Chromium: these switches open the app's pages, and the engine token with them, to whatever connects. The
// fuses (scripts/package.ts) turn off Node's --inspect, but not these.
const DEBUGGING_SWITCHES = ['remote-debugging-port', 'remote-debugging-pipe']

function refusedLaunch(): number | undefined {
  if (!app.isPackaged) return undefined
  const debugging = DEBUGGING_SWITCHES.find((name) => app.commandLine.hasSwitch(name))
  if (debugging) {
    console.error(`Etlo does not start with --${debugging}.`)
    return 1
  }
  return app.requestSingleInstanceLock() ? undefined : 0
}

const exitCode = refusedLaunch()
const launching = exitCode === undefined
if (!launching) app.exit(exitCode)

const devUserData = app.isPackaged ? undefined : process.env.ETLO_USER_DATA
if (devUserData) app.setPath('userData', devUserData)

const workspacePath = () => process.env.ETLO_WORKSPACE ?? userDataPath('workspace')

const userDataPath = (name: string) => join(app.getPath('userData'), name)
const logsPath = () => userDataPath('logs')
const connectionsFile = () => userDataPath('connections.json')
const sharingFile = () => userDataPath('sharing.json')
const localMcpServerFile = () => userDataPath('mcp-server.json')
const engineLimitsFile = () => userDataPath('engine-limits.json')
const httpCacheMarker = () => userDataPath('http-cache-cleared')

let themeStore: ThemeStore | undefined
let themesKept: ThemesState = { themes: [], unreadable: [], choices: DEFAULT_CHOICES, imageStamps: {} }

function loadThemes(): ThemeStore {
  const store = new ThemeStore(app.getPath('userData'))
  themeStore = store
  themesKept = store.state()
  nativeTheme.themeSource = themesKept.choices.appearance
  return store
}

const windowColorNow = () =>
  windowBackground(
    themesKept.choices,
    themesOf(themesKept),
    nativeTheme.shouldUseDarkColors,
    themesKept.unreadable,
  )

function paintWindows() {
  const frame = windowColorNow()
  paintAppWindows(frame, appWindows, remotes, appWindowAppearance(frame).backgroundColor)
}

const remoteLookNow = () =>
  remoteLook(themesKept, {
    dark: nativeTheme.shouldUseDarkColors,
    moreContrast: nativeTheme.shouldUseHighContrastColors,
  })

function announceThemes() {
  if (!themeStore) return
  const next = themeStore.state()
  if (JSON.stringify(next) === JSON.stringify(themesKept)) return
  const cssSwitched = next.choices.themeCss !== themesKept.choices.themeCss
  themesKept = next
  nativeTheme.themeSource = next.choices.appearance
  if (cssSwitched) installMenu()
  // Electron: nativeTheme's updated fires for the system's appearance and contrast, not for a change of theme.
  paintWindows()
  for (const window of appWindows) window.webContents.send('etlo:themes-changed', next)
}

function changeThemes<T>(change: (store: ThemeStore) => T): T {
  if (!themeStore) throw new Error('Themes are not loaded yet.')
  const done = change(themeStore)
  announceThemes()
  return done
}

function setThemeChoices(sent: unknown) {
  try {
    changeThemes((store) => store.setChoices(sent))
  } catch (error) {
    console.error('Failed to save the appearance and themes:', error)
  }
}

let cachedUserName: Promise<string> | undefined

function userName(): Promise<string> {
  return (cachedUserName ??=
    process.platform !== 'darwin'
      ? Promise.resolve(userInfo().username)
      : new Promise((resolve) =>
          execFile('id', ['-F'], { timeout: 2_000 }, (error, stdout) =>
            resolve((!error && stdout.trim()) || userInfo().username),
          ),
        ))
}

// Electron: the Bun sidecar can't read into app.asar, so packaged builds carry the UI in Resources/ui.
function uiPath() {
  const dir = app.isPackaged ? join(process.resourcesPath, 'ui') : join(here, '../dist')
  return existsSync(join(dir, 'index.html')) ? dir : undefined
}

// Electron: openPath never rejects; it resolves with what went wrong, or with nothing.
async function openLogsFolder() {
  const error = await shell.openPath(logsPath())
  if (error) {
    dialog.showErrorBox('Could not open the logs folder', `Open it yourself: ${logsPath()}\n\n${error}`)
  }
}

const DISCONNECT_ITEM = 'disconnect-remote'
const THEME_MENU_ITEMS = ['theme-css', 'stock-look']

function updateDisconnectItem() {
  const item = Menu.getApplicationMenu()?.getMenuItemById(DISCONNECT_ITEM)
  if (!item) return
  const window = BrowserWindow.getFocusedWindow()
  item.enabled = window ? remotes.showing(window) : false
}

const remotes = new RemoteViews({ onChange: updateDisconnectItem, look: remoteLookNow })

function visibleContents(window: Electron.BaseWindow | undefined) {
  if (!(window instanceof BrowserWindow)) return undefined
  return remotes.visibleContents(window)
}

function installMenu() {
  Menu.setApplicationMenu(
    buildAppMenu({
      disconnectItemId: DISCONNECT_ITEM,
      themeMenuItemIds: THEME_MENU_ITEMS,
      disconnectRemote: (window) => remotes.hide(window),
      visibleContents,
      themeMenuEntries: () => themeMenu(themesKept.choices),
      setThemeChoices,
      openLogsFolder: () => void openLogsFolder(),
    }),
  )
  updateDisconnectItem()
}

const indexHtml = join(here, '../dist/index.html')

function isAppUrl(url: string) {
  if (devServerUrl) {
    return (
      URL.canParse(url) && URL.canParse(devServerUrl) && new URL(url).origin === new URL(devServerUrl).origin
    )
  }
  return url.split(/[?#]/)[0] === pathToFileURL(indexHtml).href
}

async function chooseFile(window: BrowserWindow | null) {
  const options: Electron.OpenDialogOptions = {
    properties: ['openFile'],
    filters: [
      { name: 'CSV files', extensions: ['csv', 'tsv', 'txt'] },
      { name: 'All files', extensions: ['*'] },
    ],
  }
  const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
  return result.canceled ? null : (result.filePaths[0] ?? null)
}

const appWindows = new Set<BrowserWindow>()

function createWindow() {
  const window = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: 'Etlo',
    ...appWindowAppearance(windowColorNow()),
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 18 },
    webPreferences: {
      preload: join(here, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  })
  appWindows.add(window)
  window.on('closed', () => appWindows.delete(window))

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event, url) => {
    if (isAppUrl(url)) return
    event.preventDefault()
    if (url.startsWith('https://')) void shell.openExternal(url)
  })

  if (devServerUrl) void window.loadURL(devServerUrl)
  else void window.loadFile(indexHtml)
}

function announceEngine(engine: EngineInfo) {
  for (const window of appWindows) window.webContents.send('etlo:engine-changed', engine)
}

function announceDiscovered(engines: DiscoveredEngine[]) {
  for (const window of appWindows) window.webContents.send('etlo:discovery-changed', engines)
}

let engineHost: EngineHost | undefined
let discovery: Discovery | undefined
let link: HostLink | undefined

function showForSecondLaunch() {
  const [window] = appWindows
  if (!window) {
    createWindow()
    return
  }
  if (window.isMinimized()) window.restore()
  window.focus()
}

// Electron: second-instance comes only once ready has been, so the handler may open a window.
if (launching) app.on('second-instance', showForSecondLaunch)

void app.whenReady().then(() => {
  if (!launching) return
  const themes = loadThemes()
  const log = new EngineLog({ dir: logsPath(), echo: !app.isPackaged })
  const found = (discovery = new Discovery({ version: app.getVersion(), log }))
  found.onChanged(announceDiscovered)
  const host = (engineHost = new EngineHost({
    log,
    discovery: found,
    workspace: workspacePath(),
    ui: uiPath(),
    dev: Boolean(devServerUrl),
    sharingFile: sharingFile(),
    localMcpServerFile: localMcpServerFile(),
    engineLimitsFile: engineLimitsFile(),
    activeWindow: () => appWindows.values().next().value,
    openLogsFolder,
  }))
  link = new HostLink({
    host: new ElectronBrowserHost(),
    engines: host.sidecar,
    log: (level, message) => log.note(level, message),
  })
  host.start().catch((error: Error) => log.note('error', `Failed to start engine: ${error.message}`))
  host.sidecar.onChange(announceEngine)
  const connections = new ConnectionStore(connectionsFile())
  const sender = (event: Electron.IpcMainInvokeEvent) => BrowserWindow.fromWebContents(event.sender)

  ipcMain.handle('etlo:engine', () => host.sidecar.engine)
  ipcMain.handle('etlo:themes-state', () => themesKept)
  ipcMain.handle('etlo:themes-save', (_event, theme: unknown, images: unknown) =>
    changeThemes((store) => store.save(theme, images)),
  )
  ipcMain.handle('etlo:themes-keep', (_event, theme: unknown) => changeThemes((store) => store.keep(theme)))
  ipcMain.handle('etlo:themes-undo-keep', (_event, receipt: unknown) =>
    changeThemes((store) => store.undoKeep(receipt)),
  )
  ipcMain.handle('etlo:themes-image', (_event, id: unknown, appearance: unknown) =>
    themes.image(id, appearance),
  )
  ipcMain.handle('etlo:themes-duplicate', (_event, id: unknown) =>
    changeThemes((store) => store.duplicate(id)),
  )
  ipcMain.handle('etlo:themes-delete', (_event, folder: unknown) =>
    changeThemes((store) => store.delete(folder)),
  )
  ipcMain.handle('etlo:themes-open-folder', async (_event, folder: unknown) => {
    // Electron: openPath never rejects; it resolves with what went wrong, or with nothing.
    const error = await shell.openPath(themes.folderOf(folder))
    if (error) throw new Error(error)
  })
  ipcMain.handle('etlo:themes-export', (event, id: unknown) => exportTheme(themes, sender(event), id))
  ipcMain.handle('etlo:themes-choose-import', (event) => chooseThemeImport(themes, sender(event)))
  ipcMain.handle('etlo:themes-import', (_event, file: unknown, choice: unknown) =>
    changeThemes((store) => store.import(file, choice)),
  )
  ipcMain.on('etlo:themes-set-choices', (_event, choices: unknown) => setThemeChoices(choices))
  ipcMain.handle('etlo:user', async () => ({ name: await userName() }))
  ipcMain.handle('etlo:open-workspace', async () => {
    const error = await shell.openPath(workspacePath())
    if (error) throw new Error(error)
  })
  ipcMain.handle('etlo:open-logs', async () => {
    const error = await shell.openPath(logsPath())
    if (error) throw new Error(error)
  })
  ipcMain.on('etlo:about', () => app.showAboutPanel())
  ipcMain.handle('etlo:choose-file', (event) => chooseFile(sender(event)))

  ipcMain.handle('etlo:connections-list', () => connections.list())
  ipcMain.handle('etlo:connections-remove', (_event, url: string) => connections.remove(url))
  ipcMain.handle('etlo:connections-open', async (event, url: string) => {
    const normalized = normalizeConnectionUrl(url)
    const window = sender(event)
    if (!window) {
      throw new Error('The window that asked to connect is gone. Connect again from Settings > Sharing.')
    }
    await remotes.show(window, normalized, windowColorNow())
    connections.add(normalized)
  })
  ipcMain.handle('etlo:tailscale-status', () => tailscaleStatus())
  ipcMain.handle('etlo:discovery-list', () => found.list())
  ipcMain.handle('etlo:sharing-get', () => host.sharing())
  ipcMain.handle('etlo:sharing-set', (_event, request: unknown) => host.setSharing(sharingRequest(request)))
  ipcMain.handle('etlo:local-mcp-server-get', () => host.localMcpServerState())
  ipcMain.handle('etlo:local-mcp-server-set', (_event, enabled: unknown) =>
    host.setLocalMcpServer(enabled === true),
  )
  ipcMain.handle('etlo:engine-limits-get', () => host.engineLimits())
  ipcMain.handle('etlo:engine-limits-set', (_event, request: unknown) => host.setEngineLimits(request))

  nativeTheme.on('updated', paintWindows)

  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })

  themes.watch(announceThemes)
  // Electron: a dev run is the stock Electron binary, with its icon; packaged builds take theirs from the bundle.
  if (!app.isPackaged) app.dock?.setIcon(join(here, '../resources/icon.png'))
  installMenu()
  app.on('browser-window-focus', updateDisconnectItem)
  clearHttpCacheOnce({
    marker: httpCacheMarker(),
    clear: async () => {
      const all = [
        session.defaultSession,
        ...remotePartitions(app.getPath('userData')).map((p) => session.fromPartition(p)),
      ]
      await Promise.all(all.map((s) => s.clearCache()))
    },
  })
    .then(
      (outcome) =>
        outcome === 'cleared' &&
        log.note('info', 'Cleared the HTTP cache kept from before API answers were no-store'),
    )
    .catch((error: Error) => log.note('warn', `Couldn't clear the HTTP cache: ${error.message}`))
  setupUpdates()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('will-quit', () => {
  void discovery?.close()
  link?.close()
  void engineHost?.sidecar.close()
})
