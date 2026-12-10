import type { EngineEvent } from '@etlo/engine'

interface EventStreamEndpoint {
  url: string
  headers: Record<string, string>
}

export interface EventChannel {
  send(message: unknown): void
  listen(handler: (data: unknown) => void): () => void
  close(): void
}

export interface LockManagerLike {
  request(name: string, options: { signal?: AbortSignal }, callback: () => Promise<void>): Promise<void>
}

type FetchFn = (url: string, init: RequestInit) => Promise<Response>

export interface EventStreamPlatform {
  fetch: FetchFn
  createChannel?: (name: string) => EventChannel
  locks?: LockManagerLike
  onUnload?: (handler: () => void) => () => void
  now?: () => number
  setTimeout?: typeof globalThis.setTimeout
  clearTimeout?: typeof globalThis.clearTimeout
  setInterval?: typeof globalThis.setInterval
  clearInterval?: typeof globalThis.clearInterval
  tabId?: string
}

export interface SubscribeEventStreamOptions {
  getEndpoint: () => Promise<EventStreamEndpoint>
  fetch: FetchFn
  onEvent: (event: EngineEvent) => void
  onUnauthorized: () => void
  retryDelayMs?: number
  heartbeatMs?: number
  staleLeaderMs?: number
  electionDelayMs?: number
  platform?: EventStreamPlatform
}

type ChannelMessage =
  | { kind: 'event'; event: EngineEvent }
  | { kind: 'unauthorized' }
  | { kind: 'who-is-leader'; id: string }
  | { kind: 'leader-heartbeat'; id: string }
  | { kind: 'leader-leaving'; id: string }

interface Timers {
  now: () => number
  schedule: typeof globalThis.setTimeout
  cancel: typeof globalThis.clearTimeout
  every: typeof globalThis.setInterval
  clearEvery: typeof globalThis.clearInterval
}

const DEFAULT_RETRY_MS = 1_000
const DEFAULT_HEARTBEAT_MS = 1_000
const DEFAULT_STALE_LEADER_MS = 2_500
const DEFAULT_ELECTION_DELAY_MS = 120

function wrapBroadcastChannel(name: string): EventChannel {
  const channel = new globalThis.BroadcastChannel(name)
  return {
    send: (message) => {
      const post: (data: unknown) => void = channel.postMessage.bind(channel)
      post(message)
    },
    listen: (handler) => {
      const listener = (event: MessageEvent<unknown>) => handler(event.data)
      channel.addEventListener('message', listener)
      return () => channel.removeEventListener('message', listener)
    },
    close: () => channel.close(),
  }
}

function defaultPlatform(fetchFn: FetchFn): EventStreamPlatform {
  const createChannel = typeof globalThis.BroadcastChannel === 'function' ? wrapBroadcastChannel : undefined
  const locks =
    typeof navigator !== 'undefined' && typeof navigator.locks?.request === 'function'
      ? (navigator.locks as LockManagerLike)
      : undefined
  const onUnload =
    typeof window !== 'undefined' && typeof window.addEventListener === 'function'
      ? (handler: () => void) => {
          window.addEventListener('pagehide', handler)
          window.addEventListener('beforeunload', handler)
          return () => {
            window.removeEventListener('pagehide', handler)
            window.removeEventListener('beforeunload', handler)
          }
        }
      : undefined
  return { fetch: fetchFn, createChannel, locks, onUnload }
}

function resolveTimers(platform: EventStreamPlatform): Timers {
  return {
    now: platform.now ?? Date.now,
    schedule: platform.setTimeout ?? globalThis.setTimeout.bind(globalThis),
    cancel: platform.clearTimeout ?? globalThis.clearTimeout.bind(globalThis),
    every: platform.setInterval ?? globalThis.setInterval.bind(globalThis),
    clearEvery: platform.clearInterval ?? globalThis.clearInterval.bind(globalThis),
  }
}

function sleepAbortable(ms: number, signal: AbortSignal, timers: Timers): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const finish = () => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }
    const onAbort = () => {
      timers.cancel(timer)
      finish()
    }
    const timer = timers.schedule(finish, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function dispatchSseMessages(messages: readonly string[], deliverEvent: (event: EngineEvent) => void) {
  for (const line of messages.flatMap((message) => message.split('\n'))) {
    if (line.startsWith('data: ')) {
      deliverEvent(JSON.parse(line.slice('data: '.length)) as EngineEvent)
    }
  }
}

async function consumeSseBody(
  body: NonNullable<Response['body']>,
  signal: AbortSignal,
  deliverEvent: (event: EngineEvent) => void,
): Promise<void> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader()
  let buffered = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done || signal.aborted) break
    const messages = (buffered + value).split('\n\n')
    buffered = messages.pop() ?? ''
    dispatchSseMessages(messages, deliverEvent)
  }
}

async function connectOnce(
  getEndpoint: () => Promise<EventStreamEndpoint>,
  fetchFn: FetchFn,
  signal: AbortSignal,
  deliverEvent: (event: EngineEvent) => void,
  deliverUnauthorized: () => void,
): Promise<'stop' | 'retry'> {
  const endpoint = await getEndpoint()
  if (signal.aborted) return 'stop'
  const response = await fetchFn(`${endpoint.url}/api/events`, {
    headers: endpoint.headers,
    credentials: 'same-origin',
    signal,
  })
  if (response.status === 401) deliverUnauthorized()
  if (response.status === 403) return 'stop'
  if (!response.ok || !response.body) throw new Error(response.statusText)
  await consumeSseBody(response.body, signal, deliverEvent)
  return 'retry'
}

async function readEventStream(
  getEndpoint: () => Promise<EventStreamEndpoint>,
  fetchFn: FetchFn,
  signal: AbortSignal,
  retryDelayMs: number,
  timers: Timers,
  deliverEvent: (event: EngineEvent) => void,
  deliverUnauthorized: () => void,
): Promise<void> {
  while (!signal.aborted) {
    try {
      const next = await connectOnce(getEndpoint, fetchFn, signal, deliverEvent, deliverUnauthorized)
      if (next === 'stop') return
    } catch {
      if (signal.aborted) return
    }
    if (signal.aborted) return
    await sleepAbortable(retryDelayMs, signal, timers)
  }
}

function isChannelMessage(value: unknown): value is ChannelMessage {
  return typeof value === 'object' && value !== null && 'kind' in value
}

function sendSafe(channel: EventChannel, message: ChannelMessage) {
  try {
    channel.send(message)
  } catch {}
}

function runLockMultiplexed(
  channelName: string,
  channel: EventChannel,
  locks: LockManagerLike,
  signal: AbortSignal,
  runLeader: (leaderSignal: AbortSignal) => Promise<void>,
  onEvent: (event: EngineEvent) => void,
  onUnauthorized: () => void,
): () => void {
  const unlisten = channel.listen((data) => {
    if (!isChannelMessage(data)) return
    if (data.kind === 'event') onEvent(data.event)
    else if (data.kind === 'unauthorized') onUnauthorized()
  })

  void locks.request(channelName, { signal }, () => runLeader(signal)).catch(() => {})

  return () => {
    unlisten()
    channel.close()
  }
}

interface HeartbeatOptions {
  channel: EventChannel
  signal: AbortSignal
  tabId: string
  heartbeatMs: number
  staleLeaderMs: number
  electionDelayMs: number
  timers: Timers
  runLeader: (leaderSignal: AbortSignal) => Promise<void>
  onEvent: (event: EngineEvent) => void
  onUnauthorized: () => void
}

function runHeartbeatMultiplexed(opts: HeartbeatOptions): () => void {
  const { channel, signal, tabId, heartbeatMs, staleLeaderMs, electionDelayMs, timers, runLeader } = opts
  let isLeader = false
  let leaderId: string | null = null
  let lastHeartbeat = 0
  let leaderAbort: AbortController | null = null
  let electionTimer: ReturnType<typeof setTimeout> | null = null

  const clearElection = () => {
    if (electionTimer === null) return
    timers.cancel(electionTimer)
    electionTimer = null
  }

  const stepDown = () => {
    if (!isLeader) return
    isLeader = false
    leaderAbort?.abort()
    leaderAbort = null
  }

  const becomeLeader = () => {
    if (signal.aborted || isLeader) return
    isLeader = true
    leaderId = tabId
    lastHeartbeat = timers.now()
    sendSafe(channel, { kind: 'leader-heartbeat', id: tabId })
    const ctrl = new AbortController()
    leaderAbort = ctrl
    void runLeader(ctrl.signal)
  }

  const scheduleElection = (delayMs: number) => {
    clearElection()
    if (signal.aborted) return
    electionTimer = timers.schedule(() => {
      electionTimer = null
      const silentFor = lastHeartbeat === 0 ? Infinity : timers.now() - lastHeartbeat
      if (!signal.aborted && !isLeader && silentFor > staleLeaderMs) becomeLeader()
    }, delayMs)
  }

  const handleHeartbeat = (id: string) => {
    clearElection()
    lastHeartbeat = timers.now()
    if (isLeader && id < tabId) stepDown()
    if (!isLeader || id < tabId) leaderId = id
  }

  const handleMessage = (data: unknown) => {
    if (!isChannelMessage(data)) return
    switch (data.kind) {
      case 'event':
        if (!isLeader) opts.onEvent(data.event)
        break
      case 'unauthorized':
        if (!isLeader) opts.onUnauthorized()
        break
      case 'who-is-leader':
        if (isLeader) sendSafe(channel, { kind: 'leader-heartbeat', id: tabId })
        break
      case 'leader-heartbeat':
        handleHeartbeat(data.id)
        break
      case 'leader-leaving':
        if (data.id === leaderId) {
          leaderId = null
          lastHeartbeat = 0
          scheduleElection(electionDelayMs)
        }
        break
    }
  }

  const unlisten = channel.listen(handleMessage)
  const heartbeatTimer = timers.every(() => {
    if (signal.aborted) return
    if (isLeader) sendSafe(channel, { kind: 'leader-heartbeat', id: tabId })
    else if (timers.now() - lastHeartbeat > staleLeaderMs) scheduleElection(electionDelayMs)
  }, heartbeatMs)

  sendSafe(channel, { kind: 'who-is-leader', id: tabId })
  scheduleElection(electionDelayMs)

  return () => {
    clearElection()
    timers.clearEvery(heartbeatTimer)
    unlisten()
    if (isLeader) sendSafe(channel, { kind: 'leader-leaving', id: tabId })
    stepDown()
    channel.close()
  }
}

function startMultiplexed(
  endpointUrl: string,
  channel: EventChannel,
  platform: EventStreamPlatform,
  timers: Timers,
  tabId: string,
  signal: AbortSignal,
  opts: SubscribeEventStreamOptions,
): () => void {
  const retryDelayMs = opts.retryDelayMs ?? DEFAULT_RETRY_MS
  const runLeader = (leaderSignal: AbortSignal) =>
    readEventStream(
      opts.getEndpoint,
      platform.fetch,
      leaderSignal,
      retryDelayMs,
      timers,
      (event) => {
        opts.onEvent(event)
        sendSafe(channel, { kind: 'event', event })
      },
      () => {
        opts.onUnauthorized()
        sendSafe(channel, { kind: 'unauthorized' })
      },
    )

  if (platform.locks) {
    return runLockMultiplexed(
      `etlo-events:${endpointUrl}`,
      channel,
      platform.locks,
      signal,
      runLeader,
      opts.onEvent,
      opts.onUnauthorized,
    )
  }
  return runHeartbeatMultiplexed({
    channel,
    signal,
    tabId,
    heartbeatMs: opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
    staleLeaderMs: opts.staleLeaderMs ?? DEFAULT_STALE_LEADER_MS,
    electionDelayMs: opts.electionDelayMs ?? DEFAULT_ELECTION_DELAY_MS,
    timers,
    runLeader,
    onEvent: opts.onEvent,
    onUnauthorized: opts.onUnauthorized,
  })
}

export function subscribeEventStream(options: SubscribeEventStreamOptions): () => void {
  const platform = options.platform ?? defaultPlatform(options.fetch)
  const timers = resolveTimers(platform)
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_MS
  const tabId = platform.tabId ?? `${timers.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  const controller = new AbortController()
  const { signal } = controller

  let cleanupMux: (() => void) | null = null
  let unsubscribed = false

  const stop = () => {
    if (unsubscribed) return
    unsubscribed = true
    removeUnload?.()
    controller.abort()
    cleanupMux?.()
    cleanupMux = null
  }

  const removeUnload = platform.onUnload?.(stop)
  const runDirect = () =>
    void readEventStream(
      options.getEndpoint,
      platform.fetch,
      signal,
      retryDelayMs,
      timers,
      options.onEvent,
      options.onUnauthorized,
    )

  void options
    .getEndpoint()
    .then((endpoint) => {
      if (signal.aborted) return
      if (!platform.createChannel) {
        runDirect()
        return
      }
      const channel = platform.createChannel(`etlo-events:${endpoint.url}`)
      cleanupMux = startMultiplexed(endpoint.url, channel, platform, timers, tabId, signal, options)
    })
    .catch(() => {
      if (!signal.aborted) runDirect()
    })

  return stop
}
