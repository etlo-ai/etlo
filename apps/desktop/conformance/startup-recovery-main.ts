import { app } from 'electron'
import { formatStartupError, runStartup, type BootUpdater } from '../electron/startup'
import { setupUpdates } from '../electron/updater'

const userData = process.env.ETLO_TEST_USER_DATA
const mode = process.env.ETLO_TEST_STARTUP_MODE ?? 'import-throw'

if (!userData) {
  console.error('startup-recovery-main needs ETLO_TEST_USER_DATA')
  app.exit(1)
} else {
  const events: string[] = []
  let checkNowCalls = 0
  let reportedError: string | undefined

  function finish() {
    process.stdout.write(`STARTUP_RECOVERY ${JSON.stringify({ events, checkNowCalls, reportedError })}\n`)
    app.exit(0)
  }

  void runStartup({
    isPackaged: false,
    platform: process.platform,
    hasSwitch: (name) => app.commandLine.hasSwitch(name),
    requestSingleInstanceLock: () => true,
    hasOpenWindows: () => false,
    exit: (code) => app.exit(code),
    quit: () => app.quit(),
    whenReady: () => app.whenReady(),
    prepareUserData() {
      app.setPath('userData', userData)
      events.push('prepareUserData')
    },
    setupUpdates(): BootUpdater {
      const real = setupUpdates()
      events.push('setupUpdates')
      return {
        enabled: true,
        async checkNow() {
          checkNowCalls += 1
          events.push('checkNow')
          return real.checkNow()
        },
        installReady: real.installReady,
        onStateChange: real.onStateChange,
      }
    },
    async loadApp() {
      events.push('loadApp')
      if (mode === 'import-throw') {
        throw new Error('simulated app-boot import throw')
      }
      return {
        bootApp() {
          events.push('bootApp')
          throw new Error('simulated bootApp throw')
        },
      }
    },
    onSecondInstance: (handler) => void app.on('second-instance', handler),
    onWillQuit: (handler) => void app.on('will-quit', handler),
    onWindowAllClosed: (handler) => void app.on('window-all-closed', handler),
    onUncaughtError(handler) {
      process.on('uncaughtException', handler)
      process.on('unhandledRejection', handler)
    },
    reportFailure(error) {
      events.push('reportFailure')
      reportedError = formatStartupError(error)
      setImmediate(finish)
    },
    logError() {},
  })
}
