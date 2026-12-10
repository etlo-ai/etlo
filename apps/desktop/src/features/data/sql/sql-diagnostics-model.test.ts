import { describe, expect, test } from 'bun:test'
import type { QueryProfileOperator, QueryProfileSummary, SqlLintWarning } from '@etlo/engine'
import {
  deriveProfileDiagnostics,
  describeRowGroupPruning,
  formatDurationMs,
  formatOperatorShare,
  formatRowCount,
  formatRowGroupPruning,
  formatWarningCount,
  hasDiagnosticsContent,
  hasProfileAlerts,
  operatorDisplayName,
  profileAlerts,
  topProfileOperators,
} from '~/features/data/sql/sql-diagnostics-model'

function makeOperator(overrides: Partial<QueryProfileOperator> = {}): QueryProfileOperator {
  return {
    name: 'SEQ_SCAN',
    type: 'TABLE_SCAN',
    timingMs: 12,
    pctOfTotal: 40,
    rowsScanned: 1_000,
    rowGroupsScanned: 2,
    totalRowGroups: 8,
    intermediateRows: 1_000,
    detail: 'Table: orders',
    ...overrides,
  }
}

function makeProfile(overrides: Partial<QueryProfileSummary> = {}): QueryProfileSummary {
  return {
    totalTimeMs: 42,
    cpuTimeMs: 36,
    rowsScanned: 10_000,
    rowGroupsScanned: 2,
    totalRowGroups: 10,
    intermediateRows: 12_000,
    intermediateSizeBytes: 512 * 1024,
    peakBufferMemoryBytes: 12 * 1024 * 1024,
    peakTempDirBytes: 0,
    spilledBytes: 0,
    bytesRead: 4 * 1024 * 1024,
    bytesWritten: 0,
    spilledToDisk: false,
    zeroRowGroupPruning: false,
    highRowAmplification: false,
    topOperators: [makeOperator()],
    ...overrides,
  }
}

describe('formatDurationMs', () => {
  test('handles zero, sub-millisecond, millisecond, and second ranges', () => {
    expect(formatDurationMs(0)).toBe('0 ms')
    expect(formatDurationMs(-5)).toBe('0 ms')
    expect(formatDurationMs(Number.NaN)).toBe('0 ms')
    expect(formatDurationMs(0.4)).toBe('<1 ms')
    expect(formatDurationMs(4.26)).toBe('4.3 ms')
    expect(formatDurationMs(42.4)).toBe('42 ms')
    expect(formatDurationMs(1250)).toBe('1.25 s')
    expect(formatDurationMs(2000)).toBe('2 s')
  })
})

describe('formatRowCount', () => {
  test('formats exact integers below 100k and compact counts at or above 100k', () => {
    expect(formatRowCount(0)).toBe('0')
    expect(formatRowCount(-10)).toBe('0')
    expect(formatRowCount(12_345)).toBe('12,345')
    expect(formatRowCount(250_000)).toBe('250K')
    expect(formatRowCount(1_250_000)).toBe('1.3M')
  })
})

describe('row-group pruning helpers', () => {
  test('formats scanned vs total row groups with pruned percentage', () => {
    expect(formatRowGroupPruning(0, 0)).toBe('0 / 0')
    expect(formatRowGroupPruning(3, 10)).toBe('3 / 10 (70% pruned)')
    expect(formatRowGroupPruning(10, 10)).toBe('10 / 10 (0% pruned)')
    expect(formatRowGroupPruning(0, 8)).toBe('0 / 8 (100% pruned)')
    expect(formatRowGroupPruning(15, 10)).toBe('10 / 10 (0% pruned)')
  })

  test('describes absence of row groups as a none union variant', () => {
    expect(
      describeRowGroupPruning({
        rowGroupsScanned: 0,
        totalRowGroups: 0,
        zeroRowGroupPruning: false,
      }),
    ).toEqual({ kind: 'none' })
  })

  test('describes measured row-group pruning ratios and unpruned flag', () => {
    expect(
      describeRowGroupPruning({
        rowGroupsScanned: 3,
        totalRowGroups: 12,
        zeroRowGroupPruning: false,
      }),
    ).toEqual({
      kind: 'measured',
      scanned: 3,
      total: 12,
      scannedPct: 25,
      prunedPct: 75,
      label: '3 / 12 (75% pruned)',
      unpruned: false,
    })

    expect(
      describeRowGroupPruning({
        rowGroupsScanned: 8,
        totalRowGroups: 8,
        zeroRowGroupPruning: true,
      }),
    ).toMatchObject({
      kind: 'measured',
      scannedPct: 100,
      prunedPct: 0,
      unpruned: true,
    })
  })
})

describe('operator timing share helpers', () => {
  test('formats percentage shares with clamping and sub-percent floor', () => {
    expect(formatOperatorShare(0)).toBe('0%')
    expect(formatOperatorShare(-4)).toBe('0%')
    expect(formatOperatorShare(0.4)).toBe('<1%')
    expect(formatOperatorShare(42.54)).toBe('42.5%')
    expect(formatOperatorShare(140)).toBe('100%')
  })

  test('ranks top operators by timing share then duration and caps at three', () => {
    const profile = makeProfile({
      topOperators: [
        makeOperator({ name: 'PROJECTION', pctOfTotal: 5, timingMs: 2 }),
        makeOperator({ name: 'HASH_JOIN', pctOfTotal: 55, timingMs: 30 }),
        makeOperator({ name: 'HASH_GROUP_BY', pctOfTotal: 25, timingMs: 14 }),
        makeOperator({ name: 'SEQ_SCAN', pctOfTotal: 25, timingMs: 18 }),
      ],
    })
    const top = topProfileOperators(profile)
    expect(top.map((op) => op.name)).toEqual(['HASH_JOIN', 'SEQ_SCAN', 'HASH_GROUP_BY'])
    expect(topProfileOperators(profile, 2).map((op) => op.name)).toEqual(['HASH_JOIN', 'SEQ_SCAN'])
    expect(topProfileOperators(profile, 0)).toEqual([])
  })

  test('falls back from blank operator name to type and generic label', () => {
    expect(operatorDisplayName({ name: 'HASH_JOIN', type: 'JOIN' })).toBe('HASH_JOIN')
    expect(operatorDisplayName({ name: '   ', type: 'FILTER' })).toBe('FILTER')
    expect(operatorDisplayName({ name: '', type: '' })).toBe('OPERATOR')
  })
})

describe('profile alert derivation', () => {
  test('returns no alerts for a healthy profile', () => {
    const profile = makeProfile()
    expect(hasProfileAlerts(profile)).toBe(false)
    expect(profileAlerts(profile)).toEqual([])
  })

  test('derives destructive spill alert and handles zero spilled bytes', () => {
    const profile = makeProfile({
      spilledToDisk: true,
      spilledBytes: 64 * 1024 * 1024,
      peakTempDirBytes: 128 * 1024 * 1024,
    })
    expect(hasProfileAlerts(profile)).toBe(true)
    expect(profileAlerts(profile)).toMatchObject([{ kind: 'spill', tone: 'destructive' }])

    const zeroSpill = makeProfile({ spilledToDisk: true, spilledBytes: 0, peakTempDirBytes: 0 })
    expect(profileAlerts(zeroSpill)).toMatchObject([{ kind: 'spill', tone: 'destructive' }])
  })

  test('derives zero pruning and high row amplification alerts in order', () => {
    const profile = makeProfile({
      spilledToDisk: true,
      spilledBytes: 10 * 1024 * 1024,
      zeroRowGroupPruning: true,
      rowGroupsScanned: 24,
      totalRowGroups: 24,
      highRowAmplification: true,
      rowsScanned: 10_000,
      intermediateRows: 45_000,
    })
    const alerts = profileAlerts(profile)
    expect(alerts.map((alert) => alert.kind)).toEqual(['spill', 'no-pruning', 'row-amplification'])
    expect(alerts.map((alert) => alert.tone)).toEqual(['destructive', 'warning', 'warning'])
  })
})

describe('diagnostics helpers', () => {
  test('checks diagnostics presence across warnings and profile state variants', () => {
    const warning: SqlLintWarning = {
      code: 'non_sargable_time_where',
      where: 'query',
      message: 'Wrapping created_at in date_trunc prevents row-group pruning.',
      fix: 'Compare created_at directly against timestamp bounds.',
    }
    expect(formatWarningCount(1)).not.toBe(formatWarningCount(3))
    expect(hasDiagnosticsContent([], { kind: 'idle' })).toBe(false)
    expect(hasDiagnosticsContent([], { kind: 'error', message: 'fail' })).toBe(false)
    expect(hasDiagnosticsContent([warning], { kind: 'idle' })).toBe(true)
    expect(hasDiagnosticsContent([], { kind: 'loading' })).toBe(true)
    expect(hasDiagnosticsContent([], { kind: 'ready', profile: makeProfile(), refreshing: false })).toBe(true)
  })

  test('deriveProfileDiagnostics ignores stale profiles after SQL edits and surfaces current states', () => {
    const profile = makeProfile()
    expect(
      deriveProfileDiagnostics({
        sql: 'select 2',
        profiledSql: 'select 1',
        profile,
        isPending: false,
        error: null,
      }),
    ).toEqual({ kind: 'idle' })

    expect(
      deriveProfileDiagnostics({
        sql: '  ',
        profiledSql: '',
        profile,
        isPending: true,
        error: new Error('boom'),
      }),
    ).toEqual({ kind: 'idle' })

    expect(
      deriveProfileDiagnostics({
        sql: '  select 1  ',
        profiledSql: 'select 1',
        profile,
        isPending: false,
        error: null,
      }),
    ).toEqual({ kind: 'ready', profile, refreshing: false })

    expect(
      deriveProfileDiagnostics({
        sql: 'select 1',
        profiledSql: 'select 1',
        profile: undefined,
        isPending: true,
        error: null,
      }),
    ).toEqual({ kind: 'loading' })

    expect(
      deriveProfileDiagnostics({
        sql: 'select 1',
        profiledSql: 'select 1',
        profile: undefined,
        isPending: false,
        error: new Error('Query refused'),
      }),
    ).toEqual({ kind: 'error', message: 'Query refused' })
  })
})
