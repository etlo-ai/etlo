import { expect, test } from 'bun:test'
import {
  NO_BROWSER_VIEW,
  STOPPED_WHILE_QUEUED,
  SyncLine,
  type BrowserView,
  type EndTurn,
} from './sync-line.ts'

interface RunAsked {
  said: string[]
  stop: () => Promise<void>
  end: () => void
  reachTheLine: (browserView?: BrowserView) => Promise<void>
}

class Runs {
  readonly started: string[] = []
  readonly stoppedWhileQueued: string[] = []

  constructor(private readonly line: SyncLine) {}

  ask(name: string, queued: (startsWhen: string) => void = () => {}): RunAsked {
    const stopAsked = Promise.withResolvers<void>()
    const said: string[] = []
    let endTurn: EndTurn | undefined
    const place = this.line.takePlace()
    return {
      said,
      stop: () => {
        stopAsked.resolve()
        return stopAsked.promise
      },
      end: () => {
        if (!endTurn) throw new Error(`${name} has no turn to end`)
        endTurn()
      },
      reachTheLine: async (browserView) => {
        const turn = await this.line.turn({
          place,
          browserView: browserView ?? NO_BROWSER_VIEW,
          stopAsked: stopAsked.promise,
          queued: (startsWhen) => {
            said.push(startsWhen)
            queued(startsWhen)
          },
        })
        if (turn === STOPPED_WHILE_QUEUED) {
          this.stoppedWhileQueued.push(name)
          return
        }
        endTurn = turn
        this.started.push(name)
      },
    }
  }

  atTheLine(name: string, browserView?: BrowserView) {
    const run = this.ask(name)
    return { ...run, leftTheLine: run.reachTheLine(browserView) }
  }
}

test('a run past maxSyncs is queued, says when it starts, and starts when a running one ends', async () => {
  const runs = new Runs(new SyncLine(2))
  const a = runs.atTheLine('a')
  const b = runs.atTheLine('b')
  const c = runs.atTheLine('c')
  await Promise.all([a.leftTheLine, b.leftTheLine])
  expect(runs.started).toEqual(['a', 'b'])
  expect(a.said).toEqual([])
  expect(c.said).toEqual(['Starts when one of 2 running syncs ends'])

  b.end()
  await c.leftTheLine
  expect(runs.started).toEqual(['a', 'b', 'c'])
})

test('with one sync at a time, a queued run names the sync running now', () => {
  const runs = new Runs(new SyncLine(1))
  runs.atTheLine('a')
  const b = runs.atTheLine('b')
  expect(b.said).toEqual(['Starts when the sync running now ends'])
})

test('queued runs start by the place they took, whatever order they reached the line in', async () => {
  const runs = new Runs(new SyncLine(1))
  const a = runs.atTheLine('a')
  const b = runs.ask('b')
  const c = runs.ask('c')
  const d = runs.ask('d')
  const queued = [d.reachTheLine(), c.reachTheLine(), b.reachTheLine()]
  await a.leftTheLine

  a.end()
  await Promise.race(queued)
  expect(runs.started).toEqual(['a', 'b'])
  b.end()
  await Promise.race(queued.slice(0, 2))
  expect(runs.started).toEqual(['a', 'b', 'c'])
  c.end()
  await queued[0]
  expect(runs.started).toEqual(['a', 'b', 'c', 'd'])
})

test('a website sync waits for its browser view while a later sync takes the free turn', async () => {
  const runs = new Runs(new SyncLine(2))
  const browserView = Symbol('browser view')
  const siteA = runs.atTheLine('site a', browserView)
  const siteB = runs.atTheLine('site b', browserView)
  const c = runs.atTheLine('c')
  await Promise.all([siteA.leftTheLine, c.leftTheLine])
  expect(runs.started).toEqual(['site a', 'c'])
  expect(siteB.said).toEqual(['Starts when the other website sync ends'])

  siteA.end()
  await siteB.leftTheLine
  expect(runs.started).toEqual(['site a', 'c', 'site b'])
})

test('a website sync queued for the browser view keeps its place ahead of a run asked for later', async () => {
  const runs = new Runs(new SyncLine(1))
  const browserView = Symbol('browser view')
  const siteA = runs.atTheLine('site a', browserView)
  const siteB = runs.atTheLine('site b', browserView)
  const c = runs.atTheLine('c')
  await siteA.leftTheLine

  siteA.end()
  await Promise.race([siteB.leftTheLine, c.leftTheLine])
  expect(runs.started).toEqual(['site a', 'site b'])
  siteB.end()
  await c.leftTheLine
  expect(runs.started).toEqual(['site a', 'site b', 'c'])
})

test('a queued website sync says so again once its browser view is free and the sync turns are not', async () => {
  const runs = new Runs(new SyncLine(2))
  const browserView = Symbol('browser view')
  const siteA = runs.atTheLine('site a', browserView)
  runs.atTheLine('b')
  const c = runs.atTheLine('c')
  const siteD = runs.atTheLine('site d', browserView)
  expect(siteD.said).toEqual(['Starts when the other website sync ends'])
  await siteA.leftTheLine

  siteA.end()
  await c.leftTheLine
  expect(runs.started).toEqual(['site a', 'b', 'c'])
  expect(siteD.said).toEqual([
    'Starts when the other website sync ends',
    'Starts when one of 2 running syncs ends',
  ])
})

test('website syncs with different browser views share the sync turns and nothing else', async () => {
  const runs = new Runs(new SyncLine(2))
  const siteA = runs.atTheLine('site a', Symbol('browser view of one workspace'))
  const siteB = runs.atTheLine('site b', Symbol('browser view of another workspace'))
  const siteC = runs.atTheLine('site c', Symbol('browser view of a third workspace'))
  await Promise.all([siteA.leftTheLine, siteB.leftTheLine])
  expect(runs.started).toEqual(['site a', 'site b'])
  expect(siteC.said).toEqual(['Starts when one of 2 running syncs ends'])
})

test('a run stopped while queued leaves the line, and the run behind it starts in its place', async () => {
  const runs = new Runs(new SyncLine(1))
  const a = runs.atTheLine('a')
  const b = runs.atTheLine('b')
  const c = runs.atTheLine('c')

  await b.stop()
  await Promise.all([a.leftTheLine, b.leftTheLine])
  expect(runs.stoppedWhileQueued).toEqual(['b'])
  a.end()
  await c.leftTheLine
  expect(runs.started).toEqual(['a', 'c'])
})

test('a run asked to stop before it reached the line starts when a turn is free, and leaves when none is', async () => {
  const runs = new Runs(new SyncLine(1))
  const a = runs.ask('a')
  await a.stop()
  const b = runs.ask('b')
  await b.stop()
  await Promise.all([a.reachTheLine(), b.reachTheLine()])
  expect(runs.started).toEqual(['a'])
  expect(runs.stoppedWhileQueued).toEqual(['b'])
})

test('a run stopped once its turn came keeps the turn until it ends it', async () => {
  const runs = new Runs(new SyncLine(1))
  const a = runs.atTheLine('a')
  const b = runs.atTheLine('b')
  await a.leftTheLine

  await a.stop()
  a.end()
  await b.leftTheLine
  const c = runs.atTheLine('c')
  expect(runs.started).toEqual(['a', 'b'])
  expect(runs.stoppedWhileQueued).toEqual([])
  expect(c.said).toEqual(['Starts when the sync running now ends'])
})

test('a run whose queued message throws leaves the line with that error, and the runs around it go on', async () => {
  const runs = new Runs(new SyncLine(1))
  const a = runs.atTheLine('a')
  const b = runs.ask('b', () => {
    throw new Error('a listener threw')
  })
  const refused = b.reachTheLine()
  const c = runs.atTheLine('c')
  await expect(refused).rejects.toThrow('a listener threw')
  await a.leftTheLine

  a.end()
  await c.leftTheLine
  expect(runs.started).toEqual(['a', 'c'])
})

test('a queued message that throws as another run ends its turn leaves that run ended and the line moving', async () => {
  const runs = new Runs(new SyncLine(2))
  const browserView = Symbol('browser view')
  const siteA = runs.atTheLine('site a', browserView)
  const b = runs.atTheLine('b')
  const c = runs.atTheLine('c')
  const messages: string[] = []
  const siteD = runs.ask('site d', (startsWhen) => {
    messages.push(startsWhen)
    if (messages.length === 2) throw new Error('a listener threw')
  })
  const refused = siteD.reachTheLine(browserView)
  await Promise.all([siteA.leftTheLine, b.leftTheLine])

  siteA.end()
  await expect(refused).rejects.toThrow('a listener threw')
  await c.leftTheLine
  b.end()
  c.end()
  const siteE = runs.atTheLine('site e', browserView)
  await siteE.leftTheLine
  expect(runs.started).toEqual(['site a', 'b', 'c', 'site e'])
})
