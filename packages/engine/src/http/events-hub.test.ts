import { describe, expect, test } from 'bun:test'
import type { Accounts } from '../auth/accounts.ts'
import type { Authenticator, Principal } from '../auth/principal.ts'
import type { Engine } from '../engine.ts'
import type { EngineEvent } from '../shared/types.ts'
import { until } from '../testing/harness.ts'
import { EventsBroadcastHub } from './events-hub.ts'
import { createEventsResponse } from './events-http.ts'

const viewer: Principal = { subject: { id: 'u1', name: 'Viewer' }, role: 'viewer' }
const decoder = new TextDecoder()

function makeFakeEngine() {
  let emitToHub: ((event: EngineEvent) => void) | undefined
  let subscribes = 0
  let unsubscribes = 0
  const engine = {
    subscribe(_principal: Principal, listener: (event: EngineEvent) => void) {
      subscribes++
      emitToHub = listener
      return () => {
        unsubscribes++
      }
    },
  } as unknown as Engine
  return {
    engine,
    emit: (event: EngineEvent) => emitToHub?.(event),
    counts: () => ({ subscribes, unsubscribes }),
  }
}

describe('EventsBroadcastHub & createEventsResponse', () => {
  test('serializes once for all subscribers and flushes coalesced sync progress before terminal events', () => {
    const fake = makeFakeEngine()
    const hub = new EventsBroadcastHub(fake.engine, undefined, 60_000)
    const receivedA: Uint8Array[] = []
    const receivedB: Uint8Array[] = []
    const unsubA = hub.add(viewer, {
      enqueue: (chunk) => receivedA.push(chunk),
      recheck: async () => true,
      close: () => {},
    })
    const unsubB = hub.add(viewer, {
      enqueue: (chunk) => receivedB.push(chunk),
      recheck: async () => true,
      close: () => {},
    })

    expect(fake.counts().subscribes).toBe(1)

    fake.emit({ type: 'sync', sourceId: 'pg', status: 'running', stream: 'orders', message: '1' })
    fake.emit({ type: 'sync', sourceId: 'pg', status: 'running', stream: 'orders', message: '2' })
    fake.emit({ type: 'sync', sourceId: 'pg', status: 'running', stream: 'orders', message: '3' })
    fake.emit({ type: 'sync', sourceId: 'pg', status: 'succeeded', message: 'done' })

    expect(receivedA.length).toBe(4)
    expect(receivedB.length).toBe(4)
    expect(receivedA[1]).toBe(receivedB[1])
    expect(receivedA[2]).toBe(receivedB[2])
    expect(receivedA[3]).toBe(receivedB[3])
    expect(decoder.decode(receivedA[1])).toContain('"message":"1"')
    expect(decoder.decode(receivedA[2])).toContain('"message":"3"')
    expect(decoder.decode(receivedA[3])).toContain('"status":"succeeded"')

    unsubA()
    expect(fake.counts().unsubscribes).toBe(0)
    unsubB()
    expect(fake.counts().unsubscribes).toBe(1)
  })

  test('replays active agent-turn to late subscribers, clears on completion, and isolates per-source progress history', async () => {
    const fake = makeFakeEngine()
    let onMembersChange: (() => void) | undefined
    const fakeAccounts = {
      members: {
        onChange(fn: () => void) {
          onMembersChange = fn
          return () => {
            onMembersChange = undefined
          }
        },
      },
    } as unknown as Accounts
    const hub = new EventsBroadcastHub(fake.engine, fakeAccounts, 20)

    const framesA: string[] = []
    let rechecksA = 0
    const unsubA = hub.add(viewer, {
      enqueue: (chunk) => framesA.push(decoder.decode(chunk)),
      recheck: async () => {
        rechecksA += 1
        return true
      },
      close: () => {},
    })

    fake.emit({ type: 'agent-turn', status: 'started', by: viewer.subject })
    const framesLate: string[] = []
    const unsubLate = hub.add(viewer, {
      enqueue: (chunk) => framesLate.push(decoder.decode(chunk)),
      recheck: async () => false,
      close: () => {},
    })
    expect(framesLate.some((f) => f.includes('"type":"agent-turn"') && f.includes('"started"'))).toBe(true)

    fake.emit({ type: 'agent-turn', status: 'ended', by: viewer.subject })
    const framesAfterFinish: string[] = []
    const unsubAfter = hub.add(viewer, {
      enqueue: (chunk) => framesAfterFinish.push(decoder.decode(chunk)),
      recheck: async () => true,
      close: () => {},
    })
    expect(framesAfterFinish.some((f) => f.includes('"agent-turn"'))).toBe(false)

    onMembersChange?.()
    expect(framesA.some((f) => f.includes('"members-changed"'))).toBe(true)
    expect(rechecksA).toBeGreaterThanOrEqual(1)
    await Promise.resolve()

    fake.emit({ type: 'sync', sourceId: 'srcA', status: 'running', stream: 's1', message: 'a1' })
    fake.emit({ type: 'sync', sourceId: 'srcB', status: 'running', stream: 's1', message: 'b1' })
    fake.emit({ type: 'sync', sourceId: 'srcA', status: 'succeeded', message: 'a-done' })
    const beforeNextA = framesA.length
    fake.emit({ type: 'sync', sourceId: 'srcA', status: 'running', stream: 's1', message: 'a2-immediate' })
    expect(framesA.length).toBe(beforeNextA + 1)
    expect(framesA[framesA.length - 1]).toContain('a2-immediate')

    const beforeNextB = framesA.length
    fake.emit({ type: 'sync', sourceId: 'srcB', status: 'running', stream: 's1', message: 'b2-coalesced' })
    expect(framesA.length).toBe(beforeNextB)

    const origNow = performance.now.bind(performance)
    const baseNow = origNow()
    performance.now = () => baseNow + 1_000
    try {
      fake.emit({ type: 'sync', sourceId: 'srcB', status: 'running', stream: 's1', message: 'b3-supersedes' })
      fake.emit({ type: 'sync', sourceId: 'srcB', status: 'succeeded', message: 'b-done' })
    } finally {
      performance.now = origNow
    }
    const bFrames = framesA.slice(beforeNextB)
    expect(bFrames.some((f) => f.includes('b3-supersedes'))).toBe(true)
    expect(bFrames.some((f) => f.includes('b2-coalesced'))).toBe(false)

    await until(
      () => framesA.some((f) => f.includes(': ping')),
      (seen) => seen,
    )
    expect(framesLate.some((f) => f.includes(': ping'))).toBe(false)

    unsubA()
    unsubLate()
    unsubAfter()
  })

  test('createEventsResponse handles SSE delivery, transient recheck errors, revoked sessions, and stream cancellation', async () => {
    const fake = makeFakeEngine()
    const hub = new EventsBroadcastHub(fake.engine, undefined, 15)
    let authResult: Principal | null | 'throw' = 'throw'
    const ac = new AbortController()
    const req = new Request('http://etlo.local/api/events', { signal: ac.signal })
    const res = createEventsResponse({
      engine: fake.engine,
      principal: viewer,
      request: req,
      server: { timeout: () => {} },
      authenticator: {} as Authenticator,
      credential: req,
      accounts: undefined,
      cors: { 'x-cors': '1' },
      pingEveryMs: 15,
      hub,
      principalIfAny: async () => {
        if (authResult === 'throw') throw new Error('transient')
        return authResult
      },
    })

    expect(res.headers.get('content-type')).toBe('text/event-stream')
    expect(res.headers.get('x-cors')).toBe('1')
    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(decoder.decode(first.value)).toBe(': connected\n\n')

    const second = await reader.read()
    expect(decoder.decode(second.value)).toBe(': ping\n\n')

    authResult = null
    const end = await reader.read()
    expect(end.done).toBe(true)
    const unsubsAfterEnd = fake.counts().unsubscribes
    ac.abort()
    await reader.cancel()
    expect(fake.counts().unsubscribes).toBe(unsubsAfterEnd)

    const ac2 = new AbortController()
    const req2 = new Request('http://etlo.local/api/events', { signal: ac2.signal })
    const res2 = createEventsResponse({
      engine: fake.engine,
      principal: viewer,
      request: req2,
      server: { timeout: () => {} },
      authenticator: {} as Authenticator,
      credential: req2,
      accounts: undefined,
      cors: {},
      pingEveryMs: 60_000,
      hub,
      principalIfAny: async () => viewer,
    })
    await res2.body!.cancel()
    expect(fake.counts().unsubscribes).toBe(unsubsAfterEnd + 1)
  })

  test('gates outbound engine events while membership recheck is in flight so revoked subscribers never see post-revocation events', async () => {
    const fake = makeFakeEngine()
    let onMembersChange: (() => void) | undefined
    const fakeAccounts = {
      members: {
        onChange(fn: () => void) {
          onMembersChange = fn
          return () => {
            onMembersChange = undefined
          }
        },
      },
    } as unknown as Accounts
    const hub = new EventsBroadcastHub(fake.engine, fakeAccounts, 60_000)

    let releaseOwner = () => {}
    let releaseRevoked = () => {}
    const ownerRecheck = new Promise<boolean>((resolve) => {
      releaseOwner = () => resolve(true)
    })
    const revokedRecheck = new Promise<boolean>((resolve) => {
      releaseRevoked = () => resolve(false)
    })

    const ownerFrames: string[] = []
    const revokedFrames: string[] = []
    const unsubOwner = hub.add(viewer, {
      enqueue: (chunk) => ownerFrames.push(decoder.decode(chunk)),
      recheck: () => ownerRecheck,
      close: () => {},
    })
    const unsubRevoked = hub.add(viewer, {
      enqueue: (chunk) => revokedFrames.push(decoder.decode(chunk)),
      recheck: () => revokedRecheck,
      close: () => {},
    })

    onMembersChange?.()
    fake.emit({ type: 'project-changed', scopes: ['models'] })
    fake.emit({ type: 'sync', sourceId: 'pg', status: 'succeeded', message: 'done' })

    expect(ownerFrames.some((f) => f.includes('project-changed'))).toBe(false)
    expect(revokedFrames.some((f) => f.includes('project-changed'))).toBe(false)

    releaseOwner()
    releaseRevoked()
    await Promise.all([ownerRecheck, revokedRecheck])
    await Promise.resolve()

    expect(ownerFrames.some((f) => f.includes('project-changed'))).toBe(true)
    expect(ownerFrames.some((f) => f.includes('"status":"succeeded"'))).toBe(true)
    expect(revokedFrames.some((f) => f.includes('project-changed'))).toBe(false)
    expect(revokedFrames.some((f) => f.includes('"status":"succeeded"'))).toBe(false)

    unsubOwner()
    unsubRevoked()
  })

  test('ignores stale overlapping rechecks and clears pending recheck gates on unsubscribe', async () => {
    const fake = makeFakeEngine()
    let onMembersChange: (() => void) | undefined
    const fakeAccounts = {
      members: {
        onChange(fn: () => void) {
          onMembersChange = fn
          return () => {
            onMembersChange = undefined
          }
        },
      },
    } as unknown as Accounts
    const hub = new EventsBroadcastHub(fake.engine, fakeAccounts, 60_000)

    const recheckResolvers: ((alive: boolean) => void)[] = []
    const frames: string[] = []
    const subscriber = {
      enqueue: (chunk: Uint8Array) => frames.push(decoder.decode(chunk)),
      recheck: () =>
        new Promise<boolean>((resolve) => {
          recheckResolvers.push(resolve)
        }),
      close: () => {},
    }
    const keeper = {
      enqueue: () => {},
      recheck: async () => true,
      close: () => {},
    }

    const unsubKeeper = hub.add(viewer, keeper)
    const unsub1 = hub.add(viewer, subscriber)

    onMembersChange?.()
    fake.emit({ type: 'project-changed', scopes: ['models'] })
    onMembersChange?.()
    expect(recheckResolvers.length).toBe(2)

    recheckResolvers[0]!(true)
    await Promise.resolve()
    expect(frames.some((f) => f.includes('project-changed'))).toBe(false)

    recheckResolvers[1]!(false)
    await Promise.resolve()
    expect(frames.some((f) => f.includes('project-changed'))).toBe(false)

    onMembersChange?.()
    expect(recheckResolvers.length).toBe(3)
    unsub1()

    const unsub2 = hub.add(viewer, subscriber)
    fake.emit({ type: 'project-changed', scopes: ['dashboards'] })
    expect(frames.some((f) => f.includes('"dashboards"'))).toBe(true)

    recheckResolvers[2]!(true)
    await Promise.resolve()
    unsub2()
    unsubKeeper()
  })
})
