import { describe, expect, test } from 'bun:test'
import { partitionLostOrTruncated, samePartitionLeaves, updatedPartitionLeaves } from './partitions.ts'
import { formatWalPosition, parseWalPosition } from './position.ts'
import { slotLoss } from './slot.ts'
import { savedState, withSnapshotLeaves } from './state.ts'

describe('partition leaf tracking', () => {
  test('a changed filenode signals a truncated leaf partition', () => {
    expect(partitionLostOrTruncated({ '101': '500', '102': '501' }, { '101': '900', '102': '501' })).toBe(
      true,
    )
  })

  test('a missing leaf oid signals a detached or dropped partition', () => {
    expect(partitionLostOrTruncated({ '101': '500', '102': '501' }, { '102': '501' })).toBe(true)
  })

  test('an added leaf partition alone does not count as lost or truncated, though the set changed', () => {
    const before = { '101': '500' }
    const now = { '101': '500', '102': '501' }
    expect(partitionLostOrTruncated(before, now)).toBe(false)
    expect(samePartitionLeaves(before, now)).toBe(false)
  })

  test('unchanged leaves match', () => {
    const leaves = { '101': '500', '102': '501' }
    expect(partitionLostOrTruncated(leaves, { ...leaves })).toBe(false)
    expect(samePartitionLeaves(leaves, { ...leaves })).toBe(true)
  })

  test('updatedPartitionLeaves returns a new map only when following leaves change and never mutates saved', () => {
    const saved = { events: { '101': '500' } }
    const unchanged = updatedPartitionLeaves(
      new Map([['events', { '101': '500' }]]),
      { events: { status: 'following' } },
      saved,
    )
    expect(unchanged).toBeNull()

    const added = updatedPartitionLeaves(
      new Map([['events', { '101': '500', '102': '501' }]]),
      { events: { status: 'following' } },
      saved,
    )
    expect(added).toEqual({ events: { '101': '500', '102': '501' } })
    expect(saved).toEqual({ events: { '101': '500' } })
  })

  test('savedState normalizes legacy checkpoints without partitions and withSnapshotLeaves stays pure', () => {
    const state = savedState(
      { slot: 's', position: '0/10', tables: { events: { status: 'snapshot', checkpoint: null } } },
      's',
    )
    expect(state?.partitions).toEqual({})
    expect(state?.tables.events).toEqual({ status: 'snapshot', checkpoint: null, partitions: null })
    const next = withSnapshotLeaves(state!.partitions, 'events', { '101': '500' })
    expect(next).toEqual({ events: { '101': '500' } })
    expect(state?.partitions).toEqual({})
  })
})

describe('WAL positions', () => {
  test('a position is read from the text Postgres prints, as one 64-bit number', () => {
    expect(parseWalPosition('16/B374D848')).toBe(0x16_b374_d848n)
    expect(parseWalPosition('0/0')).toBe(0n)
    expect(parseWalPosition('FFFFFFFF/FFFFFFFF')).toBe(0xffff_ffff_ffff_ffffn)
  })

  test('a position whose low half is zero-padded or lower-case reads the same', () => {
    expect(parseWalPosition('0/0167A3B8')).toBe(parseWalPosition('0/167A3B8'))
    expect(parseWalPosition('16/b374d848')).toBe(0x16_b374_d848n)
  })

  test('positions past the low 32 bits order as numbers, not as text', () => {
    const earlier = parseWalPosition('9/FFFFFFFF')
    const later = parseWalPosition('A/0')
    expect(earlier < later).toBe(true)
    expect(parseWalPosition('10/0') > parseWalPosition('9/FFFFFFFF')).toBe(true)
  })

  test('a position is written as Postgres 19 prints it: upper-case halves, the low one padded to eight digits', () => {
    expect(formatWalPosition(0x16_b374_d848n)).toBe('16/B374D848')
    expect(formatWalPosition(0x16_0000_00b3n)).toBe('16/000000B3')
    expect(formatWalPosition(0x1an)).toBe('0/0000001A')
  })

  test('text that is not a position is refused with what was given', () => {
    expect(() => parseWalPosition('16-B374D848')).toThrow("'16-B374D848' is not a write-ahead log position")
    expect(() => parseWalPosition('1/123456789')).toThrow('not a write-ahead log position')
    expect(() => parseWalPosition('')).toThrow('not a write-ahead log position')
  })
})

describe('replication slot loss', () => {
  const stored = parseWalPosition('0/5000')

  test('a slot the server holds at or behind the stored position is not lost', () => {
    expect(slotLoss('etlo_a', { status: 'held', confirmed: parseWalPosition('0/4000') }, stored)).toBeNull()
    expect(slotLoss('etlo_a', { status: 'held', confirmed: stored }, stored)).toBeNull()
  })

  test('a slot that is gone is lost once a sync read from it, and is only to be made before that', () => {
    expect(slotLoss('etlo_a', { status: 'missing' }, stored)).toStartWith(
      'The server dropped the replication slot etlo_a',
    )
    expect(slotLoss('etlo_a', { status: 'missing' }, 'none')).toBeNull()
  })

  test('a slot the server invalidated is lost, and the message says what the server enforced', () => {
    const cases = [
      ['wal_removed', 'max_slot_wal_keep_size'],
      ['idle_timeout', 'idle_replication_slot_timeout'],
      [null, 'max_slot_wal_keep_size'],
      ['rows_removed', 'rows_removed'],
    ] as const
    for (const [reason, named] of cases) {
      const loss = slotLoss('etlo_a', { status: 'invalidated', reason }, stored)
      expect(loss).toStartWith('The server invalidated the replication slot etlo_a')
      expect(loss).toContain(named)
    }
    expect(slotLoss('etlo_a', { status: 'invalidated', reason: 'wal_removed' }, 'none')).not.toBeNull()
  })

  test('a slot that has read past the position the warehouse holds is lost, since the changes between are gone', () => {
    const loss = slotLoss('etlo_a', { status: 'held', confirmed: parseWalPosition('0/6000') }, stored)
    expect(loss).toStartWith(
      'The replication slot etlo_a has moved past what the warehouse holds (0/00006000',
    )
  })

  test('every loss says, on every run until it is done, that the tables are read again and keep their rows meanwhile', () => {
    const loss = slotLoss('etlo_a', { status: 'missing' }, stored)
    expect(loss).toContain('reads every table again by snapshot')
    expect(loss).toContain('keep their rows until')
  })
})
