import { describe, expect, test } from 'bun:test'
import {
  formatStartupError,
  refusedLaunchCode,
  runStartup,
  type BootUpdater,
  type StartupRuntime,
} from './startup'
import type { UpdateState } from './updater'

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface HarnessOptions {
  isPackaged?: boolean
  platform?: NodeJS.Platform
  switches?: string[]
  singleInstanceLock?: boolean
  updaterEnabled?: boolean
  hasOpenWindows?: () => boolean
  loadApp?: StartupRuntime['loadApp']
}

function createHarness(options: HarnessOptions = {}) {
  const events: string[] = []
  const logs: string[] = []
  const failures: Array<{ error: unknown; updater: BootUpdater }> = []
  const ready = deferred<void>()
  const switches = new Set(options.switches ?? [])

  let exitCode: number | undefined
  let quitCalls = 0
  let checkNowCalls = 0
  let secondInstanceHandler: (() => void) | undefined
  let willQuitHandler: (() => void) | undefined
  let windowAllClosedHandler: (() => void) | undefined
  let uncaughtErrorHandler: ((error: unknown) => void) | undefined
  let shutdownCalls = 0
  let secondInstanceSessionCalls = 0

  const updater: BootUpdater = {
    enabled: options.updaterEnabled ?? true,
    async checkNow(): Promise<UpdateState> {
      checkNowCalls += 1
      events.push('updater:checkNow')
      return { status: 'checking' }
    },
    installReady: () => false,
    onStateChange: () => () => {},
  }

  const runtime: StartupRuntime = {
    isPackaged: options.isPackaged ?? true,
    platform: options.platform ?? 'darwin',
    hasSwitch: (name) => switches.has(name),
    requestSingleInstanceLock: () => options.singleInstanceLock ?? true,
    hasOpenWindows: options.hasOpenWindows ?? (() => true),
    exit(code) {
      exitCode = code
      events.push(`exit:${code}`)
    },
    quit() {
      quitCalls += 1
      events.push('quit')
    },
    whenReady: () => ready.promise,
    prepareUserData() {
      events.push('prepareUserData')
    },
    setupUpdates() {
      events.push('setupUpdates')
      return updater
    },
    loadApp:
      options.loadApp ??
      (async () => {
        events.push('loadApp')
        return {
          bootApp() {
            events.push('bootApp')
            return {
              onSecondInstance() {
                secondInstanceSessionCalls += 1
              },
              shutdown() {
                shutdownCalls += 1
              },
            }
          },
        }
      }),
    onSecondInstance(handler) {
      secondInstanceHandler = handler
    },
    onWillQuit(handler) {
      willQuitHandler = handler
    },
    onWindowAllClosed(handler) {
      windowAllClosedHandler = handler
    },
    onUncaughtError(handler) {
      uncaughtErrorHandler = handler
    },
    reportFailure(error, activeUpdater) {
      events.push('reportFailure')
      failures.push({ error, updater: activeUpdater })
    },
    logError(message) {
      logs.push(message)
    },
  }

  return {
    runtime,
    ready,
    events,
    logs,
    failures,
    updater,
    get exitCode() {
      return exitCode
    },
    get quitCalls() {
      return quitCalls
    },
    get checkNowCalls() {
      return checkNowCalls
    },
    get shutdownCalls() {
      return shutdownCalls
    },
    get secondInstanceSessionCalls() {
      return secondInstanceSessionCalls
    },
    emitSecondInstance: () => secondInstanceHandler?.(),
    emitWillQuit: () => willQuitHandler?.(),
    emitWindowAllClosed: () => windowAllClosedHandler?.(),
    emitUncaughtError: (error: unknown) => uncaughtErrorHandler?.(error),
  }
}

describe('refusedLaunchCode', () => {
  test('refuses remote debugging switches and duplicate instances when packaged', () => {
    const logs: string[] = []
    expect(
      refusedLaunchCode({
        isPackaged: true,
        hasSwitch: (name) => name === 'remote-debugging-port',
        requestSingleInstanceLock: () => true,
        logError: (message) => logs.push(message),
      }),
    ).toBe(1)
    expect(logs).toEqual(['Etlo does not start with --remote-debugging-port.'])

    expect(
      refusedLaunchCode({
        isPackaged: true,
        hasSwitch: (name) => name === 'remote-debugging-pipe',
        requestSingleInstanceLock: () => true,
        logError: () => {},
      }),
    ).toBe(1)

    expect(
      refusedLaunchCode({
        isPackaged: true,
        hasSwitch: () => false,
        requestSingleInstanceLock: () => false,
        logError: () => {},
      }),
    ).toBe(0)

    expect(
      refusedLaunchCode({
        isPackaged: true,
        hasSwitch: () => false,
        requestSingleInstanceLock: () => true,
        logError: () => {},
      }),
    ).toBeUndefined()
  })

  test('allows switches and skips single-instance lock when unpackaged', () => {
    let lockChecked = false
    expect(
      refusedLaunchCode({
        isPackaged: false,
        hasSwitch: () => true,
        requestSingleInstanceLock: () => {
          lockChecked = true
          return false
        },
        logError: () => {},
      }),
    ).toBeUndefined()
    expect(lockChecked).toBe(false)
  })
})

describe('runStartup', () => {
  test('exits immediately without loading app-boot or setting up updates on refused second instance', async () => {
    let loaded = false
    const harness = createHarness({
      isPackaged: true,
      singleInstanceLock: false,
      loadApp: async () => {
        loaded = true
        throw new Error('should not load')
      },
    })

    await runStartup(harness.runtime)

    expect(harness.exitCode).toBe(0)
    expect(loaded).toBe(false)
    expect(harness.events).toEqual(['exit:0'])
  })

  test('runs setupUpdates before bootApp, overlaps app load with whenReady, and keeps updater lazy on happy boot', async () => {
    const appLoad = deferred<{ bootApp: () => { onSecondInstance: () => void; shutdown: () => void } }>()
    let loadStarted = false
    const harness = createHarness({
      loadApp: () => {
        loadStarted = true
        return appLoad.promise
      },
    })

    const startup = runStartup(harness.runtime)
    expect(loadStarted).toBe(true)
    expect(harness.events).toEqual(['prepareUserData'])

    harness.ready.resolve()
    appLoad.resolve({
      bootApp() {
        harness.events.push('bootApp')
        return {
          onSecondInstance() {
            harness.events.push('session:second-instance')
          },
          shutdown() {
            harness.events.push('session:shutdown')
          },
        }
      },
    })

    await startup

    expect(harness.events).toEqual(['prepareUserData', 'setupUpdates', 'bootApp'])
    expect(harness.checkNowCalls).toBe(0)
    expect(harness.failures).toEqual([])

    harness.emitWindowAllClosed()
    expect(harness.quitCalls).toBe(0)

    harness.emitSecondInstance()
    harness.emitWillQuit()
    expect(harness.events).toEqual([
      'prepareUserData',
      'setupUpdates',
      'bootApp',
      'session:second-instance',
      'session:shutdown',
    ])
  })

  test('initializes updater and checks immediately when app chunk throws during import', async () => {
    const boom = new Error('broken module graph')
    const harness = createHarness({
      platform: 'linux',
      updaterEnabled: true,
      loadApp: async () => {
        throw boom
      },
    })

    const startup = runStartup(harness.runtime)
    harness.ready.resolve()
    await startup

    expect(harness.events).toEqual(['prepareUserData', 'setupUpdates', 'updater:checkNow', 'reportFailure'])
    expect(harness.checkNowCalls).toBe(1)
    expect(harness.failures).toEqual([{ error: boom, updater: harness.updater }])
    expect(harness.logs.some((line) => line.includes('broken module graph'))).toBe(true)

    harness.emitWindowAllClosed()
    expect(harness.quitCalls).toBe(0)
  })

  test('initializes updater and checks immediately when bootApp throws synchronously', async () => {
    const boom = new Error('corrupt theme store')
    const harness = createHarness({
      updaterEnabled: true,
      loadApp: async () => ({
        bootApp() {
          throw boom
        },
      }),
    })

    const startup = runStartup(harness.runtime)
    harness.ready.resolve()
    await startup

    expect(harness.events).toEqual(['prepareUserData', 'setupUpdates', 'updater:checkNow', 'reportFailure'])
    expect(harness.failures).toEqual([{ error: boom, updater: harness.updater }])
  })

  test('captures uncaught errors before whenReady and recovers once setupUpdates runs', async () => {
    const earlyBoom = new Error('early pre-ready failure')
    const harness = createHarness({ updaterEnabled: true })

    const startup = runStartup(harness.runtime)
    harness.emitUncaughtError(earlyBoom)
    harness.ready.resolve()
    await startup

    expect(harness.events).toEqual([
      'prepareUserData',
      'loadApp',
      'setupUpdates',
      'updater:checkNow',
      'reportFailure',
    ])
    expect(harness.failures).toEqual([{ error: earlyBoom, updater: harness.updater }])

    harness.emitUncaughtError(new Error('follow-up noise'))
    expect(harness.checkNowCalls).toBe(1)
    expect(harness.failures).toHaveLength(1)
  })

  test('logs post-boot uncaught errors when windows are open, and recovers if none are open', async () => {
    let windowsOpen = true
    const harness = createHarness({
      updaterEnabled: true,
      hasOpenWindows: () => windowsOpen,
    })

    const startup = runStartup(harness.runtime)
    harness.ready.resolve()
    await startup

    harness.emitUncaughtError(new Error('transient background error'))
    expect(harness.checkNowCalls).toBe(0)
    expect(harness.failures).toHaveLength(0)
    expect(harness.logs.some((line) => line.includes('transient background error'))).toBe(true)

    windowsOpen = false
    const fatal = new Error('windowless crash')
    harness.emitUncaughtError(fatal)
    expect(harness.checkNowCalls).toBe(1)
    expect(harness.failures).toEqual([{ error: fatal, updater: harness.updater }])
  })

  test('reports failure without checking updates and allows non-darwin quit when updater is unavailable', async () => {
    const boom = new Error('boot failure without updater')
    const harness = createHarness({
      platform: 'linux',
      updaterEnabled: false,
      loadApp: async () => {
        throw boom
      },
    })

    const startup = runStartup(harness.runtime)
    harness.ready.resolve()
    await startup

    expect(harness.checkNowCalls).toBe(0)
    expect(harness.failures).toEqual([{ error: boom, updater: harness.updater }])
    const withStack = new Error('boom')
    withStack.stack = 'Error: boom\n    at bootApp'
    expect(formatStartupError(withStack)).toBe('Error: boom\n    at bootApp')
    const withoutStack = new Error('message only')
    withoutStack.stack = ''
    expect(formatStartupError(withoutStack)).toBe('message only')
    expect(formatStartupError('string error')).toBe('string error')

    harness.emitWindowAllClosed()
    expect(harness.quitCalls).toBe(1)
  })
})
