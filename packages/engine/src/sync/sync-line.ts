export type Place = number

export type BrowserView = symbol

export const NO_BROWSER_VIEW = 'no browser view'

export const STOPPED_WHILE_QUEUED = 'stopped while queued'

const STARTS_WHEN_THE_OTHER_WEBSITE_SYNC_ENDS = 'Starts when the other website sync ends'

const startsWhenASyncEnds = (maxSyncs: number) =>
  maxSyncs === 1
    ? 'Starts when the sync running now ends'
    : `Starts when one of ${maxSyncs.toLocaleString()} running syncs ends`

export type EndTurn = () => void

export interface RunAtTheLine {
  place: Place
  browserView: BrowserView | typeof NO_BROWSER_VIEW
  stopAsked: Promise<void>
  queued: (startsWhen: string) => void
}

interface QueuedRun extends RunAtTheLine {
  saidToWaitFor: 'a sync turn' | 'the browser view' | 'nothing yet'
  turn: ReturnType<typeof Promise.withResolvers<EndTurn | typeof STOPPED_WHILE_QUEUED>>
}

export class SyncLine {
  private syncsRunning = 0
  private placesTaken = 0
  private readonly queuedByPlace: QueuedRun[] = []
  private readonly browserViewsInUse = new Set<BrowserView>()

  constructor(readonly maxSyncs: number) {}

  takePlace(): Place {
    return this.placesTaken++
  }

  turn(run: RunAtTheLine): Promise<EndTurn | typeof STOPPED_WHILE_QUEUED> {
    const waiting: QueuedRun = { ...run, saidToWaitFor: 'nothing yet', turn: Promise.withResolvers() }
    const behind = this.queuedByPlace.findIndex((other) => other.place > run.place)
    this.queuedByPlace.splice(behind < 0 ? this.queuedByPlace.length : behind, 0, waiting)
    void run.stopAsked.then(() => {
      if (this.removedFromTheLine(waiting)) waiting.turn.resolve(STOPPED_WHILE_QUEUED)
    })
    this.startThoseThatMay()
    return waiting.turn.promise
  }

  private startThoseThatMay() {
    for (let next = this.firstThatMayStart(); next; next = this.firstThatMayStart()) this.start(next)
    const refused = this.queuedByPlace.flatMap((run) => {
      try {
        this.sayWhenItStarts(run)
        return []
      } catch (error) {
        return [{ run, error }]
      }
    })
    for (const { run, error } of refused) {
      this.removedFromTheLine(run)
      run.turn.reject(error)
    }
  }

  private firstThatMayStart() {
    if (this.syncsRunning >= this.maxSyncs) return undefined
    return this.queuedByPlace.find((run) => !this.browserViewInUse(run))
  }

  private start(run: QueuedRun) {
    this.removedFromTheLine(run)
    this.syncsRunning++
    if (run.browserView !== NO_BROWSER_VIEW) this.browserViewsInUse.add(run.browserView)
    run.turn.resolve(() => this.end(run))
  }

  private end(run: QueuedRun) {
    this.syncsRunning--
    if (run.browserView !== NO_BROWSER_VIEW) this.browserViewsInUse.delete(run.browserView)
    this.startThoseThatMay()
  }

  private sayWhenItStarts(run: QueuedRun) {
    const waitsFor = this.browserViewInUse(run) ? 'the browser view' : 'a sync turn'
    if (run.saidToWaitFor === waitsFor) return
    run.saidToWaitFor = waitsFor
    run.queued(
      waitsFor === 'the browser view'
        ? STARTS_WHEN_THE_OTHER_WEBSITE_SYNC_ENDS
        : startsWhenASyncEnds(this.maxSyncs),
    )
  }

  private browserViewInUse(run: QueuedRun) {
    return run.browserView !== NO_BROWSER_VIEW && this.browserViewsInUse.has(run.browserView)
  }

  private removedFromTheLine(run: QueuedRun) {
    const index = this.queuedByPlace.indexOf(run)
    if (index < 0) return false
    this.queuedByPlace.splice(index, 1)
    return true
  }
}
