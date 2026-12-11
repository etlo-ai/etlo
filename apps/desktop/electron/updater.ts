import { app, BrowserWindow, ipcMain, shell } from 'electron'
import type { AppUpdater } from 'electron-updater'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export type UpdateState =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'up-to-date'; checkedAt: number }
  | { status: 'check-failed'; message: string }
  | { status: 'unavailable' }
  | { status: 'downloading'; version: string; percent: number }
  | { status: 'ready'; version: string }
  | { status: 'failed'; version: string }

export interface UpdateController {
  readonly enabled: boolean
  checkNow: () => Promise<UpdateState>
  installReady: () => boolean
  onStateChange: (listener: (state: UpdateState) => void) => () => void
}

const CHECK_EVERY_MS = 10 * 60 * 1000
const FIRST_CHECK_DELAY_MS = 10_000
// electron-updater: on macOS quitAndInstall has Squirrel quit and install at once when Squirrel holds the update,
// and otherwise waits, emitting nothing, for Squirrel's update-downloaded.
const INSTALL_TIMEOUT_MS = 15_000

let state: UpdateState = { status: 'idle' }
let controller: UpdateController | undefined
let manualCheck = false
let updaterPromise: Promise<AppUpdater> | null = null
const stateListeners = new Set<(state: UpdateState) => void>()

function loadUpdater(): Promise<AppUpdater> {
  updaterPromise ??= import('electron-updater').then(({ autoUpdater }) => {
    autoUpdater.autoDownload = true
    autoUpdater.autoInstallOnAppQuit = true
    autoUpdater.logger = { info() {}, debug() {}, warn: console.warn, error: console.error }

    autoUpdater.on('update-available', ({ version }) => {
      manualCheck = false
      publish({ status: 'downloading', version, percent: 0 })
    })
    autoUpdater.on('update-not-available', () => {
      if (manualCheck || state.status === 'checking') {
        manualCheck = false
        publish({ status: 'up-to-date', checkedAt: Date.now() })
      }
    })
    autoUpdater.on('download-progress', ({ percent }) => {
      if (state.status !== 'downloading') return
      const rounded = Math.floor(percent)
      if (rounded !== state.percent) publish({ ...state, percent: rounded })
    })
    autoUpdater.on('update-downloaded', ({ version }) => publish({ status: 'ready', version }))
    autoUpdater.on('error', (error) => {
      console.error('Update failed:', error.message)
      if (state.status === 'checking') {
        manualCheck = false
        publish({ status: 'check-failed', message: error.message })
        return
      }
      if (state.status === 'downloading') publish({ status: 'idle' })
      // Squirrel: it refuses an update whose signature doesn't match this copy's.
      if (state.status === 'ready') publish({ status: 'failed', version: state.version })
    })
    return autoUpdater
  })
  return updaterPromise
}

function publish(next: UpdateState) {
  state = next
  for (const window of BrowserWindow.getAllWindows()) window.webContents.send('etlo:update', state)
  for (const listener of stateListeners) {
    try {
      listener(state)
    } catch (error) {
      console.error('Update listener failed:', error)
    }
  }
}

function dmgUrl(version: string) {
  const feed = readFileSync(join(process.resourcesPath, 'app-update.yml'), 'utf8')
    .match(/^url: (.+)$/m)?.[1]
    ?.trim()
  return feed ? `${feed.replace(/\/$/, '')}/${app.getName()}-${version}-${process.arch}.dmg` : undefined
}

function canCheckForUpdates() {
  return app.isPackaged && existsSync(join(process.resourcesPath, 'app-update.yml'))
}

async function checkForUpdateNow(enabled: boolean): Promise<UpdateState> {
  if (!enabled) return state
  if (state.status === 'downloading' || state.status === 'ready' || state.status === 'checking') {
    return state
  }
  manualCheck = true
  publish({ status: 'checking' })
  try {
    const updater = await loadUpdater()
    await updater.checkForUpdates()
  } catch (error) {
    if ((state as UpdateState).status === 'checking') {
      const message = error instanceof Error ? error.message : String(error)
      publish({ status: 'check-failed', message })
    }
  } finally {
    manualCheck = false
  }
  return state
}

function installReadyUpdate(): boolean {
  if (state.status !== 'ready') return false
  const { version } = state
  setImmediate(() => {
    void loadUpdater().then((updater) => updater.quitAndInstall())
  })
  setTimeout(() => publish({ status: 'failed', version }), INSTALL_TIMEOUT_MS).unref()
  return true
}

export function setupUpdates(): UpdateController {
  if (controller) return controller

  const enabled = canCheckForUpdates()
  if (!enabled) state = { status: 'unavailable' }

  controller = {
    enabled,
    checkNow: () => checkForUpdateNow(enabled),
    installReady: installReadyUpdate,
    onStateChange(listener) {
      stateListeners.add(listener)
      return () => void stateListeners.delete(listener)
    },
  }

  ipcMain.handle('etlo:update-state', () => state)
  ipcMain.handle('etlo:update-check', () => checkForUpdateNow(enabled))
  ipcMain.on('etlo:update-install', (event) => {
    if (!BrowserWindow.fromWebContents(event.sender)) return
    if (state.status === 'failed') {
      const url = dmgUrl(state.version)
      if (url) void shell.openExternal(url)
      return
    }
    installReadyUpdate()
  })

  // electron-updater: defer loading until the first scheduled check so startup never parses it.
  if (!enabled) return controller

  const check = () => {
    if (state.status !== 'idle' && state.status !== 'up-to-date' && state.status !== 'check-failed') return
    // electron-updater: a failed check is emitted as 'error' before its promise rejects.
    void loadUpdater().then((updater) => updater.checkForUpdates().catch(() => {}))
  }
  setTimeout(check, FIRST_CHECK_DELAY_MS).unref()
  setInterval(check, CHECK_EVERY_MS).unref()
  return controller
}
