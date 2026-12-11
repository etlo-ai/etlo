import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act, StrictMode } from 'react'
import type { PlotPoint, PlotRect } from '@etlo/charts'

GlobalRegistrator.register()
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { flushActiveMorphs, PlotMorphLine, PlotMorphStage } = await import('~/components/ui/chart-morph')

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register()
})
afterAll(() => GlobalRegistrator.unregister())

const cleanups: (() => void)[] = []
afterEach(() => {
  flushActiveMorphs()
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const PLOT: PlotRect = { x: 0, y: 0, width: 300, height: 200 }

function lineD(pts: readonly (PlotPoint | null)[]): string {
  const runs: PlotPoint[][] = []
  let cur: PlotPoint[] = []
  for (const pt of pts) {
    if (pt === null) {
      if (cur.length >= 2) runs.push(cur)
      cur = []
      continue
    }
    cur.push(pt)
  }
  if (cur.length >= 2) runs.push(cur)
  return runs.map((run) => run.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x},${p.y}`).join('')).join('')
}

function firstY(path: SVGPathElement): number {
  const match = /[ML][0-9.]+[, ]([0-9.]+)/.exec(path.getAttribute('d') ?? '')
  return match ? Number(match[1]) : Number.NaN
}

function setupMotionMocks() {
  const origMatchMedia = window.matchMedia
  const origRaf = globalThis.requestAnimationFrame
  const origCancel = globalThis.cancelAnimationFrame
  const origNow = performance.now.bind(performance)
  let clockMs = 1000
  let nextId = 1
  const pending = new Map<number, FrameRequestCallback>()
  window.matchMedia = (() => ({ matches: false })) as unknown as typeof window.matchMedia
  performance.now = () => clockMs
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    const id = nextId
    nextId += 1
    pending.set(id, cb)
    return id
  }) as typeof requestAnimationFrame
  globalThis.cancelAnimationFrame = ((id: number) => {
    pending.delete(id)
  }) as typeof cancelAnimationFrame
  cleanups.push(() => {
    window.matchMedia = origMatchMedia
    globalThis.requestAnimationFrame = origRaf
    globalThis.cancelAnimationFrame = origCancel
    performance.now = origNow
  })
  return {
    step(deltaMs: number) {
      clockMs += deltaMs
      const batch = [...pending.values()]
      pending.clear()
      for (const cb of batch) cb(clockMs)
    },
    pendingCount: () => pending.size,
  }
}

test('under StrictMode, newly mounted breakdown series and gapped lines animate through RAF frames instead of freezing at baseline', () => {
  const raf = setupMotionMocks()
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })

  const couponS0: (PlotPoint | null)[] = [
    { x: 0, y: 120 },
    { x: 150, y: 110 },
    { x: 300, y: 100 },
  ]
  const couponS1Gapped: (PlotPoint | null)[] = [
    { x: 0, y: 150 },
    { x: 75, y: 145 },
    null,
    { x: 225, y: 142 },
    { x: 300, y: 140 },
  ]

  act(() =>
    root.render(
      <StrictMode>
        <svg>
          <PlotMorphStage animate durationMs={280} kind="line" plot={PLOT} zeroY={200}>
            <PlotMorphLine
              key="s0:FALL25"
              path={lineD(couponS0)}
              points={couponS0}
              curve="linear"
              connectNulls={false}
              stroke="#111"
              strokeWidth={2}
              dataSeries={0}
            />
            <PlotMorphLine
              key="s1:VIP20"
              path={lineD(couponS1Gapped)}
              points={couponS1Gapped}
              curve="linear"
              connectNulls={false}
              stroke="#222"
              strokeWidth={2}
              dataSeries={1}
            />
          </PlotMorphStage>
        </svg>
      </StrictMode>,
    ),
  )

  expect(raf.pendingCount()).toBe(0)

  const countryS0: PlotPoint[] = [
    { x: 0, y: 160 },
    { x: 150, y: 155 },
    { x: 300, y: 150 },
  ]
  const countryS1: PlotPoint[] = [
    { x: 0, y: 130 },
    { x: 150, y: 125 },
    { x: 300, y: 120 },
  ]
  const countryS2Top: PlotPoint[] = [
    { x: 0, y: 20 },
    { x: 150, y: 25 },
    { x: 300, y: 30 },
  ]

  act(() =>
    root.render(
      <StrictMode>
        <svg>
          <PlotMorphStage animate durationMs={140} kind="line" plot={PLOT} zeroY={200}>
            <PlotMorphLine
              key="s0:AU"
              path={lineD(countryS0)}
              points={countryS0}
              curve="linear"
              connectNulls={false}
              stroke="#111"
              strokeWidth={2}
              dataSeries={0}
            />
            <PlotMorphLine
              key="s1:CA"
              path={lineD(countryS1)}
              points={countryS1}
              curve="linear"
              connectNulls={false}
              stroke="#222"
              strokeWidth={2}
              dataSeries={1}
            />
            <PlotMorphLine
              key="s2:US"
              path={lineD(countryS2Top)}
              points={countryS2Top}
              curve="linear"
              connectNulls={false}
              stroke="#f0f"
              strokeWidth={2}
              dataSeries={2}
            />
          </PlotMorphStage>
        </svg>
      </StrictMode>,
    ),
  )

  const paths = [...container.querySelectorAll<SVGPathElement>('path[data-slot="chart-line"]')]
  expect(paths).toHaveLength(3)
  for (const el of paths) expect(firstY(el)).toBe(200)

  raf.step(70)
  const midTopY = firstY(paths[2]!)
  expect(midTopY).toBeLessThan(100)
  expect(midTopY).toBeGreaterThan(20)

  raf.step(70)
  expect(firstY(paths[2]!)).toBe(20)

  const countryS0Rescaled: PlotPoint[] = [
    { x: 0, y: 90 },
    { x: 150, y: 85 },
    { x: 300, y: 80 },
  ]
  act(() =>
    root.render(
      <StrictMode>
        <svg>
          <PlotMorphStage animate durationMs={140} kind="line" plot={PLOT} zeroY={200}>
            <PlotMorphLine
              key="s0:AU"
              path={lineD(countryS0Rescaled)}
              points={countryS0Rescaled}
              curve="linear"
              connectNulls={false}
              stroke="#111"
              strokeWidth={2}
              dataSeries={0}
            />
          </PlotMorphStage>
        </svg>
      </StrictMode>,
    ),
  )

  const rescaledPath = container.querySelector<SVGPathElement>('path[data-slot="chart-line"]')!
  expect(firstY(rescaledPath)).toBe(160)
  raf.step(140)
  expect(firstY(rescaledPath)).toBe(90)

  act(() =>
    root.render(
      <StrictMode>
        <svg>
          <PlotMorphStage animate durationMs={140} kind="line" plot={PLOT} zeroY={200}>
            <PlotMorphLine
              key="s0:FALL25"
              path={lineD(couponS0)}
              points={couponS0}
              curve="linear"
              connectNulls={false}
              stroke="#111"
              strokeWidth={2}
              dataSeries={0}
            />
            <PlotMorphLine
              key="s1:VIP20"
              path={lineD(couponS1Gapped)}
              points={couponS1Gapped}
              curve="linear"
              connectNulls={false}
              stroke="#222"
              strokeWidth={2}
              dataSeries={1}
            />
          </PlotMorphStage>
        </svg>
      </StrictMode>,
    ),
  )

  const backPaths = [...container.querySelectorAll<SVGPathElement>('path[data-slot="chart-line"]')]
  expect(backPaths).toHaveLength(2)
  expect(firstY(backPaths[1]!)).toBe(200)
  expect(backPaths[1]!.getAttribute('d')?.match(/M/g)).toHaveLength(2)

  raf.step(70)
  expect(firstY(backPaths[1]!)).toBeLessThan(200)
  expect(firstY(backPaths[1]!)).toBeGreaterThan(150)

  raf.step(70)
  expect(firstY(backPaths[1]!)).toBe(150)
})
