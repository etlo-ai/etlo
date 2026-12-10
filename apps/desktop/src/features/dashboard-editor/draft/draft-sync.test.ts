import { describe, expect, test } from 'bun:test'
import { startDraft } from '~/features/dashboard-editor/draft/draft'
import {
  createDraftSync,
  createKeptStackWriter,
  type TimerScheduler,
} from '~/features/dashboard-editor/draft/draft-sync'
import type { DashboardDef } from '~/lib/engine'

function fakeTimers() {
  let nextId = 1
  const scheduled = new Map<number, { callback: () => void; delayMs: number }>()
  const scheduler: TimerScheduler = {
    schedule: (callback, delayMs) => {
      const id = nextId++
      scheduled.set(id, { callback, delayMs })
      return id
    },
    cancel: (handle) => {
      scheduled.delete(handle as number)
    },
  }
  return {
    scheduler,
    pendingCount: () => scheduled.size,
    fireAll: () => {
      const entries = [...scheduled.entries()]
      scheduled.clear()
      for (const [, entry] of entries) entry.callback()
    },
  }
}

const dashboard = (title: string): DashboardDef => ({
  id: 'sales',
  title,
  blocks: [],
})

describe('createDraftSync', () => {
  test('debounces rapid sends so only the latest definition is written', async () => {
    const timers = fakeTimers()
    const written: string[] = []
    const errors: Error[] = []
    const sync = createDraftSync({
      delayMs: 250,
      onError: (error) => errors.push(error),
      timers: timers.scheduler,
    })

    const write = async (def: DashboardDef) => {
      written.push(def.title)
    }

    sync.send(dashboard('First'), write)
    sync.send(dashboard('Second'), write)
    expect(timers.pendingCount()).toBe(1)
    expect(written).toEqual([])

    timers.fireAll()
    await sync.flush()
    expect(written).toEqual(['Second'])
    expect(errors).toEqual([])
  })

  test('flush sends pending edits immediately and can use an override writer', async () => {
    const timers = fakeTimers()
    const written: string[] = []
    const sync = createDraftSync({
      delayMs: 250,
      onError: () => {},
      timers: timers.scheduler,
    })

    sync.send(dashboard('Queued'), async (def) => {
      written.push(`original:${def.title}`)
    })
    await sync.flush(async (def) => {
      written.push(`override:${def.title}`)
    })

    expect(timers.pendingCount()).toBe(0)
    expect(written).toEqual(['override:Queued'])
  })

  test('cancel drops pending writes and reports errors through onError without breaking the queue', async () => {
    const timers = fakeTimers()
    const written: string[] = []
    const errors: string[] = []
    const sync = createDraftSync({
      delayMs: 250,
      onError: (error) => errors.push(error.message),
      timers: timers.scheduler,
    })

    sync.send(dashboard('Dropped'), async (def) => {
      written.push(def.title)
    })
    sync.cancel()
    expect(timers.pendingCount()).toBe(0)
    await sync.flush()
    expect(written).toEqual([])

    sync.send(dashboard('Boom'), async () => {
      throw new Error('network failed')
    })
    await sync.flush()
    expect(errors).toEqual(['network failed'])

    sync.send(dashboard('Recovered'), async (def) => {
      written.push(def.title)
    })
    await sync.flush()
    expect(written).toEqual(['Recovered'])
  })

  test('dispose clears the pending timer without flushing', () => {
    const timers = fakeTimers()
    const sync = createDraftSync({
      delayMs: 250,
      onError: () => {},
      timers: timers.scheduler,
    })

    sync.send(dashboard('Pending'), async () => {})
    expect(timers.pendingCount()).toBe(1)
    sync.dispose()
    expect(timers.pendingCount()).toBe(0)
  })
})

describe('createKeptStackWriter', () => {
  test('debounces stack writes and lets clear cancel pending writes and store null', () => {
    const timers = fakeTimers()
    const writes: (string | null)[] = []
    const writer = createKeptStackWriter({
      delayMs: 250,
      write: (value) => writes.push(value),
      timers: timers.scheduler,
    })

    writer.schedule(startDraft(dashboard('One')))
    writer.schedule(startDraft(dashboard('Two')))
    expect(timers.pendingCount()).toBe(1)
    expect(writes).toEqual([])

    timers.fireAll()
    expect(writes).toHaveLength(1)
    expect(writes[0]).toContain('"Two"')

    writer.schedule(startDraft(dashboard('Three')))
    writer.clear()
    expect(timers.pendingCount()).toBe(0)
    expect(writes.at(-1)).toBeNull()
  })

  test('cancel stops a pending write without writing null', () => {
    const timers = fakeTimers()
    const writes: (string | null)[] = []
    const writer = createKeptStackWriter({
      delayMs: 250,
      write: (value) => writes.push(value),
      timers: timers.scheduler,
    })

    writer.schedule(startDraft(dashboard('Draft')))
    writer.cancel()
    expect(timers.pendingCount()).toBe(0)
    expect(writes).toEqual([])
  })
})
