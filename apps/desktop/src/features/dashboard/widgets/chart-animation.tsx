import { createContext, use, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from 'react'
import {
  appDrawnInRows,
  resizingStore,
  watchResizingWidth,
  type DrawnInRows,
  type ResizingStore,
} from '~/features/dashboard/widgets/chart-animation-store'
import {
  chartAnimation,
  chartDrawInReducer,
  drawingIn,
  sameChartAnimation,
  startChartDrawIn,
  type ChartAnimation,
} from '~/features/dashboard/widgets/chart-draw-in-reducer'
import { scheduleTimeout } from '~/lib/browser'
import { useEffectStore, useLocalStore, useMount, useSelector } from '~/lib/effect-store'
import type { ReadableStore } from '~/lib/store'

// Recharts: all chart widgets animate with 200ms initial / 140ms filter-shift duration, so 280ms covers draw-in even after late size measurement.
const DRAW_IN_MS = 280

// Recharts: Bar's AnimatedItems re-renders every BarRectangle on each animation frame, so JS draw-in is capped by bar count.
const MAX_DRAWN_IN_BARS = 40

function isDenseBarChart(bars: number) {
  return bars > MAX_DRAWN_IN_BARS
}

const MAX_DRAWN_IN_POINTS = 1000

export interface ChartMarks {
  bars: number
  points: number
}

function drawsIn({ bars, points }: ChartMarks) {
  return !isDenseBarChart(bars) && points <= MAX_DRAWN_IN_POINTS
}

const RESIZE_REST_MS = 200

const NEVER_RESIZING = resizingStore()

const WindowResizing = createContext<ResizingStore>(NEVER_RESIZING)

export function WindowResizingProvider({
  widthStore,
  children,
}: {
  widthStore: ReadableStore<number | undefined>
  children: ReactNode
}) {
  const store = useLocalStore(resizingStore)
  useMount(() => watchResizingWidth(store, widthStore, RESIZE_REST_MS))
  return <WindowResizing value={store}>{children}</WindowResizing>
}

const NO_ROWS_REMEMBERED: DrawnInRows = { has: () => false, remember: () => {} }

const RowsDrawnIn = createContext<DrawnInRows>(NO_ROWS_REMEMBERED)

export function DrawnInRowsProvider({ children }: { children: ReactNode }) {
  return <RowsDrawnIn value={appDrawnInRows}>{children}</RowsDrawnIn>
}

export function useChartAnimates(result: object, marks: ChartMarks): ChartAnimation {
  const store = use(WindowResizing)
  const rowsDrawnIn = use(RowsDrawnIn)
  const drawsInRows = drawsIn(marks)
  const wait = useRef<{ cancel: (() => void) | undefined; result: object | undefined }>({
    cancel: undefined,
    result: undefined,
  })
  const drawIn = useEffectStore(
    chartDrawInReducer,
    (exec) => startChartDrawIn(result, rowsDrawnIn.has(result), exec),
    {
      'watch-draw-in': (_state, _effect, dispatch) => {
        const arm = (target: object) => {
          wait.current.cancel?.()
          wait.current.result = target
          wait.current.cancel = scheduleTimeout(() => {
            if (document.hidden || wait.current.result !== target) return
            dispatch({ type: 'rows-drawn-in', result: target })
          }, DRAW_IN_MS)
        }
        // Chromium: a hidden window's animations pause, so a draw-in's wait starts again once the window shows.
        const onVisibility = () => {
          if (!document.hidden && wait.current.result !== undefined) arm(wait.current.result)
        }
        document.addEventListener('visibilitychange', onVisibility)
        return () => {
          wait.current.cancel?.()
          wait.current.cancel = undefined
          wait.current.result = undefined
          document.removeEventListener('visibilitychange', onVisibility)
        }
      },
      'remember-rows': (_state, effect) => {
        if (typeof effect.result === 'object' && effect.result !== null) rowsDrawnIn.remember(effect.result)
        return undefined
      },
      'wait-draw-in': (_state, effect, dispatch) => {
        wait.current.cancel?.()
        const target = effect.result as object
        wait.current.result = target
        wait.current.cancel = scheduleTimeout(() => {
          if (document.hidden || wait.current.result !== target) return
          dispatch({ type: 'rows-drawn-in', result: target })
        }, DRAW_IN_MS)
        return undefined
      },
      'cancel-draw-in-wait': () => {
        wait.current.cancel?.()
        wait.current.cancel = undefined
        wait.current.result = undefined
        return undefined
      },
    },
  )
  const report = drawIn.dispatch
  const drawing = useSelector(drawIn, (state) => drawingIn(state, result, drawsInRows))
  const resizingWhileDrawingIn = useSyncExternalStore(
    store.subscribe,
    () => drawing && store.resizing(),
    () => false,
  )
  const animation = useSelector(
    drawIn,
    (state) => chartAnimation(state, result, { drawsIn: drawsInRows, resizing: resizingWhileDrawingIn }),
    sameChartAnimation,
  )
  useLayoutEffect(() => {
    report({ type: 'rows-shown', result, drawsIn: drawsInRows, resizing: resizingWhileDrawingIn })
  }, [drawsInRows, report, resizingWhileDrawingIn, result])
  return animation
}
