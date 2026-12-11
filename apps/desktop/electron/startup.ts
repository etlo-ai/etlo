import type { UpdateState } from './updater'

const DEBUGGING_SWITCHES = ['remote-debugging-port', 'remote-debugging-pipe'] as const

export interface AppSession {
  onSecondInstance: () => void
  shutdown: () => void
}

export interface BootUpdater {
  readonly enabled: boolean
  checkNow: () => Promise<UpdateState>
  installReady: () => boolean
  onStateChange: (listener: (state: UpdateState) => void) => () => void
}

export interface StartupRuntime {
  isPackaged: boolean
  platform: NodeJS.Platform
  hasSwitch: (name: string) => boolean
  requestSingleInstanceLock: () => boolean
  hasOpenWindows: () => boolean
  exit: (code: number) => void
  quit: () => void
  whenReady: () => Promise<void>
  prepareUserData: () => void
  setupUpdates: () => BootUpdater
  loadApp: () => Promise<{ bootApp: () => AppSession }>
  onSecondInstance: (handler: () => void) => void
  onWillQuit: (handler: () => void) => void
  onWindowAllClosed: (handler: () => void) => void
  onUncaughtError: (handler: (error: unknown) => void) => void
  reportFailure: (error: unknown, updater: BootUpdater) => void
  logError: (message: string) => void
}

export function formatStartupError(error: unknown): string {
  if (error instanceof Error) return error.stack || error.message
  return String(error)
}

export function refusedLaunchCode(
  runtime: Pick<StartupRuntime, 'isPackaged' | 'hasSwitch' | 'requestSingleInstanceLock' | 'logError'>,
): number | undefined {
  if (!runtime.isPackaged) return undefined
  const debugging = DEBUGGING_SWITCHES.find((name) => runtime.hasSwitch(name))
  if (debugging) {
    runtime.logError(`Etlo does not start with --${debugging}.`)
    return 1
  }
  return runtime.requestSingleInstanceLock() ? undefined : 0
}

export function runStartup(runtime: StartupRuntime): Promise<void> {
  const exitCode = refusedLaunchCode(runtime)
  if (exitCode !== undefined) {
    runtime.exit(exitCode)
    return Promise.resolve()
  }

  runtime.prepareUserData()

  let session: AppSession | undefined
  let updater: BootUpdater | undefined
  let pendingError: unknown
  let hasPendingError = false
  let booted = false
  let recovering = false

  async function triggerUpdateCheck(activeUpdater: BootUpdater) {
    try {
      await activeUpdater.checkNow()
    } catch {}
  }

  function enterRecovery(error: unknown) {
    runtime.logError(`Startup failed: ${formatStartupError(error)}`)
    if (recovering) return
    if (!updater) {
      pendingError = error
      hasPendingError = true
      return
    }
    recovering = true
    if (updater.enabled) {
      void triggerUpdateCheck(updater)
    }
    runtime.reportFailure(error, updater)
  }

  runtime.onUncaughtError((error) => {
    if (!booted || !runtime.hasOpenWindows()) {
      enterRecovery(error)
      return
    }
    runtime.logError(`Uncaught error in main process: ${formatStartupError(error)}`)
  })

  // Electron: second-instance comes only once ready has been, so the handler may open a window.
  runtime.onSecondInstance(() => {
    session?.onSecondInstance()
  })

  runtime.onWindowAllClosed(() => {
    if (recovering && updater?.enabled) return
    if (runtime.platform !== 'darwin') runtime.quit()
  })

  runtime.onWillQuit(() => {
    session?.shutdown()
  })

  const appChunk = runtime.loadApp().then(
    (loaded) => ({ ok: true as const, loaded }),
    (error: unknown) => ({ ok: false as const, error }),
  )

  return runtime.whenReady().then(async () => {
    updater = runtime.setupUpdates()
    if (hasPendingError) {
      enterRecovery(pendingError)
      return
    }
    const result = await appChunk
    if (!result.ok) {
      enterRecovery(result.error)
      return
    }
    try {
      session = result.loaded.bootApp()
      booted = true
    } catch (error) {
      enterRecovery(error)
    }
  })
}
