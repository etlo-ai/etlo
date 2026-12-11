import { describe, expect, test } from 'bun:test'
import { filterHighStakesChanges, isHighStakesPath, parseUnifiedDiff } from './diff.ts'

describe('unified diff parsing and high-stakes path filtering', () => {
  test('parses single-line, multi-line, deletion-only, and deleted-file hunks accurately', () => {
    const diff = [
      'diff --git a/packages/engine/src/auth/proxy.ts b/packages/engine/src/auth/proxy.ts',
      '--- a/packages/engine/src/auth/proxy.ts',
      '+++ b/packages/engine/src/auth/proxy.ts',
      '@@ -12,0 +13 @@ export function a() {}',
      '+  if (ok) return true',
      '@@ -30,2 +31,3 @@ export function b() {}',
      '+  line1',
      '+  line2',
      '+  line3',
      '@@ -33,0 +34,2 @@ adjacent hunk',
      '+  line4',
      '+  line5',
      '@@ -50,4 +55,0 @@ pure deletion',
      '-removed',
      'diff --git a/packages/engine/src/auth/old.ts b/packages/engine/src/auth/old.ts',
      '--- a/packages/engine/src/auth/old.ts',
      '+++ /dev/null',
      '@@ -1,5 +0,0 @@',
      '-gone',
      'diff --git a/apps/desktop/src/App.tsx b/apps/desktop/src/App.tsx',
      '--- a/apps/desktop/src/App.tsx',
      '+++ b/apps/desktop/src/App.tsx',
      '@@ -4 +4,2 @@',
      '+  const x = 1',
    ].join('\n')

    const parsed = parseUnifiedDiff(diff)
    expect(parsed).toEqual([
      {
        file: 'packages/engine/src/auth/proxy.ts',
        ranges: [
          { startLine: 13, endLine: 13 },
          { startLine: 31, endLine: 35 },
        ],
      },
      {
        file: 'apps/desktop/src/App.tsx',
        ranges: [{ startLine: 4, endLine: 5 }],
      },
    ])

    expect(filterHighStakesChanges(parsed)).toEqual([
      {
        file: 'packages/engine/src/auth/proxy.ts',
        ranges: [
          { startLine: 13, endLine: 13 },
          { startLine: 31, endLine: 35 },
        ],
      },
    ])
  })

  test('matches high-stakes production paths and excludes tests, fixtures, migrations, and UI files', () => {
    expect(isHighStakesPath('apps/desktop/electron/startup.ts')).toBe(true)
    expect(isHighStakesPath('packages/engine/src/auth/principal.ts')).toBe(true)
    expect(isHighStakesPath('./packages/engine/src/http/server.ts')).toBe(true)
    expect(isHighStakesPath('packages/engine/src/mcp/request-guard.ts')).toBe(true)
    expect(isHighStakesPath('packages/engine/src/sync/duckdb-merge.ts')).toBe(true)
    expect(isHighStakesPath('packages/engine/src/shared/net.ts')).toBe(true)
    expect(isHighStakesPath('packages/connector-sdk/src/network.ts')).toBe(true)
    expect(isHighStakesPath('packages/connector-sdk/src/redact.ts')).toBe(true)
    expect(isHighStakesPath('packages/connector-sdk/src/declarative/zip-directory.ts')).toBe(true)
    expect(isHighStakesPath('packages/connector-sdk/src/declarative/zip-reader.ts')).toBe(true)
    expect(isHighStakesPath('packages/connector-sdk/src/declarative/expressions.ts')).toBe(true)
    expect(isHighStakesPath('packages/connector-sdk/src/declarative/expression-limits.ts')).toBe(true)

    expect(isHighStakesPath('packages/engine/src/auth/principal.test.ts')).toBe(false)
    expect(isHighStakesPath('packages/engine/src/sync/crash-fixtures.ts')).toBe(false)
    expect(isHighStakesPath('packages/engine/src/auth/migrations/001.sql')).toBe(false)
    expect(isHighStakesPath('packages/engine/src/shared/clock.ts')).toBe(false)
    expect(isHighStakesPath('apps/desktop/src/App.tsx')).toBe(false)
  })
})
