import { app, BrowserWindow, dialog, shell } from 'electron'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { formatStartupError, runStartup, type BootUpdater } from './startup'
import { setupUpdates } from './updater'

function logsDirectory() {
  return join(app.getPath('userData'), 'logs')
}

function logStartupError(message: string) {
  console.error(message)
  try {
    const dir = logsDirectory()
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'engine.log'), `${new Date().toISOString()} error [electron] ${message}\n`)
  } catch {}
}

async function promptReadyUpdate(version: string, updater: BootUpdater) {
  try {
    const { response } = await dialog.showMessageBox({
      type: 'info',
      title: 'Update Ready',
      message: `Etlo ${version} is ready to install`,
      detail: 'Restart Etlo to apply the update and recover from the startup error.',
      buttons: ['Restart and Update', 'Later'],
      defaultId: 0,
      cancelId: 1,
    })
    if (response === 0) updater.installReady()
  } catch {}
}

function watchRecoveryUpdate(updater: BootUpdater) {
  let prompted = false
  const stop = updater.onStateChange((next) => {
    if (prompted || next.status !== 'ready') return
    prompted = true
    stop()
    void promptReadyUpdate(next.version, updater)
  })
}

async function openRecoveryDialog(error: unknown, updater: BootUpdater) {
  const summary = error instanceof Error ? error.message : formatStartupError(error)
  const detail = updater.enabled
    ? `${summary}\n\nEtlo is checking for an update in the background. You can also open the logs folder or quit.`
    : `${summary}\n\nOpen the logs folder for details, or quit Etlo.`
  const buttons = updater.enabled
    ? ['Check for Updates', 'Open Logs Folder', 'Quit']
    : ['Open Logs Folder', 'Quit']

  try {
    const { response } = await dialog.showMessageBox({
      type: 'error',
      title: 'Etlo Failed to Start',
      message: 'Etlo could not finish starting.',
      detail,
      buttons,
      defaultId: 0,
      cancelId: buttons.length - 1,
    })
    const action = buttons[response]
    if (action === 'Check for Updates') await updater.checkNow()
    if (action === 'Open Logs Folder') await shell.openPath(logsDirectory())
    if (action === 'Quit') app.quit()
  } catch {}
}

function showRecoveryDialog(error: unknown, updater: BootUpdater) {
  if (updater.enabled) watchRecoveryUpdate(updater)
  void openRecoveryDialog(error, updater)
}

// Chromium: these switches open the app's pages, and the engine token with them, to whatever connects. The
// fuses (scripts/package.ts) turn off Node's --inspect, but not these.
void runStartup({
  isPackaged: app.isPackaged,
  platform: process.platform,
  hasSwitch: (name) => app.commandLine.hasSwitch(name),
  requestSingleInstanceLock: () => app.requestSingleInstanceLock(),
  hasOpenWindows: () => BrowserWindow.getAllWindows().length > 0,
  exit: (code) => app.exit(code),
  quit: () => app.quit(),
  whenReady: () => app.whenReady(),
  prepareUserData() {
    const devUserData = app.isPackaged ? undefined : process.env.ETLO_USER_DATA
    if (devUserData) app.setPath('userData', devUserData)
  },
  setupUpdates,
  loadApp: () => import('./app-boot'),
  onSecondInstance: (handler) => void app.on('second-instance', handler),
  onWillQuit: (handler) => void app.on('will-quit', handler),
  onWindowAllClosed: (handler) => void app.on('window-all-closed', handler),
  onUncaughtError(handler) {
    process.on('uncaughtException', handler)
    process.on('unhandledRejection', handler)
  },
  reportFailure: showRecoveryDialog,
  logError: logStartupError,
})
