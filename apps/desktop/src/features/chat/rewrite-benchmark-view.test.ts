import { describe, expect, test } from 'bun:test'
import type { QueryProfileSummary } from '@etlo/engine'
import { rewriteBenchmarkView, type VerifyRewritePart } from './rewrite-benchmark-view'

function profile(overrides: Partial<QueryProfileSummary> = {}): QueryProfileSummary {
  return {
    totalTimeMs: 100,
    cpuTimeMs: 120,
    rowsScanned: 200_000,
    rowGroupsScanned: 20,
    totalRowGroups: 20,
    intermediateRows: 1000,
    intermediateSizeBytes: 64_000,
    peakBufferMemoryBytes: 1_000_000,
    peakTempDirBytes: 0,
    spilledBytes: 0,
    bytesRead: 0,
    bytesWritten: 0,
    spilledToDisk: false,
    zeroRowGroupPruning: false,
    highRowAmplification: false,
    topOperators: [],
    ...overrides,
  }
}

function partOf(override: Record<string, unknown>): VerifyRewritePart {
  return {
    type: 'tool-verify_query_rewrite',
    toolCallId: 'call-1',
    state: 'input-available',
    input: {
      originalSql: 'select count(*) from raw.events',
      candidateSql: 'select sum(n) from models.daily_events',
    },
    ...override,
  } as VerifyRewritePart
}

describe('rewriteBenchmarkView', () => {
  test('formats verified measured speedup with proportional bars and pruning highlights', () => {
    const view = rewriteBenchmarkView(
      partOf({
        state: 'output-available',
        output: {
          equivalent: true,
          rowCount: 276,
          exactChecked: true,
          benchmark: {
            kind: 'measured',
            original: profile({ totalTimeMs: 276, cpuTimeMs: 320, rowGroupsScanned: 34, totalRowGroups: 34 }),
            candidate: profile({ totalTimeMs: 0.6, cpuTimeMs: 1.2, rowGroupsScanned: 2, totalRowGroups: 34 }),
            speedup: 460,
            rowGroupsSaved: 32,
          },
        },
      }),
      false,
    )

    expect(view).toMatchObject({
      tone: 'verified',
      badgeTone: 'success',
      label: '460× faster',
      summary: '276 rows · exact match',
      metrics: {
        beforeTime: '276 ms',
        afterTime: '<1 ms',
        beforePct: 100,
        afterPct: 4,
        beforeMeta: '34/34 rg',
        afterMeta: '2/34 rg',
        highlights: ['32 row groups pruned', 'CPU 320 ms → 1.2 ms'],
        faster: true,
        slower: false,
      },
    })
  })

  test('marks slower rewrites with warning tone and handles unavailable benchmarks', () => {
    const slower = rewriteBenchmarkView(
      partOf({
        state: 'output-available',
        output: {
          equivalent: true,
          rowCount: 10,
          exactChecked: false,
          benchmark: {
            kind: 'measured',
            original: profile({ totalTimeMs: 10, totalRowGroups: 0, rowsScanned: 500 }),
            candidate: profile({ totalTimeMs: 25, totalRowGroups: 0, rowsScanned: 500 }),
            speedup: 0.4,
            rowGroupsSaved: 0,
          },
        },
      }),
      false,
    )
    expect(slower).toMatchObject({
      tone: 'verified',
      badgeTone: 'warning',
      label: '2.5× slower',
      summary: '10 rows · fingerprint match',
      metrics: { beforePct: 40, afterPct: 100, faster: false, slower: true },
    })

    const unavailable = rewriteBenchmarkView(
      partOf({
        state: 'output-available',
        output: {
          equivalent: true,
          rowCount: 12,
          exactChecked: true,
          benchmark: { kind: 'unavailable' },
        },
      }),
      false,
    )
    expect(unavailable).toMatchObject({
      tone: 'verified',
      badgeTone: 'success',
      label: 'Equivalent',
      metrics: null,
    })
  })

  test('explains row and schema mismatches and handles checking/stopped/failed states', () => {
    expect(
      rewriteBenchmarkView(
        partOf({
          state: 'output-available',
          output: { equivalent: false, reason: 'rows-differ', originalRows: 100, candidateRows: 98 },
        }),
        false,
      ),
    ).toMatchObject({
      tone: 'differs',
      label: 'Rows differ',
      detail: '100 rows before vs 98 rows after',
    })

    expect(
      rewriteBenchmarkView(
        partOf({
          state: 'output-available',
          output: {
            equivalent: false,
            reason: 'schema-mismatch',
            originalColumns: [{ name: 'a', type: 'INT', kind: 'number' }],
            candidateColumns: [{ name: 'b', type: 'INT', kind: 'number' }],
          },
        }),
        false,
      ),
    ).toMatchObject({
      tone: 'differs',
      label: 'Schema mismatch',
      detail: 'Columns differ (a → b)',
    })

    expect(rewriteBenchmarkView(partOf({ state: 'input-available' }), true)).toMatchObject({
      tone: 'checking',
      label: 'Checking',
    })
    expect(rewriteBenchmarkView(partOf({ state: 'input-available' }), false)).toMatchObject({
      tone: 'stopped',
      label: 'Stopped',
    })
    expect(
      rewriteBenchmarkView(partOf({ state: 'output-error', errorText: 'Refused' }), false),
    ).toMatchObject({
      tone: 'failed',
      label: 'Failed',
      errorText: 'Refused',
    })
  })
})
