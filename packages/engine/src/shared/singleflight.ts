interface InFlightEntry<T> {
  readonly controller: AbortController
  readonly promise: Promise<T>
  waiters: number
}

export class AbortableSingleflight<T> {
  private readonly entries = new Map<string, InFlightEntry<T>>()

  constructor(private readonly abortedValue: T) {}

  run(
    key: string,
    signal: AbortSignal | undefined,
    work: (sharedSignal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted) return Promise.resolve(this.abortedValue)
    let entry = this.entries.get(key)
    if (!entry) {
      const controller = new AbortController()
      const created: InFlightEntry<T> = {
        controller,
        waiters: 0,
        promise: work(controller.signal).finally(() => {
          if (this.entries.get(key) === created) this.entries.delete(key)
        }),
      }
      this.entries.set(key, created)
      entry = created
    }
    return this.attach(entry, signal)
  }

  private attach(entry: InFlightEntry<T>, signal: AbortSignal | undefined): Promise<T> {
    entry.waiters++
    if (!signal) {
      return entry.promise.finally(() => {
        entry.waiters--
      })
    }
    return new Promise<T>((resolve) => {
      let settled = false
      const onAbort = () => {
        if (settled) return
        settled = true
        entry.waiters--
        if (entry.waiters <= 0) entry.controller.abort()
        resolve(this.abortedValue)
      }
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      void entry.promise.then((outcome) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        entry.waiters--
        resolve(outcome)
      })
    })
  }
}
