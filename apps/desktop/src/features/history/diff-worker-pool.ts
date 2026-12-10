import { getHighlighterIfLoaded, getSharedHighlighter, registerCustomTheme } from '@pierre/diffs'
import {
  WorkerPoolManager,
  type WorkerInitializationRenderOptions,
  type WorkerPoolOptions,
} from '@pierre/diffs/worker'
import { CODE_DIFF_THEME, CODE_DIFF_THEME_NAME } from '~/lib/code-colors'
import { createStore } from '~/lib/store'

registerCustomTheme(CODE_DIFF_THEME_NAME, () => Promise.resolve(CODE_DIFF_THEME), 'zed')

// @pierre/diffs: given one theme name rather than a light and dark pair, a diff takes its color scheme from
// that theme's type, not from themeType.
export const DIFF_THEME = { dark: CODE_DIFF_THEME_NAME, light: CODE_DIFF_THEME_NAME } as const

export function createDiffHighlighterStore(
  load: () => Promise<unknown> = () =>
    getSharedHighlighter({
      themes: [CODE_DIFF_THEME_NAME],
      langs: [],
      preferredHighlighter: 'highlights',
    }),
  isLoaded: () => boolean = () => getHighlighterIfLoaded({ theme: DIFF_THEME }) !== undefined,
) {
  let inFlight: Promise<void> | undefined
  return createStore(isLoaded(), (read, publish) => ({
    warm(): Promise<void> {
      if (read()) return Promise.resolve()
      if (isLoaded()) {
        publish(true)
        return Promise.resolve()
      }
      if (inFlight) return inFlight
      const request = load().then(
        () => {
          if (inFlight === request) inFlight = undefined
          publish(true)
        },
        () => {
          if (inFlight === request) inFlight = undefined
          publish(true)
        },
      )
      inFlight = request
      return request
    },
  }))
}

export const diffHighlighterStore = createDiffHighlighterStore()

const POOL_SIZE = 2
const MAIN_THREAD_MAX_CHARACTERS = 250_000

// @pierre/diffs: under a worker pool, the pool's preferredHighlighter wins over a component's own, on the main
// thread too.
const HIGHLIGHTER_OPTIONS: WorkerInitializationRenderOptions = {
  theme: DIFF_THEME,
  lineDiffType: 'word-alt',
  langs: ['json', 'sql'],
  preferredHighlighter: 'highlights',
}

interface DiffWorkerPoolDependencies<Pool> {
  createPool: (options: WorkerPoolOptions, highlighter: WorkerInitializationRenderOptions) => Pool
}

function defaultCreatePool(options: WorkerPoolOptions, highlighter: WorkerInitializationRenderOptions) {
  return new WorkerPoolManager(options, highlighter)
}

// @pierre/diffs: WorkerPoolContextProvider terminates the pool once its last mount goes away, which React's dev
// double-mount does at the first mount.
export function createLazyDiffWorkerPool<Pool = WorkerPoolManager>(
  workerFactory: () => Worker,
  dependencies: DiffWorkerPoolDependencies<Pool> = {
    createPool: defaultCreatePool as DiffWorkerPoolDependencies<Pool>['createPool'],
  },
) {
  let pool: Pool | undefined
  const poolOptions: WorkerPoolOptions = {
    workerFactory,
    poolSize: POOL_SIZE,
    mainThreadMaxCharacters: MAIN_THREAD_MAX_CHARACTERS,
  }
  return {
    isInitialized: () => pool !== undefined,
    get: () => {
      pool ??= dependencies.createPool(poolOptions, HIGHLIGHTER_OPTIONS)
      return pool
    },
  }
}
