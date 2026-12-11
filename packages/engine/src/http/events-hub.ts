import type { Accounts } from '../auth/accounts.ts'
import type { Principal } from '../auth/principal.ts'
import type { Engine } from '../engine.ts'
import type { EngineEvent } from '../shared/types.ts'

const PROGRESS_COALESCE_MS = 250
const encoder = new TextEncoder()
const CONNECTED_FRAME = encoder.encode(': connected\n\n')
const PING_FRAME = encoder.encode(': ping\n\n')
const MEMBERS_CHANGED_FRAME = encoder.encode('data: {"type":"members-changed"}\n\n')

export interface EventsSubscriber {
  enqueue(chunk: Uint8Array): void
  recheck(): Promise<boolean>
  close(): void
}

function encodeEvent(event: EngineEvent): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(event)}\n\n`)
}

function isCoalescableProgress(event: EngineEvent): boolean {
  return event.type === 'sync' && event.status === 'running' && event.queued !== true
}

export class EventsBroadcastHub {
  private readonly subscribers = new Set<EventsSubscriber>()
  private readonly recheckGates = new Map<EventsSubscriber, { token: number; queued: Uint8Array[] }>()
  private readonly pendingProgress = new Map<string, EngineEvent>()
  private readonly lastProgressAt = new Map<string, number>()
  private recheckToken = 0
  private progressTimer: ReturnType<typeof setTimeout> | undefined
  private pingTimer: ReturnType<typeof setInterval> | undefined
  private unsubscribeEngine: (() => void) | undefined
  private unsubscribeMembers: (() => void) | undefined
  private activeTurn: Uint8Array | null = null

  constructor(
    private readonly engine: Engine,
    private readonly accounts: Accounts | undefined,
    private readonly pingEveryMs: number,
  ) {}

  add(principal: Principal, subscriber: EventsSubscriber): () => void {
    const first = this.subscribers.size === 0
    this.subscribers.add(subscriber)
    subscriber.enqueue(CONNECTED_FRAME)
    if (first) {
      this.start(principal)
    } else if (this.activeTurn !== null) {
      subscriber.enqueue(this.activeTurn)
    }
    return () => {
      this.subscribers.delete(subscriber)
      this.recheckGates.delete(subscriber)
      if (this.subscribers.size === 0) this.stop()
    }
  }

  private start(principal: Principal) {
    this.unsubscribeEngine = this.engine.subscribe(principal, (event) => this.onEngineEvent(event))
    this.unsubscribeMembers = this.accounts?.members.onChange(() => {
      this.broadcastBytes(MEMBERS_CHANGED_FRAME)
      for (const subscriber of this.subscribers) this.gateAndRecheck(subscriber)
    })
    this.pingTimer = setInterval(() => {
      for (const subscriber of this.subscribers) {
        void subscriber.recheck().then((alive) => {
          if (alive && this.subscribers.has(subscriber)) subscriber.enqueue(PING_FRAME)
        })
      }
    }, this.pingEveryMs)
  }

  private gateAndRecheck(subscriber: EventsSubscriber) {
    const token = ++this.recheckToken
    const existing = this.recheckGates.get(subscriber)
    const gate = { token, queued: existing?.queued ?? [] }
    this.recheckGates.set(subscriber, gate)
    void subscriber.recheck().then((alive) => {
      const current = this.recheckGates.get(subscriber)
      if (!current || current.token !== token) return
      this.recheckGates.delete(subscriber)
      if (!alive || !this.subscribers.has(subscriber)) return
      for (const frame of current.queued) subscriber.enqueue(frame)
    })
  }

  private stop() {
    this.unsubscribeEngine?.()
    this.unsubscribeEngine = undefined
    this.unsubscribeMembers?.()
    this.unsubscribeMembers = undefined
    clearInterval(this.pingTimer)
    this.pingTimer = undefined
    clearTimeout(this.progressTimer)
    this.progressTimer = undefined
    this.recheckGates.clear()
    this.pendingProgress.clear()
    this.lastProgressAt.clear()
    this.activeTurn = null
  }

  private handleSyncProgress(event: Extract<EngineEvent, { type: 'sync' }>) {
    const key = `${event.sourceId}\0${event.stream ?? ''}`
    const now = performance.now()
    const last = this.lastProgressAt.get(key)
    if (last === undefined || now - last >= PROGRESS_COALESCE_MS) {
      this.lastProgressAt.set(key, now)
      this.pendingProgress.delete(key)
      this.broadcastBytes(encodeEvent(event))
      return
    }
    this.pendingProgress.set(key, event)
    this.progressTimer ??= setTimeout(() => this.flushProgress(), PROGRESS_COALESCE_MS)
  }

  private clearProgressHistory(sourceId: string) {
    const prefix = `${sourceId}\0`
    for (const key of this.lastProgressAt.keys()) {
      if (key.startsWith(prefix)) this.lastProgressAt.delete(key)
    }
  }

  private onEngineEvent(event: EngineEvent) {
    if (event.type === 'agent-turn') {
      const encoded = encodeEvent(event)
      this.activeTurn = event.status === 'started' ? encoded : null
      this.broadcastBytes(encoded)
      return
    }
    if (event.type === 'sync' && isCoalescableProgress(event)) {
      this.handleSyncProgress(event)
      return
    }
    if (this.pendingProgress.size > 0) this.flushProgress()
    if (event.type === 'sync') this.clearProgressHistory(event.sourceId)
    this.broadcastBytes(encodeEvent(event))
  }

  private flushProgress() {
    clearTimeout(this.progressTimer)
    this.progressTimer = undefined
    if (this.pendingProgress.size === 0) return
    const now = performance.now()
    const batch = [...this.pendingProgress.entries()]
    this.pendingProgress.clear()
    for (const [key, event] of batch) {
      this.lastProgressAt.set(key, now)
      this.broadcastBytes(encodeEvent(event))
    }
  }

  private broadcastBytes(frame: Uint8Array) {
    for (const subscriber of this.subscribers) {
      const gate = this.recheckGates.get(subscriber)
      if (gate) gate.queued.push(frame)
      else subscriber.enqueue(frame)
    }
  }
}
