import { describe, expect, test } from 'bun:test'
import type { EngineEvent } from '@etlo/engine'
import {
  subscribeEventStream,
  type EventChannel,
  type EventStreamPlatform,
  type LockManagerLike,
} from './event-stream-mux'

class FakeChannelHub {
  private readonly channels = new Map<string, Set<(data: unknown) => void>>()

  create = (name: string): EventChannel => {
    let listeners = this.channels.get(name)
    if (!listeners) {
      listeners = new Set()
      this.channels.set(name, listeners)
    }
    const local = new Set<(data: unknown) => void>()
    return {
      send: (message) => {
        for (const listener of listeners) {
          if (!local.has(listener)) listener(message)
        }
      },
      listen: (handler) => {
        listeners.add(handler)
        local.add(handler)
        return () => {
          listeners.delete(handler)
          local.delete(handler)
        }
      },
      close: () => {
        for (const listener of local) listeners.delete(listener)
        local.clear()
      },
    }
  }
}

class FakeLockManager implements LockManagerLike {
  private readonly queues = new Map<
    string,
    { run: () => Promise<void>; resolve: () => void; reject: (err: unknown) => void; signal?: AbortSignal }[]
  >()
  private readonly held = new Set<string>()

  request(name: string, options: { signal?: AbortSignal }, callback: () => Promise<void>): Promise<void> {
    if (options.signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
    return new Promise<void>((resolve, reject) => {
      let queue = this.queues.get(name)
      if (!queue) {
        queue = []
        this.queues.set(name, queue)
      }
      const entry = { run: callback, resolve, reject, signal: options.signal }
      queue.push(entry)
      options.signal?.addEventListener(
        'abort',
        () => {
          const idx = queue.indexOf(entry)
          if (idx >= 0) {
            queue.splice(idx, 1)
            reject(new DOMException('Aborted', 'AbortError'))
          }
        },
        { once: true },
      )
      this.pump(name)
    })
  }

  private pump(name: string) {
    if (this.held.has(name)) return
    const queue = this.queues.get(name)
    const next = queue?.shift()
    if (!next) return
    if (next.signal?.aborted) {
      this.pump(name)
      return
    }
    this.held.add(name)
    void next
      .run()
      .then(next.resolve, next.reject)
      .finally(() => {
        this.held.delete(name)
        this.pump(name)
      })
  }
}

class FakeClock {
  private time = 1_000
  private nextId = 1
  private readonly timers = new Map<number, { at: number; every: number | null; fn: () => void }>()

  now = () => this.time

  setTimeout = ((fn: () => void, ms = 0) => {
    const id = this.nextId++
    this.timers.set(id, { at: this.time + ms, every: null, fn })
    return id as unknown as ReturnType<typeof setTimeout>
  }) as unknown as typeof globalThis.setTimeout

  clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    this.timers.delete(id as unknown as number)
  }) as unknown as typeof globalThis.clearTimeout

  setInterval = ((fn: () => void, ms = 0) => {
    const id = this.nextId++
    this.timers.set(id, { at: this.time + ms, every: ms, fn })
    return id as unknown as ReturnType<typeof setInterval>
  }) as unknown as typeof globalThis.setInterval

  clearInterval = ((id: ReturnType<typeof setInterval>) => {
    this.timers.delete(id as unknown as number)
  }) as unknown as typeof globalThis.clearInterval

  advance(ms: number) {
    const target = this.time + ms
    for (;;) {
      let earliestId: number | null = null
      let earliestAt = target + 1
      for (const [id, entry] of this.timers) {
        if (entry.at <= target && entry.at < earliestAt) {
          earliestAt = entry.at
          earliestId = id
        }
      }
      if (earliestId === null) break
      const entry = this.timers.get(earliestId)
      if (!entry) continue
      this.time = entry.at
      if (entry.every !== null) entry.at += entry.every
      else this.timers.delete(earliestId)
      entry.fn()
    }
    this.time = target
  }
}

function fakeSseResponse(signal?: AbortSignal | null) {
  let enqueueChunk!: (text: string) => void
  let closeStream!: () => void
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      enqueueChunk = (text) => {
        try {
          controller.enqueue(encoder.encode(text) as Uint8Array<ArrayBuffer>)
        } catch {}
      }
      closeStream = () => {
        try {
          controller.close()
        } catch {}
      }
      signal?.addEventListener('abort', closeStream, { once: true })
    },
  })
  return {
    response: new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    pushEvent: (event: EngineEvent) => enqueueChunk(`data: ${JSON.stringify(event)}\n\n`),
    close: closeStream,
  }
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

describe('subscribeEventStream', () => {
  test('multiplexes SSE across tabs via Web Locks and fails over when leader closes', async () => {
    const hub = new FakeChannelHub()
    const locks = new FakeLockManager()
    const clock = new FakeClock()
    const streams: ReturnType<typeof fakeSseResponse>[] = []
    let fetchCalls = 0
    const fakeFetch = async (_url: string, init: RequestInit) => {
      fetchCalls++
      const sse = fakeSseResponse(init.signal)
      streams.push(sse)
      return sse.response
    }
    const platform: EventStreamPlatform = {
      fetch: fakeFetch,
      createChannel: hub.create,
      locks,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
    }

    const events1: EngineEvent[] = []
    const events2: EngineEvent[] = []
    const unsub1 = subscribeEventStream({
      getEndpoint: async () => ({ url: 'http://127.0.0.1:4242', headers: {} }),
      fetch: fakeFetch,
      onEvent: (ev) => events1.push(ev),
      onUnauthorized: () => {},
      platform,
    })
    const unsub2 = subscribeEventStream({
      getEndpoint: async () => ({ url: 'http://127.0.0.1:4242', headers: {} }),
      fetch: fakeFetch,
      onEvent: (ev) => events2.push(ev),
      onUnauthorized: () => {},
      platform,
    })

    await flushMicrotasks()
    expect(fetchCalls).toBe(1)

    const sample: EngineEvent = { type: 'data-changed', tables: ['models.deals'] }
    streams[0]?.pushEvent(sample)
    await flushMicrotasks()
    expect(events1).toEqual([sample])
    expect(events2).toEqual([sample])

    unsub1()
    await flushMicrotasks()
    expect(fetchCalls).toBe(2)

    const afterFailover: EngineEvent = { type: 'project-changed' }
    streams[1]?.pushEvent(afterFailover)
    await flushMicrotasks()
    expect(events2).toEqual([sample, afterFailover])
    expect(events1).toEqual([sample])

    unsub2()
  })

  test('scopes BroadcastChannel and lock per workspace URL so workspaces do not cross-talk', async () => {
    const hub = new FakeChannelHub()
    const locks = new FakeLockManager()
    const openedUrls: string[] = []
    const streams: ReturnType<typeof fakeSseResponse>[] = []
    const fakeFetch = async (url: string, init: RequestInit) => {
      openedUrls.push(url)
      const sse = fakeSseResponse(init.signal)
      streams.push(sse)
      return sse.response
    }
    const platform: EventStreamPlatform = { fetch: fakeFetch, createChannel: hub.create, locks }

    const alphaEvents: EngineEvent[] = []
    const betaEvents: EngineEvent[] = []
    const unsubA = subscribeEventStream({
      getEndpoint: async () => ({ url: 'http://localhost:3000/w/alpha', headers: {} }),
      fetch: fakeFetch,
      onEvent: (ev) => alphaEvents.push(ev),
      onUnauthorized: () => {},
      platform,
    })
    const unsubB = subscribeEventStream({
      getEndpoint: async () => ({ url: 'http://localhost:3000/w/beta', headers: {} }),
      fetch: fakeFetch,
      onEvent: (ev) => betaEvents.push(ev),
      onUnauthorized: () => {},
      platform,
    })

    await flushMicrotasks()
    expect(openedUrls).toEqual([
      'http://localhost:3000/w/alpha/api/events',
      'http://localhost:3000/w/beta/api/events',
    ])

    streams[0]?.pushEvent({ type: 'project-changed' })
    await flushMicrotasks()
    expect(alphaEvents).toHaveLength(1)
    expect(betaEvents).toHaveLength(0)

    unsubA()
    unsubB()
  })

  test('falls back to BroadcastChannel heartbeat election when navigator.locks is absent (LAN HTTP)', async () => {
    const hub = new FakeChannelHub()
    const clock = new FakeClock()
    const streams: ReturnType<typeof fakeSseResponse>[] = []
    let fetchCalls = 0
    const fakeFetch = async (_url: string, init: RequestInit) => {
      fetchCalls++
      const sse = fakeSseResponse(init.signal)
      streams.push(sse)
      return sse.response
    }

    const makePlatform = (tabId: string): EventStreamPlatform => ({
      fetch: fakeFetch,
      createChannel: hub.create,
      tabId,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
    })

    const eventsA: EngineEvent[] = []
    const eventsB: EngineEvent[] = []
    const unsubA = subscribeEventStream({
      getEndpoint: async () => ({ url: 'http://192.168.1.20:4242', headers: {} }),
      fetch: fakeFetch,
      onEvent: (ev) => eventsA.push(ev),
      onUnauthorized: () => {},
      electionDelayMs: 100,
      heartbeatMs: 500,
      staleLeaderMs: 1_200,
      platform: makePlatform('tab-a'),
    })

    await flushMicrotasks()
    clock.advance(100)
    await flushMicrotasks()
    expect(fetchCalls).toBe(1)

    const unsubB = subscribeEventStream({
      getEndpoint: async () => ({ url: 'http://192.168.1.20:4242', headers: {} }),
      fetch: fakeFetch,
      onEvent: (ev) => eventsB.push(ev),
      onUnauthorized: () => {},
      electionDelayMs: 100,
      heartbeatMs: 500,
      staleLeaderMs: 1_200,
      platform: makePlatform('tab-b'),
    })

    await flushMicrotasks()
    clock.advance(150)
    await flushMicrotasks()
    expect(fetchCalls).toBe(1)

    streams[0]?.pushEvent({ type: 'project-changed' })
    await flushMicrotasks()
    expect(eventsA).toHaveLength(1)
    expect(eventsB).toHaveLength(1)

    unsubA()
    clock.advance(100)
    await flushMicrotasks()
    expect(fetchCalls).toBe(2)

    unsubB()
  })

  test('aborts active SSE stream on pagehide/beforeunload without lingering retry', async () => {
    const clock = new FakeClock()
    const unloadHandlers = new Set<() => void>()
    let aborted = false
    let fetchCalls = 0
    const fakeFetch = async (_url: string, init: RequestInit) => {
      fetchCalls++
      const sse = fakeSseResponse(init.signal)
      init.signal?.addEventListener('abort', () => {
        aborted = true
      })
      return sse.response
    }

    const unsub = subscribeEventStream({
      getEndpoint: async () => ({ url: 'http://127.0.0.1:4242', headers: {} }),
      fetch: fakeFetch,
      onEvent: () => {},
      onUnauthorized: () => {},
      retryDelayMs: 10,
      platform: {
        fetch: fakeFetch,
        now: clock.now,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        setInterval: clock.setInterval,
        clearInterval: clock.clearInterval,
        onUnload: (handler) => {
          unloadHandlers.add(handler)
          return () => unloadHandlers.delete(handler)
        },
      },
    })

    await flushMicrotasks()
    expect(fetchCalls).toBe(1)
    expect(aborted).toBe(false)

    for (const handler of unloadHandlers) handler()
    clock.advance(100)
    await flushMicrotasks()
    expect(aborted).toBe(true)
    expect(fetchCalls).toBe(1)
    expect(unloadHandlers.size).toBe(0)
    unsub()
  })
})
