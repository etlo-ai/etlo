// oxlint-disable-next-line import/default -- Vite's `?worker` import is a Worker constructor the linter can't resolve
import DiffsWorker from '@pierre/diffs/worker/worker.js?worker'
import {
  createLazyDiffWorkerPool,
  DIFF_THEME,
  diffHighlighterStore,
} from '~/features/history/diff-worker-pool'

const lazyPool = createLazyDiffWorkerPool(() => new DiffsWorker())

export { DIFF_THEME, diffHighlighterStore }

export function diffWorkerPool() {
  return lazyPool.get()
}

export function warmDiffHighlighter() {
  return diffHighlighterStore.warm()
}
