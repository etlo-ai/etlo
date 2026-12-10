import type { ReplicationNames } from '@etlo/connector-sdk'
import { formatWalPosition, type WalPosition } from './position.ts'
import { dropSlot } from './readiness.ts'

export const slotBusy = (slot: string, pid: number, senderTimeoutMs: number) =>
  `The replication slot ${slot} is busy: Postgres still holds it for another connection (process ${pid}), most ` +
  `likely one that died without closing, and didn't let go of it within ${Math.round(senderTimeoutMs / 1000)} ` +
  'seconds (its wal_sender_timeout). Sync again later, or ask an owner to end that connection: ' +
  `select pg_terminate_backend(${pid})`

export const lostSlotDropped = (slot: string) =>
  `Etlo dropped the replication slot ${slot}, which it had lost, so the slot no longer holds back the server's ` +
  'write-ahead log.'

export const uncappedSlotDropped = (slot: string) =>
  `Etlo dropped the replication slot ${slot}, so that it can't fill the server's disk.`

export const uncappedSlotLeft = (names: ReplicationNames, why: string) =>
  `Etlo couldn't drop the replication slot ${names.slot} (${why}), which holds back the server's write-ahead log ` +
  `with no limit until it is dropped: run this as a role that may replicate: ${dropSlot(names)}`

export type FoundSlot =
  | { status: 'missing' }
  | { status: 'invalidated'; reason: string | null }
  | { status: 'held'; confirmed: WalPosition }

const READ_AGAIN =
  'so Etlo makes a new one and reads every table again by snapshot. The tables keep their rows until the new ones ' +
  'land, and rows deleted in the database meanwhile are marked deleted.'

const INVALIDATED_BECAUSE: Record<string, string> = {
  wal_removed: 'it held back more of the write-ahead log than max_slot_wal_keep_size allows',
  idle_timeout: 'it went unread for longer than idle_replication_slot_timeout allows',
  wal_level_insufficient: 'wal_level was set below logical',
}

const invalidatedBecause = (reason: string | null) =>
  reason === null
    ? INVALIDATED_BECAUSE.wal_removed
    : (INVALIDATED_BECAUSE[reason] ?? `the server says ${reason}`)

export function slotLoss(slot: string, found: FoundSlot, stored: WalPosition | 'none'): string | null {
  switch (found.status) {
    case 'missing':
      if (stored === 'none') return null
      return (
        `The server dropped the replication slot ${slot} since the last sync (a provider may drop a slot left ` +
        `unread for a while), ${READ_AGAIN}`
      )
    case 'invalidated':
      return `The server invalidated the replication slot ${slot}, as ${invalidatedBecause(found.reason)}, ${READ_AGAIN}`
    case 'held':
      if (stored === 'none' || found.confirmed <= stored) return null
      return (
        `The replication slot ${slot} has moved past what the warehouse holds (${formatWalPosition(found.confirmed)} ` +
        `past ${formatWalPosition(stored)}), so the changes between are gone from it, ${READ_AGAIN}`
      )
  }
}
