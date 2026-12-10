import { describe, expect, test } from 'bun:test'

type WapTopology = 'linear_full' | 'linear_incremental' | 'diamond_check'

type BuildPhase =
  | 'idle'
  | 'a_staged'
  | 'a_published_db'
  | 'a_rev_recorded'
  | 'a_done'
  | 'b_staged'
  | 'b_published_db'
  | 'b_rev_recorded'

interface WapState {
  topology: WapTopology
  rawRev: 1 | 2
  rawGood: boolean
  aLiveVersion: 0 | 1 | 2
  aStagedExists: boolean
  bLiveVersion: 'none' | 'v1_v1' | 'v2_v2' | 'torn_a1_raw2'
  bStagedExists: boolean
  metaARev: number
  metaARowCount: number
  metaAFingerprintHash: number
  metaAInputKeyRawRev: number
  metaASavedDepRawRev: number
  metaACheckStatus: 'none' | 'passing' | 'blocked'
  metaAHeldLive: boolean
  metaBRev: number
  metaBInputKeyARev: number
  metaBInputKeyRawRev: number
  phase: BuildPhase
  aPlanIncremental: boolean
  aOldPartRows: number
  aOldPartHash: number
  aNewPartRows: number
  aNewPartHash: number
}

interface WapTransition {
  action: string
  next: WapState
}

interface WapViolation {
  tag: string
  reason: string
  trace: string[]
}

function serializeWap(s: WapState): string {
  return JSON.stringify(Object.values(s))
}

function idleWapTransitions(s: WapState): WapTransition[] {
  const out: WapTransition[] = []
  if (s.rawRev === 1) {
    out.push({
      action: 'sync_raw_v2_good',
      next: { ...s, rawRev: 2, rawGood: true },
    })
    if (s.topology === 'diamond_check') {
      out.push({
        action: 'sync_raw_v2_bad_data',
        next: { ...s, rawRev: 2, rawGood: false },
      })
    }
  } else if (!s.rawGood) {
    out.push({
      action: 'upstream_fixes_data',
      next: { ...s, rawGood: true },
    })
  }

  const aNeedsBuild = s.metaAInputKeyRawRev !== s.rawRev || s.metaARev === 0
  if (aNeedsBuild) {
    const canInc =
      s.topology === 'linear_incremental' &&
      s.metaARev > 0 &&
      s.metaASavedDepRawRev > 0 &&
      s.rawRev > s.metaASavedDepRawRev
    out.push({
      action: `stage_A(mode=${canInc ? 'incremental' : 'full'})`,
      next: {
        ...s,
        phase: 'a_staged',
        aStagedExists: true,
        aPlanIncremental: canInc,
      },
    })
  } else {
    out.push({
      action: 'reuse_A_check_B',
      next: { ...s, phase: 'a_done' },
    })
  }
  return out
}

function activeWapTransitions(s: WapState): WapTransition[] {
  const out: WapTransition[] = [
    {
      action: `crash_and_restart_sweep(at=${s.phase})`,
      next: {
        ...s,
        phase: 'idle',
        aStagedExists: false,
        bStagedExists: false,
        aPlanIncremental: false,
        aOldPartRows: 0,
        aOldPartHash: 0,
        aNewPartRows: 0,
        aNewPartHash: 0,
      },
    },
  ]

  switch (s.phase) {
    case 'idle':
      return out
    case 'a_staged':
      if (s.topology === 'diamond_check' && !s.rawGood) {
        out.push({
          action: 'checks_A_blocked_hold_live',
          next: {
            ...s,
            phase: 'a_done',
            aStagedExists: false,
            metaAInputKeyRawRev: 0,
            metaACheckStatus: 'blocked',
            metaAHeldLive: s.metaARev > 0,
          },
        })
      } else if (s.aPlanIncremental) {
        const oldRows = s.aLiveVersion === 2 ? 2 : 0
        const oldHash = s.aLiveVersion === 2 ? 20 : 0
        out.push({
          action: `publish_A_incremental_duckdb(oldRows=${oldRows}, newRows=2)`,
          next: {
            ...s,
            phase: 'a_published_db',
            aLiveVersion: 2,
            aStagedExists: false,
            aOldPartRows: oldRows,
            aOldPartHash: oldHash,
            aNewPartRows: 2,
            aNewPartHash: 20,
          },
        })
      } else {
        out.push({
          action: `publish_A_full_duckdb(v=${s.rawRev})`,
          next: {
            ...s,
            phase: 'a_published_db',
            aLiveVersion: s.rawRev,
            aStagedExists: false,
          },
        })
      }
      return out
    case 'a_published_db':
      if (s.aPlanIncremental) {
        const nextRows = s.metaARowCount - s.aOldPartRows + s.aNewPartRows
        const nextHash = s.metaAFingerprintHash - s.aOldPartHash + s.aNewPartHash
        const changed = nextRows !== s.metaARowCount || nextHash !== s.metaAFingerprintHash
        const nextRev = changed ? Math.min(4, s.metaARev + 1) : s.metaARev
        out.push({
          action: `record_A_incremental_rev(rows=${nextRows}, hash=${nextHash}, bumped=${changed})`,
          next: {
            ...s,
            phase: 'a_rev_recorded',
            metaARowCount: nextRows,
            metaAFingerprintHash: nextHash,
            metaARev: nextRev,
          },
        })
      } else {
        const actualRows = s.aLiveVersion === 1 ? 1 : 3
        const actualHash = s.aLiveVersion === 1 ? 10 : 30
        const changed =
          actualRows !== s.metaARowCount || actualHash !== s.metaAFingerprintHash || s.metaARev === 0
        const nextRev = changed ? Math.min(4, s.metaARev + 1) : s.metaARev
        out.push({
          action: `record_A_full_rev(rows=${actualRows}, hash=${actualHash}, bumped=${changed})`,
          next: {
            ...s,
            phase: 'a_rev_recorded',
            metaARowCount: actualRows,
            metaAFingerprintHash: actualHash,
            metaARev: nextRev,
          },
        })
      }
      return out
    case 'a_rev_recorded':
      out.push({
        action: 'commit_A_meta_published',
        next: {
          ...s,
          phase: 'a_done',
          metaAInputKeyRawRev: s.rawRev,
          metaASavedDepRawRev: s.rawRev,
          metaACheckStatus: s.topology === 'diamond_check' ? 'passing' : 'none',
          metaAHeldLive: false,
        },
      })
      return out
    case 'a_done': {
      const bNeedsBuild =
        s.topology === 'diamond_check'
          ? s.metaBInputKeyARev !== s.metaARev || s.metaBInputKeyRawRev !== s.rawRev || s.metaBRev === 0
          : s.metaBInputKeyARev !== s.metaARev || s.metaBRev === 0
      if (!bNeedsBuild || s.aLiveVersion === 0) {
        out.push({ action: 'reuse_or_skip_B_finish_build', next: { ...s, phase: 'idle' } })
      } else {
        out.push({
          action: `stage_B(reads_A=v${s.aLiveVersion}, raw=v${s.rawRev})`,
          next: { ...s, phase: 'b_staged', bStagedExists: true },
        })
      }
      return out
    }
    case 'b_staged': {
      const nextB: WapState['bLiveVersion'] =
        s.topology === 'diamond_check' && s.aLiveVersion === 1 && s.rawRev === 2
          ? 'torn_a1_raw2'
          : s.aLiveVersion === 1
            ? 'v1_v1'
            : 'v2_v2'
      out.push({
        action: `publish_B_duckdb(result=${nextB})`,
        next: { ...s, phase: 'b_published_db', bLiveVersion: nextB, bStagedExists: false },
      })
      return out
    }
    case 'b_published_db':
      out.push({
        action: 'record_B_rev',
        next: { ...s, phase: 'b_rev_recorded', metaBRev: Math.min(4, s.metaBRev + 1) },
      })
      return out
    case 'b_rev_recorded':
      out.push({
        action: 'commit_B_meta_published',
        next: {
          ...s,
          phase: 'idle',
          metaBInputKeyARev: s.metaARev,
          metaBInputKeyRawRev: s.rawRev,
        },
      })
      return out
  }
}

function checkWapInvariants(s: WapState): { tag: string; reason: string } | null {
  if (s.phase === 'idle' && (s.aStagedExists || s.bStagedExists)) {
    return { tag: 'INV_NO_ORPHAN_STAGE', reason: 'staged table orphaned while idle' }
  }
  if (s.phase === 'idle' && s.metaAInputKeyRawRev === s.rawRev && s.aLiveVersion > 0) {
    const actualRows = s.aLiveVersion === 1 ? 1 : 3
    const actualHash = s.aLiveVersion === 1 ? 10 : 30
    if (s.metaARowCount !== actualRows || s.metaAFingerprintHash !== actualHash) {
      return {
        tag: 'INV_META_FINGERPRINT_TRUTH',
        reason: `live A has ${actualRows} rows (hash=${actualHash}) but settled meta recorded ${s.metaARowCount} rows (hash=${s.metaAFingerprintHash})`,
      }
    }
    if (s.aLiveVersion === 2 && s.bLiveVersion === 'v1_v1' && s.metaBInputKeyARev === s.metaARev) {
      return {
        tag: 'INV_DOWNSTREAM_CONVERGENCE',
        reason: `A settled on v2 while B stayed on stale v1_v1 with inputKeyARev=${s.metaBInputKeyARev}`,
      }
    }
  }
  if (s.bLiveVersion === 'torn_a1_raw2') {
    return {
      tag: 'INV_NO_TORN_DIAMOND',
      reason: 'B published a torn snapshot joining held-live A@v1 with unchecked raw@v2',
    }
  }
  return null
}

function exploreWapProtocol(topology: WapTopology) {
  const start: WapState = {
    topology,
    rawRev: 1,
    rawGood: true,
    aLiveVersion: 0,
    aStagedExists: false,
    bLiveVersion: 'none',
    bStagedExists: false,
    metaARev: 0,
    metaARowCount: 0,
    metaAFingerprintHash: 0,
    metaAInputKeyRawRev: 0,
    metaASavedDepRawRev: 0,
    metaACheckStatus: 'none',
    metaAHeldLive: false,
    metaBRev: 0,
    metaBInputKeyARev: 0,
    metaBInputKeyRawRev: 0,
    phase: 'idle',
    aPlanIncremental: false,
    aOldPartRows: 0,
    aOldPartHash: 0,
    aNewPartRows: 0,
    aNewPartHash: 0,
  }

  const visited = new Set<string>([serializeWap(start)])
  const queue: { state: WapState; trace: string[] }[] = [{ state: start, trace: [] }]
  let head = 0
  let transitions = 0
  const violations: WapViolation[] = []
  const seenTags = new Set<string>()

  while (head < queue.length) {
    const current = queue[head]
    head++
    if (!current) break
    const nexts =
      current.state.phase === 'idle' ? idleWapTransitions(current.state) : activeWapTransitions(current.state)
    for (const tr of nexts) {
      transitions++
      const nextTrace = [...current.trace, tr.action]
      const issue = checkWapInvariants(tr.next)
      if (issue) {
        if (!seenTags.has(issue.tag)) {
          seenTags.add(issue.tag)
          violations.push({ tag: issue.tag, reason: issue.reason, trace: nextTrace })
        }
        continue
      }
      const key = serializeWap(tr.next)
      if (!visited.has(key)) {
        visited.add(key)
        queue.push({ state: tr.next, trace: nextTrace })
      }
    }
  }

  return { states: visited.size, transitions, violations }
}

describe('WAP model staging, checks and revisions formal BFS', () => {
  test('full-rebuild linear DAG converges across every crash boundary with zero violations', () => {
    const result = exploreWapProtocol('linear_full')
    expect(result.states).toBeGreaterThan(20)
    expect(result.violations).toEqual([])
  })

  test('startup sweep eliminates orphaned staged tables in every topology', () => {
    for (const topology of ['linear_full', 'linear_incremental', 'diamond_check'] as const) {
      const result = exploreWapProtocol(topology)
      const orphanViolations = result.violations.filter((v) => v.tag === 'INV_NO_ORPHAN_STAGE')
      expect(orphanViolations).toEqual([])
    }
  })

  test.failing(
    'incremental publish preserves meta fingerprint and downstream convergence across SIGKILL after DuckDB publish',
    () => {
      const result = exploreWapProtocol('linear_incremental')
      expect(result.violations).toEqual([])
    },
  )

  test.failing(
    'diamond DAG with blocking check never publishes a torn downstream snapshot joining held-live A with new raw',
    () => {
      const result = exploreWapProtocol('diamond_check')
      expect(result.violations).toEqual([])
    },
  )
})
