import { describe, expect, test } from 'bun:test'

type ReadKind = 'none' | 'incremental' | 'snapshot' | 'scheduled_snapshot'

type RunPhase = 'idle' | 'opened' | 'staged_p1' | 'committed_p1' | 'staged_p2' | 'completed'

type SyncMode = 'incremental' | 'snapshot'
type DeleteMode = 'mark' | 'remove'

interface SyncModelState {
  upstreamCursor: 1 | 2
  snapshotDue: boolean
  resyncRequested: boolean
  syncMode: SyncMode
  deletes: DeleteMode
  liveKeys: number[]
  deletedKeys: number[]
  dbStateCursor: number | null
  seenTableExists: boolean
  seenKeys: number[]
  lastSnapshotDone: boolean
  metaRunStatus: 'none' | 'running' | 'succeeded' | 'interrupted'
  metaRevisionMatchesLive: boolean
  phase: RunPhase
  readKind: ReadKind
  reconcile: boolean
  unfinishedState: number | null
  passedStateToConnector: number | null
  tempStageKeys: number[]
  pendingCheckpoint: number | null
  checkpointedThisRun: boolean
  everLandedKeys: number[]
}

interface Transition {
  action: string
  next: SyncModelState
}

interface Violation {
  tag: string
  reason: string
  trace: string[]
}

function sortedUnique(arr: readonly number[]): number[] {
  return [...new Set(arr)].sort((a, b) => a - b)
}

function sameNumbers(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

function serializeState(s: SyncModelState): string {
  return JSON.stringify([
    s.upstreamCursor,
    s.snapshotDue ? 1 : 0,
    s.resyncRequested ? 1 : 0,
    s.syncMode,
    s.deletes,
    s.liveKeys,
    s.deletedKeys,
    s.dbStateCursor,
    s.seenTableExists ? 1 : 0,
    s.seenKeys,
    s.lastSnapshotDone ? 1 : 0,
    s.metaRunStatus,
    s.metaRevisionMatchesLive ? 1 : 0,
    s.phase,
    s.readKind,
    s.reconcile ? 1 : 0,
    s.unfinishedState,
    s.passedStateToConnector,
    s.tempStageKeys,
    s.pendingCheckpoint,
    s.checkpointedThisRun ? 1 : 0,
    s.everLandedKeys,
  ])
}

function connectorPages(
  upstreamCursor: 1 | 2,
  passedState: number | null,
): { p1: number[]; cp1: number | null; p2: number[]; cp2: number } {
  if (passedState === null) {
    return {
      p1: [1],
      cp1: 101,
      p2: upstreamCursor === 1 ? [2] : [2, 3],
      cp2: upstreamCursor,
    }
  }
  if (passedState === 101) {
    return {
      p1: upstreamCursor === 1 ? [2] : [2, 3],
      cp1: null,
      p2: [],
      cp2: upstreamCursor,
    }
  }
  if (passedState === 1) {
    return {
      p1: upstreamCursor === 2 ? [3] : [],
      cp1: null,
      p2: [],
      cp2: upstreamCursor,
    }
  }
  return { p1: [], cp1: null, p2: [], cp2: upstreamCursor }
}

function idleTransitions(s: SyncModelState): Transition[] {
  const out: Transition[] = []
  if (s.upstreamCursor === 1) {
    out.push({ action: 'upstream_adds_k3', next: { ...s, upstreamCursor: 2 } })
  }
  if (s.syncMode === 'incremental' && !s.snapshotDue && s.dbStateCursor !== null) {
    out.push({ action: 'clock_makes_scheduled_snapshot_due', next: { ...s, snapshotDue: true } })
  }
  if (!s.resyncRequested && s.dbStateCursor !== null) {
    out.push({
      action: 'resync_requested',
      next: {
        ...s,
        resyncRequested: true,
        dbStateCursor: null,
        seenTableExists: false,
        seenKeys: [],
      },
    })
  }

  const readKind: ReadKind =
    s.syncMode === 'snapshot'
      ? 'snapshot'
      : s.snapshotDue || s.resyncRequested
        ? 'scheduled_snapshot'
        : 'incremental'
  const reconcile = readKind !== 'incremental'

  let nextDbState = s.dbStateCursor
  let nextSeenExists = s.seenTableExists
  let nextSeenKeys = [...s.seenKeys]
  let unfinished: number | null = null

  if (reconcile) {
    const saved = s.dbStateCursor
    if (saved !== null && s.seenTableExists) {
      unfinished = saved
    } else {
      if (saved !== null && readKind === 'snapshot') {
        nextDbState = null
      }
      nextSeenExists = true
      nextSeenKeys = []
    }
  }

  const readsInFull = s.syncMode === 'snapshot' || readKind === 'scheduled_snapshot'
  const passedState = readsInFull ? unfinished : nextDbState

  out.push({
    action: `start_sync(read=${readKind}, passedState=${passedState})`,
    next: {
      ...s,
      dbStateCursor: nextDbState,
      seenTableExists: nextSeenExists,
      seenKeys: nextSeenKeys,
      metaRunStatus: 'running',
      phase: 'opened',
      readKind,
      reconcile,
      unfinishedState: unfinished,
      passedStateToConnector: passedState,
      tempStageKeys: [],
      pendingCheckpoint: null,
      checkpointedThisRun: false,
    },
  })
  return out
}

function crashAndAbortTransitions(s: SyncModelState): Transition[] {
  const out: Transition[] = [
    {
      action: `crash_and_restart(at=${s.phase})`,
      next: {
        ...s,
        metaRunStatus: s.metaRunStatus === 'running' ? 'interrupted' : s.metaRunStatus,
        metaRevisionMatchesLive: s.metaRunStatus === 'running' ? true : s.metaRevisionMatchesLive,
        phase: 'idle',
        readKind: 'none',
        reconcile: false,
        unfinishedState: null,
        passedStateToConnector: null,
        tempStageKeys: [],
        pendingCheckpoint: null,
        checkpointedThisRun: false,
      },
    },
  ]
  if (
    s.phase === 'opened' ||
    s.phase === 'staged_p1' ||
    s.phase === 'committed_p1' ||
    s.phase === 'staged_p2'
  ) {
    const resumable = s.reconcile && (s.unfinishedState !== null || s.checkpointedThisRun)
    out.push({
      action: `connector_error_abort(at=${s.phase}, keepSeen=${resumable})`,
      next: {
        ...s,
        seenTableExists: resumable ? s.seenTableExists : false,
        seenKeys: resumable ? s.seenKeys : [],
        metaRunStatus: 'interrupted',
        metaRevisionMatchesLive: true,
        phase: 'idle',
        readKind: 'none',
        reconcile: false,
        unfinishedState: null,
        passedStateToConnector: null,
        tempStageKeys: [],
        pendingCheckpoint: null,
        checkpointedThisRun: false,
      },
    })
  }
  return out
}

function activeTransitions(s: SyncModelState): Transition[] {
  const out = crashAndAbortTransitions(s)
  const pages = connectorPages(s.upstreamCursor, s.passedStateToConnector)

  switch (s.phase) {
    case 'idle':
      return out
    case 'opened':
      out.push({
        action: `stage_page1(keys=[${pages.p1}])`,
        next: {
          ...s,
          phase: 'staged_p1',
          tempStageKeys: [...pages.p1],
          pendingCheckpoint: pages.cp1,
        },
      })
      return out
    case 'staged_p1': {
      const nextLive = sortedUnique([...s.liveKeys, ...s.tempStageKeys])
      const nextDeleted = s.deletedKeys.filter((k) => !s.tempStageKeys.includes(k))
      const nextSeen =
        s.reconcile && s.seenTableExists ? sortedUnique([...s.seenKeys, ...s.tempStageKeys]) : s.seenKeys
      const nextDbState = s.pendingCheckpoint !== null ? s.pendingCheckpoint : s.dbStateCursor
      const liveChanged = !sameNumbers(nextLive, s.liveKeys) || !sameNumbers(nextDeleted, s.deletedKeys)

      if (s.pendingCheckpoint !== null || s.reconcile) {
        out.push({
          action: `commit_chunk1(state=${s.pendingCheckpoint})`,
          next: {
            ...s,
            liveKeys: nextLive,
            everLandedKeys: sortedUnique([...s.everLandedKeys, ...nextLive]),
            deletedKeys: nextDeleted,
            seenKeys: nextSeen,
            dbStateCursor: nextDbState,
            metaRevisionMatchesLive: liveChanged ? false : s.metaRevisionMatchesLive,
            phase: 'committed_p1',
            tempStageKeys: [],
            pendingCheckpoint: null,
            checkpointedThisRun: s.checkpointedThisRun || s.pendingCheckpoint !== null,
          },
        })
      }
      out.push({
        action: `stage_page2_no_mid_commit(keys=[${pages.p2}])`,
        next: {
          ...s,
          phase: 'staged_p2',
          tempStageKeys: sortedUnique([...s.tempStageKeys, ...pages.p2]),
          pendingCheckpoint: pages.cp2,
        },
      })
      return out
    }
    case 'committed_p1':
      out.push({
        action: `stage_page2(keys=[${pages.p2}])`,
        next: {
          ...s,
          phase: 'staged_p2',
          tempStageKeys: [...pages.p2],
          pendingCheckpoint: pages.cp2,
        },
      })
      return out
    case 'staged_p2': {
      const afterApplyLive = sortedUnique([...s.liveKeys, ...s.tempStageKeys])
      const afterApplyDeleted = s.deletedKeys.filter((k) => !s.tempStageKeys.includes(k))
      const afterApplySeen =
        s.reconcile && s.seenTableExists ? sortedUnique([...s.seenKeys, ...s.tempStageKeys]) : s.seenKeys
      const afterApplyCursor = s.pendingCheckpoint !== null ? s.pendingCheckpoint : s.dbStateCursor

      let finalLive = [...afterApplyLive]
      let finalDeleted = [...afterApplyDeleted]
      if (s.reconcile && s.seenTableExists && afterApplySeen.length > 0) {
        const unseen = finalLive.filter((k) => !afterApplySeen.includes(k))
        finalLive = finalLive.filter((k) => afterApplySeen.includes(k))
        if (s.deletes === 'mark') {
          finalDeleted = sortedUnique([...finalDeleted, ...unseen])
        }
      }

      const finalCursor = s.readKind === 'snapshot' ? null : afterApplyCursor
      const snapshotDone = s.readKind === 'scheduled_snapshot' || s.readKind === 'snapshot'

      out.push({
        action: `commit_and_complete(seen=[${afterApplySeen}])`,
        next: {
          ...s,
          liveKeys: finalLive,
          everLandedKeys: sortedUnique([...s.everLandedKeys, ...afterApplyLive]),
          deletedKeys: finalDeleted,
          dbStateCursor: finalCursor,
          seenTableExists: false,
          seenKeys: [],
          snapshotDue: snapshotDone ? false : s.snapshotDue,
          resyncRequested: snapshotDone ? false : s.resyncRequested,
          lastSnapshotDone: s.lastSnapshotDone || snapshotDone,
          metaRevisionMatchesLive: false,
          phase: 'completed',
          tempStageKeys: [],
          pendingCheckpoint: null,
        },
      })
      return out
    }
    case 'completed':
      out.push({
        action: 'meta_finalize_run',
        next: {
          ...s,
          metaRunStatus: 'succeeded',
          metaRevisionMatchesLive: true,
          phase: 'idle',
          readKind: 'none',
          reconcile: false,
          unfinishedState: null,
          passedStateToConnector: null,
          tempStageKeys: [],
          pendingCheckpoint: null,
          checkpointedThisRun: false,
        },
      })
      return out
  }
}

function nextStates(s: SyncModelState): Transition[] {
  return s.phase === 'idle' ? idleTransitions(s) : activeTransitions(s)
}

function checkInvariants(s: SyncModelState): { tag: string; reason: string } | null {
  if (s.deletedKeys.length > 0) {
    return {
      tag: 'INV_NO_FALSE_DELETION',
      reason: `live upstream keys [${s.deletedKeys}] marked _deleted=true (live=[${s.liveKeys}])`,
    }
  }
  const missing = s.everLandedKeys.filter((k) => !s.liveKeys.includes(k))
  if (missing.length > 0) {
    return {
      tag: 'INV_NO_FALSE_REMOVAL',
      reason: `previously landed live keys [${missing}] permanently removed (live=[${s.liveKeys}])`,
    }
  }
  if (s.phase === 'idle' && s.metaRunStatus === 'succeeded' && !s.metaRevisionMatchesLive) {
    return {
      tag: 'INV_META_CONVERGENCE',
      reason: 'idle succeeded run left stale meta revision',
    }
  }
  if (s.dbStateCursor === 2 && !s.liveKeys.includes(3)) {
    return {
      tag: 'INV_NO_DATA_LOSS',
      reason: `cursor advanced to 2 without key 3 in liveKeys=[${s.liveKeys}]`,
    }
  }
  if (s.phase === 'idle' && s.metaRunStatus === 'interrupted' && !s.metaRevisionMatchesLive) {
    return {
      tag: 'INV_RESTART_RECHECK',
      reason: 'meta revision out of sync after crash and restart',
    }
  }
  return null
}

function exploreSyncProtocol(syncMode: SyncMode, deletes: DeleteMode) {
  const start: SyncModelState = {
    upstreamCursor: 1,
    snapshotDue: false,
    resyncRequested: false,
    syncMode,
    deletes,
    liveKeys: [],
    deletedKeys: [],
    dbStateCursor: null,
    seenTableExists: false,
    seenKeys: [],
    lastSnapshotDone: false,
    metaRunStatus: 'none',
    metaRevisionMatchesLive: true,
    phase: 'idle',
    readKind: 'none',
    reconcile: false,
    unfinishedState: null,
    passedStateToConnector: null,
    tempStageKeys: [],
    pendingCheckpoint: null,
    checkpointedThisRun: false,
    everLandedKeys: [],
  }

  const visited = new Set<string>([serializeState(start)])
  const queue: { state: SyncModelState; trace: string[] }[] = [{ state: start, trace: [] }]
  let head = 0
  let transitions = 0
  const violations: Violation[] = []
  const seenTags = new Set<string>()

  while (head < queue.length) {
    const current = queue[head]
    head++
    if (!current) break
    for (const tr of nextStates(current.state)) {
      transitions++
      const nextTrace = [...current.trace, tr.action]
      const issue = checkInvariants(tr.next)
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

describe('sync crash-recovery and checkpointing formal BFS', () => {
  test('snapshot sync with mark deletes has zero reachable invariant violations', () => {
    const result = exploreSyncProtocol('snapshot', 'mark')
    expect(result.states).toBeGreaterThan(20)
    expect(result.violations).toEqual([])
  })

  test('snapshot sync with remove deletes has zero reachable invariant violations', () => {
    const result = exploreSyncProtocol('snapshot', 'remove')
    expect(result.states).toBeGreaterThan(20)
    expect(result.violations).toEqual([])
  })

  test.failing(
    'incremental sync with scheduled snapshots and mark deletes avoids false deletion across crashes',
    () => {
      const result = exploreSyncProtocol('incremental', 'mark')
      expect(result.violations).toEqual([])
    },
  )

  test.failing(
    'incremental sync with scheduled snapshots and remove deletes avoids silent removal across crashes',
    () => {
      const result = exploreSyncProtocol('incremental', 'remove')
      expect(result.violations).toEqual([])
    },
  )
})
