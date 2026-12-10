import { postgresEpochUnixMicros } from './epoch.ts'
import type { WalPosition } from './position.ts'

export interface StandbyStatus {
  writtenPosition: WalPosition
  flushedPosition: WalPosition
  appliedPosition: WalPosition
  sentAtUnixMicros: bigint
  replyRequested: boolean
}

const standbyStatusType = 0x72
const standbyStatusBytes = 34

export function encodeStandbyStatus(status: StandbyStatus): Uint8Array {
  const bytes = new Uint8Array(standbyStatusBytes)
  const view = new DataView(bytes.buffer)
  view.setUint8(0, standbyStatusType)
  view.setBigUint64(1, status.writtenPosition)
  view.setBigUint64(9, status.flushedPosition)
  view.setBigUint64(17, status.appliedPosition)
  view.setBigInt64(25, status.sentAtUnixMicros - postgresEpochUnixMicros)
  view.setUint8(33, status.replyRequested ? 1 : 0)
  return bytes
}
