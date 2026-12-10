import { describe, expect, test } from 'bun:test'
import type { DuckDBConnection } from '@duckdb/node-api'
import { ReadPool } from './read-pool.ts'

interface PoolModelState {
  activeSlots: number
  waiters: number
  opening: number
  running: number
  idle: number
  openConns: number
  drainDepth: number
  closed: boolean
  ranAfterClose: boolean
}

const MAX_ACTIVE = 2
const MAX_IDLE = 1
const MAX_WAITERS = 2
const MAX_DRAINS = 2

function serialize(s: PoolModelState): string {
  return `${s.activeSlots},${s.waiters},${s.opening},${s.running},${s.idle},${s.openConns},${s.drainDepth},${s.closed ? 1 : 0},${s.ranAfterClose ? 1 : 0}`
}

function releaseSlotModel(s: PoolModelState): PoolModelState {
  if (s.waiters > 0) {
    if (s.closed) return { ...s, activeSlots: s.activeSlots - 1, waiters: s.waiters - 1 }
    if (s.idle > 0) return { ...s, waiters: s.waiters - 1, idle: s.idle - 1, running: s.running + 1 }
    return { ...s, waiters: s.waiters - 1, opening: s.opening + 1 }
  }
  return { ...s, activeSlots: s.activeSlots - 1 }
}

function finishReader(s: PoolModelState, tainted: boolean): PoolModelState {
  const mustClose = s.closed || s.drainDepth > 0 || tainted || s.idle >= MAX_IDLE
  const afterReturn: PoolModelState = mustClose
    ? { ...s, running: s.running - 1, openConns: s.openConns - 1 }
    : { ...s, running: s.running - 1, idle: s.idle + 1 }
  return releaseSlotModel(afterReturn)
}

function transitions(s: PoolModelState): { action: string; next: PoolModelState }[] {
  const out: { action: string; next: PoolModelState }[] = []

  if (!s.closed && s.activeSlots + s.waiters < MAX_ACTIVE + MAX_WAITERS) {
    if (s.activeSlots < MAX_ACTIVE) {
      if (s.idle > 0) {
        out.push({
          action: 'use_idle',
          next: { ...s, activeSlots: s.activeSlots + 1, idle: s.idle - 1, running: s.running + 1 },
        })
      } else {
        out.push({
          action: 'use_open',
          next: { ...s, activeSlots: s.activeSlots + 1, opening: s.opening + 1 },
        })
      }
    } else if (s.waiters < MAX_WAITERS) {
      out.push({ action: 'use_wait', next: { ...s, waiters: s.waiters + 1 } })
    }
  }

  if (s.opening > 0) {
    if (s.closed) {
      out.push({
        action: 'open_ok_after_close',
        next: releaseSlotModel({ ...s, opening: s.opening - 1 }),
      })
    } else {
      out.push({
        action: 'open_ok',
        next: { ...s, opening: s.opening - 1, running: s.running + 1, openConns: s.openConns + 1 },
      })
    }
    out.push({
      action: 'open_fail',
      next: releaseSlotModel({ ...s, opening: s.opening - 1 }),
    })
  }

  if (s.running > 0) {
    out.push({ action: 'finish_ok', next: finishReader(s, false) })
    out.push({ action: 'finish_tainted', next: finishReader(s, true) })
  }

  if (s.drainDepth < MAX_DRAINS) {
    out.push({
      action: 'drain_start',
      next: { ...s, drainDepth: s.drainDepth + 1, openConns: s.openConns - s.idle, idle: 0 },
    })
  }

  if (s.drainDepth > 0 && s.opening === 0 && s.running === 0 && s.waiters === 0) {
    out.push({ action: 'drain_end', next: { ...s, drainDepth: s.drainDepth - 1 } })
  }

  if (!s.closed) {
    out.push({
      action: 'close',
      next: { ...s, closed: true, waiters: 0, openConns: s.openConns - s.idle, idle: 0 },
    })
  }

  return out
}

function checkInvariants(s: PoolModelState): string | null {
  if (s.activeSlots < 0 || s.activeSlots > MAX_ACTIVE) return `activeSlots out of bounds: ${s.activeSlots}`
  if (s.idle < 0 || s.idle > MAX_IDLE) return `idle out of bounds: ${s.idle}`
  if (s.activeSlots !== s.opening + s.running) {
    return `slot conservation broken: activeSlots=${s.activeSlots} opening=${s.opening} running=${s.running}`
  }
  if (s.openConns !== s.running + s.idle) {
    return `connection leak/underflow: openConns=${s.openConns} running=${s.running} idle=${s.idle}`
  }
  if (s.waiters > 0 && s.activeSlots < MAX_ACTIVE) return `starved waiter with free slot`
  if (s.closed && s.waiters > 0) return `waiters survived close`
  if (s.closed && s.idle > 0) return `idle connections survived close`
  if (s.closed && s.opening === 0 && s.running === 0 && s.openConns !== 0) {
    return `connections leaked after close drained`
  }
  if (s.ranAfterClose) return `reader ran after close`
  return null
}

function fakeConn(tracker: { opened: number; closed: number }): DuckDBConnection {
  tracker.opened += 1
  return {
    closeSync: () => {
      tracker.closed += 1
    },
  } as unknown as DuckDBConnection
}

describe('ReadPool formal model & concurrency races', () => {
  test('micro-BFS proves zero connection leaks, slot conservation, and clean close/drain across all reachable states', () => {
    const start: PoolModelState = {
      activeSlots: 0,
      waiters: 0,
      opening: 0,
      running: 0,
      idle: 0,
      openConns: 0,
      drainDepth: 0,
      closed: false,
      ranAfterClose: false,
    }
    const visited = new Set<string>([serialize(start)])
    const queue: { state: PoolModelState; trace: string[] }[] = [{ state: start, trace: [] }]
    let edges = 0

    while (queue.length > 0) {
      const current = queue.shift()!
      const violation = checkInvariants(current.state)
      if (violation) {
        throw new Error(`Invariant failed (${violation}) after trace: ${current.trace.join(' -> ')}`)
      }
      for (const { action, next } of transitions(current.state)) {
        edges += 1
        const key = serialize(next)
        if (!visited.has(key)) {
          visited.add(key)
          queue.push({ state: next, trace: [...current.trace, action] })
        }
      }
    }

    expect(visited.size).toBeGreaterThan(20)
    expect(edges).toBeGreaterThan(visited.size)
  })

  test('closes a connection opened concurrently with close() without invoking fn', async () => {
    const tracker = { opened: 0, closed: 0 }
    const openStarted = Promise.withResolvers<void>()
    const openGate = Promise.withResolvers<void>()
    const pool = new ReadPool(
      async () => {
        openStarted.resolve()
        await openGate.promise
        return fakeConn(tracker)
      },
      2,
      4,
      2,
    )
    let fnCalled = false

    const pendingUse = pool.use(async () => {
      fnCalled = true
      return 42
    })
    await openStarted.promise
    const closing = pool.close()
    openGate.resolve()

    await expect(pendingUse).rejects.toThrow('Warehouse is closed')
    await closing
    expect(fnCalled).toBe(false)
    expect(tracker.opened).toBe(1)
    expect(tracker.closed).toBe(1)
  })

  test('overlapping drain() calls wait for late in-flight work and leave zero open idle readers', async () => {
    const tracker = { opened: 0, closed: 0 }
    const pool = new ReadPool(async () => fakeConn(tracker), 4, 4, 4)
    const gateA = Promise.withResolvers<void>()
    const gateB = Promise.withResolvers<void>()

    const workA = pool.use(() => gateA.promise)
    const drain1 = pool.drain()
    const drain2 = pool.drain()
    const workB = pool.use(() => gateB.promise)

    gateA.resolve()
    await workA
    await Promise.resolve()

    let drain1Done = false
    void drain1.then(() => {
      drain1Done = true
    })
    await Promise.resolve()
    expect(drain1Done).toBe(false)

    gateB.resolve()
    await Promise.all([workB, drain1, drain2])
    expect(pool.activeCount).toBe(0)
    expect(tracker.opened).toBe(tracker.closed)
  })
})
