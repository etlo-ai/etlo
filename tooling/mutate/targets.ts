import { existsSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { isHighStakesPath, normalizeRepoPath } from './diff.ts'

export type TargetGroup = 'security' | 'sync' | 'custom'

export interface MutationTarget {
  file: string
  group: TargetGroup
  stage1: readonly string[]
  stage2: readonly string[]
  includeSqlDurability: boolean
}

export const CURATED_TARGETS: readonly MutationTarget[] = [
  {
    file: 'packages/engine/src/shared/net.ts',
    group: 'security',
    stage1: ['packages/engine/src/shared/net.test.ts'],
    stage2: [
      'packages/engine/src/security/network.test.ts',
      'packages/engine/src/security/file-urls.test.ts',
      'packages/engine/src/security/community.test.ts',
    ],
    includeSqlDurability: false,
  },
  {
    file: 'packages/connector-sdk/src/network.ts',
    group: 'security',
    stage1: ['packages/connector-sdk/src/network.test.ts'],
    stage2: [
      'packages/engine/src/shared/net.test.ts',
      'packages/engine/src/security/network.test.ts',
      'packages/engine/src/security/browser.test.ts',
      'packages/engine/src/security/file-urls.test.ts',
      'packages/engine/src/security/ssh-tunnel.test.ts',
    ],
    includeSqlDurability: false,
  },
  {
    file: 'packages/connector-sdk/src/redact.ts',
    group: 'security',
    stage1: ['packages/connector-sdk/src/redact.test.ts'],
    stage2: [
      'packages/engine/src/security/secrets.test.ts',
      'packages/engine/src/security/like-filter-redaction.test.ts',
      'packages/engine/src/security/connector-masking.test.ts',
      'packages/engine/src/security/credential-reads.test.ts',
    ],
    includeSqlDurability: false,
  },
  {
    file: 'packages/engine/src/auth/principal.ts',
    group: 'security',
    stage1: ['packages/engine/src/auth/principal.test.ts'],
    stage2: [
      'packages/engine/src/security/engine-permissions.test.ts',
      'packages/engine/src/security/http-routes.test.ts',
      'packages/engine/src/auth/members.test.ts',
    ],
    includeSqlDurability: false,
  },
  {
    file: 'packages/engine/src/auth/proxy.ts',
    group: 'security',
    stage1: ['packages/engine/src/auth/proxy.test.ts'],
    stage2: [
      'packages/engine/src/security/mcp-server.test.ts',
      'packages/engine/src/http/server.test.ts',
      'packages/engine/src/auth/accounts.test.ts',
    ],
    includeSqlDurability: false,
  },
  {
    file: 'packages/engine/src/auth/members.ts',
    group: 'security',
    stage1: ['packages/engine/src/auth/members.test.ts'],
    stage2: [
      'packages/engine/src/auth/invitations.test.ts',
      'packages/engine/src/auth/accounts.test.ts',
      'packages/engine/src/security/http-routes.test.ts',
    ],
    includeSqlDurability: false,
  },
  {
    file: 'packages/engine/src/http/route-table.ts',
    group: 'security',
    stage1: ['packages/engine/src/http/api.test.ts'],
    stage2: ['packages/engine/src/http/server.test.ts', 'packages/engine/src/security/http-routes.test.ts'],
    includeSqlDurability: false,
  },
  {
    file: 'packages/engine/src/http/server.ts',
    group: 'security',
    stage1: ['packages/engine/src/http/server.test.ts'],
    stage2: [
      'packages/engine/src/http/server-compression.test.ts',
      'packages/engine/src/security/http-routes.test.ts',
      'packages/engine/src/security/mcp-server.test.ts',
    ],
    includeSqlDurability: false,
  },
  {
    file: 'packages/engine/src/mcp/request-guard.ts',
    group: 'security',
    stage1: ['packages/engine/src/security/mcp-server.test.ts'],
    stage2: [
      'packages/engine/src/mcp/mcp-server.test.ts',
      'packages/engine/src/security/mcp-access-tokens.test.ts',
    ],
    includeSqlDurability: false,
  },
  {
    file: 'packages/connector-sdk/src/declarative/zip-directory.ts',
    group: 'security',
    stage1: [
      'packages/connector-sdk/src/declarative/zip-files.test.ts',
      'packages/connector-sdk/src/declarative/zip-directory-glob.test.ts',
    ],
    stage2: [
      'packages/engine/src/security/file-archives.test.ts',
      'packages/engine/src/security/file-streams.test.ts',
    ],
    includeSqlDurability: false,
  },
  {
    file: 'packages/connector-sdk/src/declarative/zip-reader.ts',
    group: 'security',
    stage1: ['packages/connector-sdk/src/declarative/zip-files.test.ts'],
    stage2: [
      'packages/engine/src/security/file-archives.test.ts',
      'packages/engine/src/security/file-streams.test.ts',
    ],
    includeSqlDurability: false,
  },
  {
    file: 'packages/engine/src/sync/source-state.ts',
    group: 'sync',
    stage1: ['packages/engine/src/sync/source-state.test.ts'],
    stage2: ['packages/engine/src/sync/sync-service.test.ts'],
    includeSqlDurability: false,
  },
  {
    file: 'packages/engine/src/sync/plan.ts',
    group: 'sync',
    stage1: ['packages/engine/src/sync/plan.test.ts'],
    stage2: [
      'packages/engine/src/sync/sync.test.ts',
      'packages/engine/src/sync/stream-sync.test.ts',
      'packages/engine/src/sync/source-sync.test.ts',
    ],
    includeSqlDurability: false,
  },
  {
    file: 'packages/engine/src/sync/stream-health.ts',
    group: 'sync',
    stage1: ['packages/engine/src/sync/stream-health.test.ts'],
    stage2: ['packages/engine/src/sync/sync-service.test.ts', 'packages/engine/src/sync/source-sync.test.ts'],
    includeSqlDurability: false,
  },
  {
    file: 'packages/engine/src/sync/duckdb-merge.ts',
    group: 'sync',
    stage1: [
      'packages/engine/src/sync/landing-history.test.ts',
      'packages/engine/src/sync/landing-remove-deletes.test.ts',
      'packages/engine/src/sync/landing-remove-deletes-modes.test.ts',
    ],
    stage2: [
      'packages/engine/src/sync/landing.test.ts',
      'packages/engine/src/sync/landing-deletes.test.ts',
      'packages/engine/src/sync/landing-keys.test.ts',
      'packages/engine/src/sync/landing-evolve.test.ts',
      'packages/engine/src/sync/crash-merge.test.ts',
    ],
    includeSqlDurability: true,
  },
  {
    file: 'packages/engine/src/sync/repair.ts',
    group: 'sync',
    stage1: ['packages/engine/src/sync/sync-service.test.ts'],
    stage2: [
      'packages/engine/src/sync-control.test.ts',
      'packages/engine/src/security/secrets.test.ts',
      'packages/engine/src/security/runs.test.ts',
    ],
    includeSqlDurability: false,
  },
  {
    file: 'packages/engine/src/sync/duckdb-state-store.ts',
    group: 'sync',
    stage1: [
      'packages/engine/src/sync/resync.test.ts',
      'packages/engine/src/sync/landed-table.test.ts',
      'packages/engine/src/sync/landing.test.ts',
      'packages/engine/src/sync/landing-deletes.test.ts',
    ],
    stage2: [
      'packages/engine/src/sync/landing-history.test.ts',
      'packages/engine/src/sync/landing-remove-deletes.test.ts',
      'packages/engine/src/sync/landing-remove-deletes-modes.test.ts',
      'packages/engine/src/sync/source-sync.test.ts',
      'packages/engine/src/sync/crash-merge.test.ts',
      'packages/engine/src/sync/crash-overwrite.test.ts',
      'packages/engine/src/sync/crash-append.test.ts',
      'packages/engine/src/sync/crash-append-history.test.ts',
      'packages/engine/src/sync/landing-keys.test.ts',
      'packages/engine/src/sync/landing-shape-changes.test.ts',
      'packages/engine/src/sync/landing-evolve.test.ts',
      'packages/engine/src/sync/landing-read-again.test.ts',
      'packages/engine/src/sync/stream-sync.test.ts',
      'packages/engine/src/sync/stream-sync-resumable.test.ts',
      'packages/engine/src/sync/sync.test.ts',
    ],
    includeSqlDurability: false,
  },
  {
    file: 'packages/engine/src/sync/run-in-progress.ts',
    group: 'sync',
    stage1: ['packages/engine/src/sync/run-in-progress.test.ts'],
    stage2: ['packages/engine/src/sync/sync-service.test.ts'],
    includeSqlDurability: false,
  },
]

export const DIFF_TARGETS: readonly MutationTarget[] = [
  {
    file: 'packages/engine/src/sync/duckdb-destination.ts',
    group: 'sync',
    stage1: [
      'packages/engine/src/sync/duckdb-destination.test.ts',
      'packages/engine/src/sync/source-sync.test.ts',
    ],
    stage2: [
      'packages/engine/src/sync/duckdb-destination-refusals.test.ts',
      'packages/engine/src/sync/sync-service.test.ts',
      'packages/engine/src/sync/sync.test.ts',
    ],
    includeSqlDurability: false,
  },
  {
    file: 'packages/engine/src/sync/duckdb-evolve.ts',
    group: 'sync',
    stage1: [
      'packages/engine/src/sync/landing-evolve.test.ts',
      'packages/engine/src/sync/landing-shape-changes.test.ts',
      'packages/engine/src/sync/landing-type-changes.test.ts',
    ],
    stage2: [
      'packages/engine/src/sync/landing-carried-types.test.ts',
      'packages/engine/src/sync/landing-keys.test.ts',
      'packages/engine/src/sync/landing-history.test.ts',
      'packages/engine/src/sync/landing.test.ts',
      'packages/engine/src/sync/sync.test.ts',
    ],
    includeSqlDurability: false,
  },
  {
    file: 'packages/engine/src/sync/duckdb-stream-writer.ts',
    group: 'sync',
    stage1: [
      'packages/engine/src/sync/stream-sync.test.ts',
      'packages/engine/src/sync/stream-sync-resumable.test.ts',
      'packages/engine/src/sync/sync-delta.test.ts',
      'packages/engine/src/sync/landing-deletes.test.ts',
    ],
    stage2: [
      'packages/engine/src/sync/landing-history.test.ts',
      'packages/engine/src/sync/landing-read-again.test.ts',
      'packages/engine/src/sync/landing-remove-deletes.test.ts',
      'packages/engine/src/sync/landing-remove-deletes-modes.test.ts',
      'packages/engine/src/sync/resync.test.ts',
      'packages/engine/src/sync/source-sync.test.ts',
      'packages/engine/src/sync/crash-merge.test.ts',
      'packages/engine/src/sync/crash-overwrite.test.ts',
      'packages/engine/src/sync/crash-append.test.ts',
      'packages/engine/src/sync/crash-append-history.test.ts',
      'packages/engine/src/sync/unchanged-revisions.test.ts',
      'packages/engine/src/sync/sync.test.ts',
    ],
    includeSqlDurability: false,
  },
  {
    file: 'packages/engine/src/sync/sync-service.ts',
    group: 'sync',
    stage1: ['packages/engine/src/sync/sync-service.test.ts', 'packages/engine/src/sync/schedule.test.ts'],
    stage2: ['packages/engine/src/sync/resync.test.ts', 'packages/engine/src/sync/sync.test.ts'],
    includeSqlDurability: false,
  },
  {
    file: 'packages/engine/src/sync/row-chunk-fill.ts',
    group: 'sync',
    stage1: [
      'packages/engine/src/sync/chunk-append.test.ts',
      'packages/engine/src/sync/vector-fill.pbt.test.ts',
    ],
    stage2: ['packages/engine/src/sync/sync.test.ts'],
    includeSqlDurability: false,
  },
  {
    file: 'packages/engine/src/sync/vector-fill.ts',
    group: 'sync',
    stage1: [
      'packages/engine/src/sync/chunk-append.test.ts',
      'packages/engine/src/sync/vector-fill.pbt.test.ts',
    ],
    stage2: ['packages/engine/src/sync/wire-column-batch.test.ts', 'packages/engine/src/sync/sync.test.ts'],
    includeSqlDurability: false,
  },
  {
    file: 'packages/engine/src/sync/duckdb-rebuild.ts',
    group: 'sync',
    stage1: [
      'packages/engine/src/sync/duckdb-rebuild.test.ts',
      'packages/engine/src/sync/duckdb-destination.test.ts',
    ],
    stage2: ['packages/engine/src/sync/landing-read-again.test.ts'],
    includeSqlDurability: false,
  },
  {
    file: 'packages/engine/src/sync/column-batch-ops.ts',
    group: 'sync',
    stage1: [
      'packages/engine/src/sync/column-batch.test.ts',
      'packages/engine/src/sync/chunk-append.test.ts',
    ],
    stage2: ['packages/engine/src/sync/wire-column-batch.test.ts'],
    includeSqlDurability: false,
  },
  {
    file: 'packages/engine/src/http/json-response.ts',
    group: 'security',
    stage1: [
      'packages/engine/src/http/json-response.test.ts',
      'packages/engine/src/http/server.test.ts',
      'packages/engine/src/http/server-compression.test.ts',
    ],
    stage2: ['packages/engine/src/http/api.test.ts'],
    includeSqlDurability: false,
  },
  {
    file: 'apps/desktop/electron/startup.ts',
    group: 'security',
    stage1: ['apps/desktop/electron/startup.test.ts'],
    stage2: [],
    includeSqlDurability: false,
  },
  {
    file: 'packages/engine/src/http/events-http.ts',
    group: 'security',
    stage1: ['packages/engine/src/http/events-hub.test.ts'],
    stage2: ['packages/engine/src/http/server.test.ts'],
    includeSqlDurability: false,
  },
]

const KNOWN_BY_FILE = new Map([...CURATED_TARGETS, ...DIFF_TARGETS].map((target) => [target.file, target]))

const DIRECTORY_FALLBACK_TESTS: readonly { prefix: string; tests: readonly string[] }[] = [
  {
    prefix: 'packages/engine/src/auth/',
    tests: [
      'packages/engine/src/auth/accounts.test.ts',
      'packages/engine/src/security/http-routes.test.ts',
      'packages/engine/src/security/engine-permissions.test.ts',
    ],
  },
  {
    prefix: 'packages/engine/src/http/',
    tests: [
      'packages/engine/src/http/api.test.ts',
      'packages/engine/src/http/server.test.ts',
      'packages/engine/src/security/http-routes.test.ts',
    ],
  },
  {
    prefix: 'packages/engine/src/mcp/',
    tests: [
      'packages/engine/src/security/mcp-server.test.ts',
      'packages/engine/src/mcp/mcp-server.test.ts',
      'packages/engine/src/security/mcp-access-tokens.test.ts',
    ],
  },
  {
    prefix: 'packages/engine/src/sync/',
    tests: ['packages/engine/src/sync/sync-service.test.ts', 'packages/engine/src/sync/sync.test.ts'],
  },
  {
    prefix: 'packages/connector-sdk/src/declarative/expression',
    tests: ['packages/connector-sdk/src/declarative/expressions.test.ts'],
  },
  {
    prefix: 'packages/connector-sdk/src/declarative/zip-',
    tests: [
      'packages/connector-sdk/src/declarative/zip-files.test.ts',
      'packages/engine/src/security/file-archives.test.ts',
    ],
  },
]

function colocatedTestFor(file: string, cwd: string): string | null {
  const candidates = [file.replace(/\.tsx$/, '.test.tsx'), file.replace(/\.ts$/, '.test.ts')]
  for (const candidate of candidates) {
    if (candidate !== file && existsSync(resolve(cwd, candidate))) return candidate
  }
  return null
}

function fallbackTestsFor(file: string, cwd: string): string[] {
  const matched = DIRECTORY_FALLBACK_TESTS.find((entry) => file.startsWith(entry.prefix))
  if (!matched) return []
  return matched.tests.filter((testFile) => existsSync(resolve(cwd, testFile)))
}

function inferGroup(file: string): TargetGroup {
  if (file.startsWith('packages/engine/src/sync/')) return 'sync'
  if (isHighStakesPath(file)) return 'security'
  return 'custom'
}

export function resolveMutationTarget(inputPath: string, cwd: string): MutationTarget {
  const relativePath = isAbsolute(inputPath) ? relative(cwd, inputPath) : inputPath
  const normalized = normalizeRepoPath(relativePath)
  const curated = KNOWN_BY_FILE.get(normalized)
  if (curated) return curated

  const colocated = colocatedTestFor(normalized, cwd)
  const fallbacks = fallbackTestsFor(normalized, cwd).filter((testFile) => testFile !== colocated)
  const stage1 = colocated ? [colocated] : fallbacks.slice(0, 1)
  const stage2 = colocated ? fallbacks : fallbacks.slice(1)

  return {
    file: normalized,
    group: inferGroup(normalized),
    stage1,
    stage2,
    includeSqlDurability: normalized.endsWith('duckdb-merge.ts'),
  }
}
