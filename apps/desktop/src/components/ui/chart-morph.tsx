import {
  createContext,
  use,
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  areaGeometryNearlyEqual,
  barBoxesNearlyEqual,
  collapseAreaToBase,
  collapseBarBoxes,
  collapseLineRunsToBaseline,
  compactAreaPoints,
  compactLineRuns,
  easeOutCubic,
  interpolateAreaGeometry,
  interpolateBarBoxes,
  interpolateLineRuns,
  lineRunsNearlyEqual,
  MAX_MORPH_BARS,
  type AreaMorphGeometry,
  type ChartCurve,
  type MorphBarBox,
  type PlotPoint,
  type PlotRect,
} from '@etlo/charts'

interface ActiveMorph {
  startMs: number
  durationMs: number
  step: (easedT: number) => void
  finish: () => void
}

const activeMorphs = new Set<ActiveMorph>()
let tickerRafId = 0

function tickMorphs(now: number): void {
  tickerRafId = 0
  for (const morph of activeMorphs) {
    if (morph.startMs === 0) morph.startMs = now
    const raw = morph.durationMs <= 0 ? 1 : (now - morph.startMs) / morph.durationMs
    if (raw >= 1) {
      activeMorphs.delete(morph)
      morph.finish()
    } else {
      morph.step(easeOutCubic(Math.max(0, raw)))
    }
  }
  if (activeMorphs.size > 0 && typeof requestAnimationFrame === 'function') {
    tickerRafId = requestAnimationFrame(tickMorphs)
  }
}

export function flushActiveMorphs(): void {
  if (tickerRafId !== 0 && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(tickerRafId)
    tickerRafId = 0
  }
  const pending = [...activeMorphs]
  activeMorphs.clear()
  for (const morph of pending) morph.finish()
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : 0
}

function startMorph(morph: ActiveMorph): void {
  if (morph.startMs === 0) morph.startMs = nowMs()
  activeMorphs.add(morph)
  if (tickerRafId === 0 && typeof requestAnimationFrame === 'function') {
    tickerRafId = requestAnimationFrame(tickMorphs)
  }
}

function stopMorph(morph: ActiveMorph | null): void {
  if (!morph) return
  activeMorphs.delete(morph)
  if (activeMorphs.size === 0 && tickerRafId !== 0 && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(tickerRafId)
    tickerRafId = 0
  }
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function canRunMorph(): boolean {
  return (
    typeof requestAnimationFrame === 'function' &&
    typeof performance !== 'undefined' &&
    !prefersReducedMotion()
  )
}

function morphDurationMs(durationMs: number): number {
  return Math.max(durationMs, 0)
}

interface StageTracker {
  ready: boolean
  lastWidth: number
  lastHeight: number
  lastResetKey: string | undefined
}

interface MorphStageContextValue {
  readonly trackerRef: RefObject<StageTracker>
  readonly width: number
  readonly height: number
  readonly durationMs: number
  readonly baselineY: number
  readonly resetKey: string | undefined
  readonly animate: boolean
}

const FALLBACK_TRACKER: RefObject<StageTracker> = {
  current: { ready: false, lastWidth: 0, lastHeight: 0, lastResetKey: undefined },
}

const DEFAULT_STAGE: MorphStageContextValue = {
  trackerRef: FALLBACK_TRACKER,
  width: 0,
  height: 0,
  durationMs: 180,
  baselineY: 0,
  resetKey: undefined,
  animate: false,
}

const MorphStageContext = createContext<MorphStageContextValue>(DEFAULT_STAGE)

const GUTTER_WIDTH_SHIFT_PX = 48
const LEGEND_HEIGHT_SHIFT_PX = 160

function stageSnapshot(stage: MorphStageContextValue): { ready: boolean; resized: boolean; reset: boolean } {
  const tracker = stage.trackerRef.current
  if (!tracker.ready) return { ready: false, resized: false, reset: false }
  const widthChanged = Math.abs(tracker.lastWidth - stage.width) > GUTTER_WIDTH_SHIFT_PX
  const heightChanged = Math.abs(tracker.lastHeight - stage.height) > LEGEND_HEIGHT_SHIFT_PX
  const reset = tracker.lastResetKey !== stage.resetKey
  return { ready: true, resized: widthChanged || heightChanged, reset }
}

function clampedBaseline(plot: PlotRect, zeroY: number | undefined): number {
  const bottom = plot.y + plot.height
  if (zeroY === undefined || !Number.isFinite(zeroY)) return bottom
  return Math.max(plot.y, Math.min(bottom, zeroY))
}

export function PlotMorphStage({
  animate,
  durationMs,
  kind,
  plot,
  origin,
  zeroY,
  resetKey,
  clipPath,
  children,
}: {
  animate: boolean
  durationMs: number
  kind: 'bar' | 'hbar' | 'line' | 'pop'
  plot: PlotRect
  origin?: string | undefined
  zeroY?: number | undefined
  resetKey?: string | undefined
  clipPath?: string | undefined
  children: ReactNode
}) {
  const trackerRef = useRef<StageTracker>({
    ready: false,
    lastWidth: 0,
    lastHeight: 0,
    lastResetKey: undefined,
  })

  useLayoutEffect(() => {
    trackerRef.current.ready = true
    trackerRef.current.lastWidth = plot.width
    trackerRef.current.lastHeight = plot.height
    trackerRef.current.lastResetKey = resetKey
  }, [plot.width, plot.height, resetKey])

  useLayoutEffect(
    () => () => {
      trackerRef.current.ready = false
    },
    [],
  )

  const initialDraw = animate && durationMs >= 200
  const morphing = animate && !initialDraw
  const className = initialDraw ? `chart-${kind}-draw-in` : undefined
  const style = animate
    ? ({
        transformOrigin: initialDraw ? origin : undefined,
        '--chart-draw-duration': `${durationMs}ms`,
      } as CSSProperties)
    : undefined
  const stage: MorphStageContextValue = {
    trackerRef,
    width: plot.width,
    height: plot.height,
    durationMs: morphDurationMs(durationMs),
    baselineY: clampedBaseline(plot, zeroY),
    resetKey,
    animate,
  }
  const animated = (
    <g
      className={className}
      data-chart-motion={morphing ? 'morph' : initialDraw ? 'draw' : undefined}
      style={style}
    >
      {children}
    </g>
  )

  return (
    <MorphStageContext value={stage}>
      {clipPath ? <g clipPath={clipPath}>{animated}</g> : animated}
    </MorphStageContext>
  )
}

function remainingMorphMs(tween: ActiveMorph | null, fallbackMs: number): number {
  if (!tween || tween.startMs <= 0) return fallbackMs
  const elapsed = Math.max(0, nowMs() - tween.startMs)
  return Math.max(16, tween.durationMs - elapsed)
}

interface MorphState<T> {
  current: T | null
  target: T | null
  lastPath: string
  wasTooDense: boolean
  tween: ActiveMorph | null
}

function emptyMorphState<T>(): MorphState<T> {
  return { current: null, target: null, lastPath: '', wasTooDense: false, tween: null }
}

function resetMorphState<T>(state: MorphState<T>): void {
  stopMorph(state.tween)
  state.current = null
  state.target = null
  state.lastPath = ''
  state.wasTooDense = false
  state.tween = null
}

interface MorphSpec<T> {
  readonly next: T | null
  readonly pathKey: string
  readonly stage: MorphStageContextValue
  readonly nearlyEqual: (a: T, b: T) => boolean
  readonly collapse: (value: T) => T
  readonly applyFrame: (from: T, to: T, t: number) => T
  readonly applyFinal: () => void
}

function snapMorph<T>(state: MorphState<T>, next: T | null, pathKey: string, applyFinal: () => void): void {
  stopMorph(state.tween)
  state.tween = null
  state.current = next
  state.target = next
  state.lastPath = pathKey
  state.wasTooDense = next === null
  applyFinal()
}

function runTween<T>(state: MorphState<T>, from: T, to: T, durationMs: number, spec: MorphSpec<T>): void {
  stopMorph(state.tween)
  state.wasTooDense = false
  state.current = spec.applyFrame(from, to, 0)
  state.target = to
  state.lastPath = spec.pathKey
  const morph: ActiveMorph = {
    startMs: 0,
    durationMs,
    step: (t) => {
      state.current = spec.applyFrame(from, to, t)
    },
    finish: () => {
      state.current = to
      state.tween = null
      spec.applyFinal()
    },
  }
  state.tween = morph
  startMorph(morph)
}

function syncMorph<T>(state: MorphState<T>, spec: MorphSpec<T>): void {
  const snap = stageSnapshot(spec.stage)
  const { next, pathKey, stage, applyFinal } = spec
  if (!next || snap.resized || !stage.animate || !canRunMorph() || (state.wasTooDense && !snap.reset)) {
    snapMorph(state, next, pathKey, applyFinal)
    return
  }
  if (!snap.reset && state.target && spec.nearlyEqual(state.target, next)) {
    if (state.lastPath !== pathKey) {
      if (state.tween && state.current) {
        runTween(state, state.current, next, remainingMorphMs(state.tween, stage.durationMs), spec)
      } else {
        snapMorph(state, next, pathKey, applyFinal)
      }
    }
    return
  }
  const from = snap.reset ? spec.collapse(next) : (state.current ?? (snap.ready ? spec.collapse(next) : null))
  if (!from) {
    state.current = next
    state.target = next
    state.lastPath = pathKey
    return
  }
  const duration =
    !snap.reset && state.tween ? remainingMorphMs(state.tween, stage.durationMs) : stage.durationMs
  runTween(state, from, next, duration, spec)
}

function writeAreaPaths(
  fillEl: SVGPathElement | null,
  strokeEl: SVGPathElement | null,
  fillPath: string,
  strokePath: string,
): void {
  if (fillEl) fillEl.setAttribute('d', fillPath)
  if (strokeEl) strokeEl.setAttribute('d', strokePath)
}

export interface PlotMorphAreaProps {
  readonly fillPath: string
  readonly strokePath: string
  readonly topPoints: readonly (PlotPoint | null)[]
  readonly basePoints: readonly (PlotPoint | null)[]
  readonly curve: ChartCurve
  readonly connectNulls: boolean
  readonly color: string
  readonly fillOpacity: number
  readonly strokeOpacity: number
  readonly strokeDasharray?: string | undefined
  readonly dataSeries: number
}

export function PlotMorphArea(props: PlotMorphAreaProps) {
  const stage = use(MorphStageContext)
  const fillRef = useRef<SVGPathElement | null>(null)
  const strokeRef = useRef<SVGPathElement | null>(null)
  const stateRef = useRef<MorphState<AreaMorphGeometry>>(emptyMorphState())

  useLayoutEffect(() => {
    syncMorph(stateRef.current, {
      next: compactAreaPoints(props.topPoints, props.basePoints, props.connectNulls),
      pathKey: `${props.fillPath}|${props.strokePath}`,
      stage,
      nearlyEqual: areaGeometryNearlyEqual,
      collapse: (geometry) => collapseAreaToBase(geometry, stage.baselineY),
      applyFrame: (from, to, t) => {
        const frame = interpolateAreaGeometry(from, to, t, props.curve)
        writeAreaPaths(fillRef.current, strokeRef.current, frame.paths.fillPath, frame.paths.strokePath)
        return frame.geometry
      },
      applyFinal: () => writeAreaPaths(fillRef.current, strokeRef.current, props.fillPath, props.strokePath),
    })
  }, [
    props.fillPath,
    props.strokePath,
    props.topPoints,
    props.basePoints,
    props.curve,
    props.connectNulls,
    stage,
  ])

  useLayoutEffect(() => () => resetMorphState(stateRef.current), [])

  return (
    <>
      {props.fillPath && (
        <path
          ref={fillRef}
          data-slot="chart-area"
          data-series={props.dataSeries}
          d={props.fillPath}
          fill={props.color}
          fillOpacity={props.fillOpacity}
          stroke="none"
        />
      )}
      {props.strokePath && (
        <path
          ref={strokeRef}
          data-slot="chart-area"
          data-series={props.dataSeries}
          d={props.strokePath}
          fill="none"
          stroke={props.color}
          strokeOpacity={props.strokeOpacity}
          strokeWidth={2}
          strokeDasharray={props.strokeDasharray}
        />
      )}
    </>
  )
}

export interface PlotMorphLineProps {
  readonly path: string
  readonly points: readonly (PlotPoint | null)[]
  readonly curve: ChartCurve
  readonly connectNulls: boolean
  readonly stroke: string
  readonly strokeWidth: number
  readonly strokeDasharray?: string | undefined
  readonly dataSeries: number
  readonly className?: string | undefined
  readonly onClick?: ((event: MouseEvent<SVGElement>) => void) | undefined
}

export function PlotMorphLine(props: PlotMorphLineProps) {
  const stage = use(MorphStageContext)
  const pathRef = useRef<SVGPathElement | null>(null)
  const stateRef = useRef<MorphState<readonly (readonly PlotPoint[])[]>>(emptyMorphState())

  useLayoutEffect(() => {
    syncMorph(stateRef.current, {
      next: compactLineRuns(props.points, props.connectNulls),
      pathKey: props.path,
      stage,
      nearlyEqual: lineRunsNearlyEqual,
      collapse: (next) => collapseLineRunsToBaseline(next, stage.baselineY),
      applyFrame: (from, to, t) => {
        const frame = interpolateLineRuns(from, to, t, props.curve)
        if (pathRef.current) pathRef.current.setAttribute('d', frame.path)
        return frame.runs
      },
      applyFinal: () => {
        if (pathRef.current) pathRef.current.setAttribute('d', props.path)
      },
    })
  }, [props.path, props.points, props.curve, props.connectNulls, stage])

  useLayoutEffect(() => () => resetMorphState(stateRef.current), [])

  return (
    <path
      ref={pathRef}
      data-slot="chart-line"
      data-series={props.dataSeries}
      d={props.path}
      fill="none"
      stroke={props.stroke}
      strokeWidth={props.strokeWidth}
      strokeDasharray={props.strokeDasharray}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={props.className}
      onClick={props.onClick}
    />
  )
}

export interface PlotMorphBarPathProps {
  readonly path: string
  readonly boxes: readonly MorphBarBox[]
  readonly buildPath: (boxes: readonly MorphBarBox[]) => string
  readonly zeroMain?: number | undefined
  readonly dataSlot: string
  readonly dataSeries: number
  readonly fill: string
  readonly fillOpacity?: number | undefined
}

export function PlotMorphBarPath(props: PlotMorphBarPathProps) {
  const { path, boxes, buildPath, zeroMain } = props
  const stage = use(MorphStageContext)
  const pathRef = useRef<SVGPathElement | null>(null)
  const stateRef = useRef<MorphState<readonly MorphBarBox[]>>(emptyMorphState())

  useLayoutEffect(() => {
    const next = boxes.length === 0 || boxes.length > MAX_MORPH_BARS ? null : boxes
    syncMorph(stateRef.current, {
      next,
      pathKey: path,
      stage,
      nearlyEqual: barBoxesNearlyEqual,
      collapse: (target) => collapseBarBoxes(target, zeroMain),
      applyFrame: (from, to, t) => {
        const interpolated = interpolateBarBoxes(from, to, t, zeroMain)
        if (pathRef.current) pathRef.current.setAttribute('d', buildPath(interpolated))
        return interpolated
      },
      applyFinal: () => {
        if (pathRef.current) pathRef.current.setAttribute('d', path)
      },
    })
  }, [path, boxes, buildPath, zeroMain, stage])

  useLayoutEffect(() => () => resetMorphState(stateRef.current), [])

  return (
    <path
      ref={pathRef}
      data-slot={props.dataSlot}
      data-series={props.dataSeries}
      d={props.path}
      fill={props.fill}
      fillOpacity={props.fillOpacity}
    />
  )
}
