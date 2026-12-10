import {
  DELETED_FIELD,
  type Connector,
  type ReadMessage,
  type SourceReadMessage,
  type StreamSchema,
} from '@etlo/connector-sdk'
import type { CustomItem, WorldOracle } from './oracle.ts'
import type { PRNG } from './prng.ts'

export interface CustomFaultPlan {
  crashStream?: string
  checkpointBeforeCrash?: boolean
  resumableCheckpoint?: boolean
  abortStream?: string
  onAbortTrigger?: () => void
  injectDuplicates?: boolean
  overlapCursor?: boolean
  injectOutOfOrderTakesBack?: boolean
}

export const CLEAN_CUSTOM_FAULTS: CustomFaultPlan = {}

export interface AtomicFaultPlan {
  crashMidAtomic?: boolean
  crashAfterFirstCheckpoint?: boolean
}

export const CLEAN_ATOMIC_FAULTS: AtomicFaultPlan = {}

export class CustomFaultController {
  custom: CustomFaultPlan = { ...CLEAN_CUSTOM_FAULTS }
  atomic: AtomicFaultPlan = { ...CLEAN_ATOMIC_FAULTS }
  crashesThrown = 0
  abortsTriggered = 0
}

const ITEM_COLUMNS = {
  id: 'BIGINT',
  updated_at: 'TIMESTAMP',
  item_date: 'DATE',
  val: 'BIGINT',
  tag: 'VARCHAR',
} as const

const CUSTOM_STREAMS: StreamSchema[] = [
  {
    name: 'items_merge_remove',
    primaryKey: ['id'],
    columns: { ...ITEM_COLUMNS },
    syncMode: 'incremental',
    cursorField: 'updated_at',
    snapshotEveryDays: 7,
  },
  {
    name: 'items_merge_mark',
    primaryKey: ['id'],
    columns: { ...ITEM_COLUMNS },
    syncMode: 'incremental',
    cursorField: 'updated_at',
    snapshotEveryDays: 7,
  },
  {
    name: 'items_overwrite',
    primaryKey: ['id'],
    columns: { ...ITEM_COLUMNS },
    syncMode: 'snapshot',
  },
  {
    name: 'items_append',
    primaryKey: ['id'],
    columns: { ...ITEM_COLUMNS },
    syncMode: 'incremental',
    cursorField: 'updated_at',
  },
  {
    name: 'items_history',
    primaryKey: ['id'],
    columns: { ...ITEM_COLUMNS },
    syncMode: 'incremental',
    cursorField: 'updated_at',
    snapshotEveryDays: 7,
  },
]

const TOMBSTONE_STREAMS = new Set(['items_merge_mark', 'items_history'])

function cursorCutoffMs(savedCursor: string | undefined, overlapCursor: boolean): number {
  const base = savedCursor ? Date.parse(savedCursor) : -Infinity
  return overlapCursor ? base - 60_000 : base
}

function selectCustomItems(
  oracle: WorldOracle,
  streamName: string,
  saved: { cursor?: string } | undefined,
  overlapCursor: boolean,
): CustomItem[] {
  const all = [...oracle.customItems.values()].sort(
    (a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at) || a.id - b.id,
  )
  if (streamName === 'items_overwrite') return all.filter((i) => !i.deleted)
  const cutoff = cursorCutoffMs(saved?.cursor, overlapCursor)
  if (streamName === 'items_append') {
    return all.filter((i) => !i.deleted && Date.parse(i.updated_at) >= cutoff)
  }
  if (saved?.cursor !== undefined) return all.filter((i) => Date.parse(i.updated_at) >= cutoff)
  if (saved === undefined && TOMBSTONE_STREAMS.has(streamName)) return all
  return all.filter((i) => !i.deleted)
}

function buildCustomPages(
  items: CustomItem[],
  streamName: string,
  injectDuplicates: boolean,
): Record<string, unknown>[][] {
  const isOverwrite = streamName === 'items_overwrite'
  const isAppend = streamName === 'items_append'
  const pageSize = 3
  const pages: Record<string, unknown>[][] = []
  for (let i = 0; i < items.length; i += pageSize) {
    const chunk = items.slice(i, i + pageSize).map((item) => {
      const rec: Record<string, unknown> = {
        id: item.id,
        updated_at: item.updated_at,
        item_date: item.item_date,
        val: item.val,
        tag: item.tag,
      }
      if (item.deleted && !isOverwrite && !isAppend) rec[DELETED_FIELD] = true
      return rec
    })
    addPageDuplicates(chunk, isAppend, injectDuplicates)
    pages.push(chunk)
  }
  const firstPage = pages[0]
  const secondPage = pages[1]
  const prevRec = firstPage?.at(-1)
  if (injectDuplicates && secondPage && prevRec) secondPage.push({ ...prevRec })
  return pages
}

function addPageDuplicates(chunk: Record<string, unknown>[], isAppend: boolean, injectDuplicates: boolean) {
  const first = chunk[0]
  if (!injectDuplicates || !first) return
  if (isAppend) {
    chunk.push({ ...first })
    return
  }
  if (first[DELETED_FIELD] !== true) {
    chunk.unshift({ ...first, val: Number(first.val) + 9999, tag: 'dup-stale' })
  }
  chunk.push({ ...first })
}

function advanceMaxCursor(page: Record<string, unknown>[], current: string | undefined): string | undefined {
  let maxCursor = current
  for (const rec of page) {
    const ts = rec.updated_at
    if (typeof ts !== 'string') continue
    if (!maxCursor || Date.parse(ts) > Date.parse(maxCursor)) maxCursor = ts
  }
  return maxCursor
}

function midStreamCheckpoint(
  streamName: string,
  fault: CustomFaultPlan,
  savedCursor: string | undefined,
  maxCursor: string | undefined,
  rng: PRNG,
): ReadMessage | null {
  if (streamName === 'items_overwrite') {
    return fault.resumableCheckpoint
      ? { type: 'checkpoint', state: { resumeOffset: 3 }, resumable: true }
      : null
  }
  if (!maxCursor) return null
  if (fault.injectOutOfOrderTakesBack && savedCursor) {
    return { type: 'checkpoint', state: { cursor: savedCursor }, takesBack: true }
  }
  if (fault.checkpointBeforeCrash || fault.resumableCheckpoint || rng.bool(0.5)) {
    return {
      type: 'checkpoint',
      state: { cursor: maxCursor },
      ...(fault.resumableCheckpoint ? { resumable: true as const } : {}),
    }
  }
  return null
}

async function maybeInjectPage0Fault(
  streamName: string,
  fault: CustomFaultPlan,
  ctrl: CustomFaultController,
  signal: AbortSignal,
) {
  if (fault.abortStream === streamName) {
    ctrl.abortsTriggered++
    fault.onAbortTrigger?.()
    await Bun.sleep(20)
    signal.throwIfAborted()
  }
  if (fault.crashStream === '*' || fault.crashStream === streamName) {
    ctrl.crashesThrown++
    throw new Error(`Simulated mid-batch crash on ${streamName} after page 0`)
  }
}

export function createCustomMultiModeConnector(
  oracle: WorldOracle,
  rng: PRNG,
  ctrl: CustomFaultController,
): Connector {
  return {
    id: 'chaos_custom',
    name: 'Chaos Custom Multi-Mode',
    version: '1.0.0',
    description: 'DST multi-mode fault connector',
    hosts: [],
    configFields: [],
    async discover() {
      return CUSTOM_STREAMS
    },
    async *read(ctx, request): AsyncIterable<ReadMessage> {
      const streamName = request.stream.name
      const fault = ctrl.custom
      const saved = request.state as { cursor?: string; resumeOffset?: number } | undefined
      const items = selectCustomItems(oracle, streamName, saved, Boolean(fault.overlapCursor))
      const pages = buildCustomPages(items, streamName, Boolean(fault.injectDuplicates))

      let maxCursor = saved?.cursor
      for (const [pageIndex, page] of pages.entries()) {
        ctx.signal.throwIfAborted()
        yield { type: 'records', records: page }
        maxCursor = advanceMaxCursor(page, maxCursor)
        if (pageIndex !== 0) continue
        if (pages.length > 1) {
          const cp = midStreamCheckpoint(streamName, fault, saved?.cursor, maxCursor, rng)
          if (cp) yield cp
        }
        await maybeInjectPage0Fault(streamName, fault, ctrl, ctx.signal)
      }

      if (streamName !== 'items_overwrite' && maxCursor) {
        yield { type: 'checkpoint', state: { cursor: maxCursor } }
      }
    },
  }
}

const ATOMIC_STREAMS: StreamSchema[] = [
  {
    name: 'ledger_a',
    primaryKey: ['id'],
    columns: { id: 'BIGINT', updated_at: 'TIMESTAMP', amount: 'BIGINT' },
    syncMode: 'incremental',
    cursorField: 'updated_at',
  },
  {
    name: 'ledger_b',
    primaryKey: ['id'],
    columns: { id: 'BIGINT', updated_at: 'TIMESTAMP', amount: 'BIGINT' },
    syncMode: 'incremental',
    cursorField: 'updated_at',
  },
]

export function createAtomicSourceConnector(oracle: WorldOracle, ctrl: CustomFaultController): Connector {
  return {
    id: 'chaos_atomic',
    name: 'Chaos Atomic SourceSync',
    version: '1.0.0',
    description: 'DST whole-source atomic connector',
    hosts: [],
    configFields: [],
    async discover() {
      return ATOMIC_STREAMS
    },
    async *read() {
      throw new Error('Use sourceRead')
    },
    sourceRead: {
      chosenBy: { key: 'mode', value: 'atomic' },
      databaseBy: [],
      async ready() {
        return { ready: true, lacks: [], statements: [] }
      },
      async cleanUp() {
        return []
      },
      async *read(ctx, request): AsyncIterable<SourceReadMessage> {
        const saved = request.state as { maxId?: number } | undefined
        const sinceId = saved?.maxId ?? 0
        const fault = ctrl.atomic

        const allA = [...oracle.ledgerA.values()].filter((r) => r.id > sinceId).sort((a, b) => a.id - b.id)
        const allB = [...oracle.ledgerB.values()].filter((r) => r.id > sinceId).sort((a, b) => a.id - b.id)
        const mid = Math.max(1, Math.floor(allA.length / 2))

        const batch1A = allA.slice(0, mid)
        const batch1B = allB.slice(0, mid)
        if (batch1A.length > 0) {
          ctx.signal.throwIfAborted()
          yield {
            type: 'records',
            stream: 'ledger_a',
            records: batch1A.map((r) => ({ id: r.id, updated_at: r.updated_at, amount: r.amount })),
          }
          if (fault.crashMidAtomic) {
            ctrl.crashesThrown++
            throw new Error('Simulated mid-atomic crash between ledger_a and ledger_b')
          }
          yield {
            type: 'records',
            stream: 'ledger_b',
            records: batch1B.map((r) => ({ id: r.id, updated_at: r.updated_at, amount: r.amount })),
          }
          yield { type: 'checkpoint', state: { maxId: Math.max(...batch1A.map((r) => r.id)) } }
          if (fault.crashAfterFirstCheckpoint) {
            ctrl.crashesThrown++
            throw new Error('Simulated crash after first atomic checkpoint')
          }
        }

        const batch2A = allA.slice(mid)
        const batch2B = allB.slice(mid)
        if (batch2A.length > 0) {
          ctx.signal.throwIfAborted()
          yield {
            type: 'records',
            stream: 'ledger_a',
            records: batch2A.map((r) => ({ id: r.id, updated_at: r.updated_at, amount: r.amount })),
          }
          yield {
            type: 'records',
            stream: 'ledger_b',
            records: batch2B.map((r) => ({ id: r.id, updated_at: r.updated_at, amount: r.amount })),
          }
          yield { type: 'checkpoint', state: { maxId: Math.max(...batch2A.map((r) => r.id)) } }
        }
      },
    },
  }
}
