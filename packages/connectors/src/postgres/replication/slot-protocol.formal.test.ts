import { describe, expect, test } from 'bun:test'
import { slotsCapped, type ServerFacts } from './readiness.ts'
import { slotLoss, type FoundSlot } from './slot.ts'
import { Acknowledged } from './state.ts'

type SlotState = { status: 'missing' } | { status: 'invalidated' } | { status: 'held'; confirmed: number }

type FollowedProgress = 'none' | 'snapshot' | 'following'

type RunPhase =
  | 'idle'
  | 'slot_prepared'
  | 'slot_created_uncheckpointed'
  | 'snapshotting'
  | 'draining'
  | 'wal_applied_uncommitted'
  | 'wal_committed_unacked'
  | 'uncapped_slot_dropped'

interface ReplicationModelState {
  allowExternalSlotAdvance: boolean
  serverWalLsn: 1 | 2 | 3
  serverCapped: boolean
  slot: SlotState
  slotMatchesSaved: boolean
  savedPosition: number | null
  savedProgress: FollowedProgress
  landedKeys: number[]
  ackedInSlot: number
  committedInSlot: number
  lastDrainState: 'none' | 'succeeded' | 'failed' | 'crashed'
  lastRunUntil: number
  resnapshotRequired: boolean
  phase: RunPhase
  activeUntil: number
  activeNextWal: number
  activeAcked: number
  pendingWalLsn: number | null
  pendingWalKeys: number[]
}

interface Transition {
  action: string
  next: ReplicationModelState
}

interface Violation {
  tag: string
  reason: string
  trace: string[]
}

function sortedUnique(arr: readonly number[]): number[] {
  return [...new Set(arr)].sort((a, b) => a - b)
}

function keysUpTo(lsn: number): number[] {
  const keys: number[] = []
  for (let i = 1; i <= lsn; i++) keys.push(i)
  return keys
}

function toFoundSlot(slot: SlotState): FoundSlot {
  switch (slot.status) {
    case 'missing':
      return { status: 'missing' }
    case 'invalidated':
      return { status: 'invalidated', reason: 'wal_removed' }
    case 'held':
      return { status: 'held', confirmed: BigInt(slot.confirmed) }
  }
}

function serializeState(s: ReplicationModelState): string {
  return JSON.stringify([
    s.serverWalLsn,
    s.serverCapped ? 1 : 0,
    s.slot,
    s.slotMatchesSaved ? 1 : 0,
    s.savedPosition,
    s.savedProgress,
    s.landedKeys,
    s.ackedInSlot,
    s.committedInSlot,
    s.lastDrainState,
    s.lastRunUntil,
    s.resnapshotRequired ? 1 : 0,
    s.phase,
    s.activeUntil,
    s.activeNextWal,
    s.activeAcked,
    s.pendingWalLsn,
    s.pendingWalKeys,
  ])
}

function idleTransitions(s: ReplicationModelState): Transition[] {
  const out: Transition[] = []

  if (s.serverWalLsn < 3) {
    const nextLsn = (s.serverWalLsn + 1) as 2 | 3
    out.push({ action: `primary_commits_lsn_${nextLsn}`, next: { ...s, serverWalLsn: nextLsn } })
  }

  out.push({
    action: s.serverCapped ? 'server_removes_wal_cap' : 'server_restores_wal_cap',
    next: { ...s, serverCapped: !s.serverCapped },
  })

  if (s.slot.status === 'held') {
    out.push({
      action: 'server_invalidates_slot',
      next: { ...s, slot: { status: 'invalidated' }, slotMatchesSaved: false },
    })
    out.push({
      action: 'provider_drops_slot',
      next: { ...s, slot: { status: 'missing' }, slotMatchesSaved: false },
    })
    if (s.allowExternalSlotAdvance && s.slot.confirmed < s.serverWalLsn) {
      out.push({
        action: `external_advances_slot_to_${s.serverWalLsn}`,
        next: { ...s, slot: { ...s.slot, confirmed: s.serverWalLsn } },
      })
    }
  }

  const stored = s.savedPosition === null ? 'none' : BigInt(s.savedPosition)
  const loss = slotLoss('etlo_slot', toFoundSlot(s.slot), stored)
  const slotLeft = s.slot.status !== 'missing' && (loss !== null || s.savedPosition === null)
  const nextSlot: SlotState = slotLeft ? { status: 'missing' } : s.slot

  out.push({
    action: `prepare_slot(loss=${loss !== null}, dropped=${slotLeft})`,
    next: {
      ...s,
      slot: nextSlot,
      slotMatchesSaved: slotLeft ? false : s.slotMatchesSaved,
      resnapshotRequired: loss !== null,
      phase: 'slot_prepared',
    },
  })

  return out
}

function crashTransition(s: ReplicationModelState): Transition {
  return {
    action: `crash_and_restart(at=${s.phase})`,
    next: {
      ...s,
      lastDrainState: 'crashed',
      phase: 'idle',
      activeUntil: 0,
      activeNextWal: 0,
      activeAcked: 0,
      pendingWalLsn: null,
      pendingWalKeys: [],
    },
  }
}

function activeTransitions(s: ReplicationModelState): Transition[] {
  const out: Transition[] = [crashTransition(s)]

  switch (s.phase) {
    case 'idle':
      return out
    case 'slot_prepared': {
      const hadHeldSlot = s.slot.status === 'held' && s.savedPosition !== null && !s.resnapshotRequired
      if (!s.serverCapped) {
        if (hadHeldSlot) {
          out.push({
            action: 'drop_uncapped_held_slot',
            next: {
              ...s,
              slot: { status: 'missing' },
              slotMatchesSaved: false,
              phase: 'uncapped_slot_dropped',
            },
          })
        } else {
          out.push({
            action: 'refuse_uncapped_server',
            next: {
              ...s,
              lastDrainState: 'failed',
              phase: 'idle',
            },
          })
        }
        return out
      }

      if (hadHeldSlot) {
        if (s.savedProgress === 'following') {
          const from = s.savedPosition ?? 1
          out.push({
            action: `resume_changes(from=${from}, until=${s.serverWalLsn})`,
            next: {
              ...s,
              phase: 'draining',
              activeUntil: s.serverWalLsn,
              activeNextWal: from + 1,
              activeAcked: from,
            },
          })
        } else {
          out.push({
            action: `resume_snapshot(at_lsn=${s.serverWalLsn})`,
            next: { ...s, phase: 'snapshotting' },
          })
        }
      } else {
        out.push({
          action: `create_slot(consistent_point=${s.serverWalLsn})`,
          next: {
            ...s,
            slot: { status: 'held', confirmed: s.serverWalLsn },
            slotMatchesSaved: false,
            ackedInSlot: s.serverWalLsn,
            committedInSlot: 0,
            phase: 'slot_created_uncheckpointed',
          },
        })
      }
      return out
    }
    case 'uncapped_slot_dropped':
      out.push({
        action: 'clear_state_after_uncapped_drop',
        next: {
          ...s,
          savedPosition: null,
          savedProgress: 'none',
          slotMatchesSaved: false,
          lastDrainState: 'failed',
          phase: 'idle',
        },
      })
      return out
    case 'slot_created_uncheckpointed': {
      const slotPos = s.slot.status === 'held' ? s.slot.confirmed : s.serverWalLsn
      out.push({
        action: `commit_slot_start_checkpoint(pos=${slotPos})`,
        next: {
          ...s,
          savedPosition: slotPos,
          savedProgress: 'none',
          slotMatchesSaved: true,
          committedInSlot: slotPos,
          phase: 'snapshotting',
        },
      })
      return out
    }
    case 'snapshotting': {
      const snapshotKeys = keysUpTo(s.serverWalLsn)
      out.push({
        action: `commit_snapshot_following(keys=[${snapshotKeys}])`,
        next: {
          ...s,
          landedKeys: snapshotKeys,
          savedProgress: 'following',
          resnapshotRequired: false,
          phase: 'draining',
          activeUntil: s.serverWalLsn,
          activeNextWal: (s.savedPosition ?? 1) + 1,
          activeAcked: s.savedPosition ?? 1,
        },
      })
      return out
    }
    case 'draining': {
      if (s.activeNextWal <= s.activeUntil) {
        const walLsn = s.activeNextWal
        out.push({
          action: `apply_wal_tx(lsn=${walLsn})`,
          next: {
            ...s,
            phase: 'wal_applied_uncommitted',
            pendingWalLsn: walLsn,
            pendingWalKeys: sortedUnique([...s.pendingWalKeys, walLsn]),
            activeNextWal: walLsn + 1,
          },
        })
        return out
      }
      const targetPos = Math.max(s.savedPosition ?? 0, s.activeUntil)
      out.push({
        action: `commit_final_wal_checkpoint(pos=${targetPos})`,
        next: {
          ...s,
          savedPosition: targetPos,
          committedInSlot: Math.max(s.committedInSlot, targetPos),
          landedKeys: sortedUnique([...s.landedKeys, ...s.pendingWalKeys]),
          pendingWalLsn: null,
          pendingWalKeys: [],
          activeAcked: Math.max(s.activeAcked, targetPos),
          phase: 'wal_committed_unacked',
        },
      })
      return out
    }
    case 'wal_applied_uncommitted': {
      const cpLsn = s.pendingWalLsn ?? s.savedPosition ?? 1
      out.push({
        action: `commit_mid_wal_checkpoint(pos=${cpLsn})`,
        next: {
          ...s,
          savedPosition: cpLsn,
          committedInSlot: Math.max(s.committedInSlot, cpLsn),
          landedKeys: sortedUnique([...s.landedKeys, ...s.pendingWalKeys]),
          pendingWalLsn: null,
          pendingWalKeys: [],
          activeAcked: Math.max(s.activeAcked, cpLsn),
          phase: 'wal_committed_unacked',
        },
      })
      if (s.activeNextWal <= s.activeUntil) {
        out.push({
          action: 'buffer_wal_without_mid_checkpoint',
          next: { ...s, phase: 'draining' },
        })
      }
      return out
    }
    case 'wal_committed_unacked': {
      const ackTarget = Math.max(s.activeAcked, s.savedPosition ?? 0)
      const nextSlot: SlotState =
        s.slot.status === 'held' ? { ...s.slot, confirmed: Math.max(s.slot.confirmed, ackTarget) } : s.slot
      const nextAcked =
        nextSlot.status === 'held' ? Math.max(s.ackedInSlot, nextSlot.confirmed) : s.ackedInSlot
      const drainedAll = s.activeNextWal > s.activeUntil
      out.push({
        action: `ack_slot(lsn=${ackTarget}, done=${drainedAll})`,
        next: {
          ...s,
          slot: nextSlot,
          ackedInSlot: nextAcked,
          lastDrainState: drainedAll ? 'succeeded' : s.lastDrainState,
          lastRunUntil: drainedAll ? s.activeUntil : s.lastRunUntil,
          phase: drainedAll ? 'idle' : 'draining',
        },
      })
      return out
    }
  }
}

function checkReplicationInvariants(s: ReplicationModelState): { tag: string; reason: string } | null {
  if (
    !s.allowExternalSlotAdvance &&
    s.slot.status === 'held' &&
    s.slotMatchesSaved &&
    s.savedPosition !== null &&
    s.slot.confirmed > s.savedPosition
  ) {
    return {
      tag: 'INV_ACK_NEVER_EXCEEDS_COMMITTED',
      reason: `slot confirmed ${s.slot.confirmed} exceeded committed savedPosition ${s.savedPosition}`,
    }
  }

  if (
    s.slot.status === 'held' &&
    s.slotMatchesSaved &&
    s.savedPosition !== null &&
    s.savedPosition < s.committedInSlot
  ) {
    return {
      tag: 'INV_LSN_MONOTONICITY',
      reason: `savedPosition regressed from ${s.committedInSlot} to ${s.savedPosition}`,
    }
  }

  if (s.slot.status === 'held' && s.slotMatchesSaved && s.slot.confirmed < s.ackedInSlot) {
    return {
      tag: 'INV_ACK_MONOTONICITY',
      reason: `slot confirmed regressed from ${s.ackedInSlot} to ${s.slot.confirmed}`,
    }
  }

  if (s.phase === 'idle' && !s.serverCapped && s.lastDrainState === 'failed' && s.slot.status !== 'missing') {
    return {
      tag: 'INV_NO_UNCAPPED_SLOT_LEFT_ACTIVE',
      reason: `uncapped server still had slot ${JSON.stringify(s.slot)} after refused run`,
    }
  }

  if (s.phase === 'draining' && s.resnapshotRequired) {
    return {
      tag: 'INV_NO_RESNAPSHOT_SKIP',
      reason: 'entered WAL draining while a slot-loss resnapshot was still required',
    }
  }

  if (s.phase === 'idle' && s.lastDrainState === 'succeeded') {
    const expected = keysUpTo(s.lastRunUntil)
    const missing = expected.filter((k) => !s.landedKeys.includes(k))
    if (missing.length > 0) {
      return {
        tag: 'INV_NO_SILENT_WAL_GAP',
        reason: `succeeded run up to LSN ${s.lastRunUntil} missed keys [${missing}] (landed=[${s.landedKeys}])`,
      }
    }
  }

  return null
}

function exploreReplicationProtocol(allowExternalSlotAdvance: boolean) {
  const start: ReplicationModelState = {
    allowExternalSlotAdvance,
    serverWalLsn: 1,
    serverCapped: true,
    slot: { status: 'missing' },
    slotMatchesSaved: false,
    savedPosition: null,
    savedProgress: 'none',
    landedKeys: [],
    ackedInSlot: 0,
    committedInSlot: 0,
    lastDrainState: 'none',
    lastRunUntil: 0,
    resnapshotRequired: false,
    phase: 'idle',
    activeUntil: 0,
    activeNextWal: 0,
    activeAcked: 0,
    pendingWalLsn: null,
    pendingWalKeys: [],
  }

  const visited = new Set<string>([serializeState(start)])
  const queue: { state: ReplicationModelState; trace: string[] }[] = [{ state: start, trace: [] }]
  let head = 0
  let transitions = 0
  const violations: Violation[] = []
  const seenTags = new Set<string>()

  while (head < queue.length) {
    const current = queue[head]
    head++
    if (!current) break
    const nexts =
      current.state.phase === 'idle' ? idleTransitions(current.state) : activeTransitions(current.state)
    for (const tr of nexts) {
      transitions++
      const nextTrace = [...current.trace, tr.action]
      const issue = checkReplicationInvariants(tr.next)
      if (issue) {
        if (!seenTags.has(issue.tag)) {
          seenTags.add(issue.tag)
          violations.push({ tag: issue.tag, reason: issue.reason, trace: nextTrace })
        }
        continue
      }
      const key = serializeState(tr.next)
      if (!visited.has(key)) {
        visited.add(key)
        queue.push({ state: tr.next, trace: nextTrace })
      }
    }
  }

  return { states: visited.size, transitions, violations }
}

describe('Postgres logical replication slot and LSN protocol formal BFS', () => {
  test('LSN confirmation monotonicity, WAL cap enforcement, and crash recovery have zero violations', () => {
    const result = exploreReplicationProtocol(false)
    expect(result.states).toBeGreaterThan(100)
    expect(result.violations).toEqual([])
  })

  test('external slot advancement triggers slot drop and clean resnapshot without silent WAL gaps', () => {
    const result = exploreReplicationProtocol(true)
    expect(result.states).toBeGreaterThan(100)
    expect(result.violations).toEqual([])
  })

  test('Acknowledged tracker and readiness cap predicates enforce monotonic LSN and server caps', () => {
    const ack = new Acknowledged(10n)
    ack.heard(5n)
    expect(ack.at).toBe(10n)
    ack.heard(25n)
    expect(ack.at).toBe(25n)
    ack.heard(20n)
    expect(ack.at).toBe(25n)

    const baseFacts: ServerFacts = {
      user: 'etlo',
      version: 180000,
      walLevel: 'logical',
      mayReplicate: true,
      replicationRefused: null,
      inRecovery: false,
      mayTakeTransactionId: true,
      slots: { taken: 0, most: 10, ours: 'missing' },
      senders: { taken: 0, most: 10 },
      slotKeepMegabytes: -1,
      idleSlotTimeoutSeconds: 0,
      makesPublication: true,
      publication: 'missing',
    }
    expect(slotsCapped(baseFacts)).toBe(false)
    expect(slotsCapped({ ...baseFacts, slotKeepMegabytes: 1024 })).toBe(true)
    expect(slotsCapped({ ...baseFacts, idleSlotTimeoutSeconds: 60 })).toBe(true)
  })
})
