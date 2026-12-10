import type { LintCase } from './lint-cases.ts'

export const cases: LintCase[] = [
  { rule: 'query-keys-registry', code: 'useQuery({ queryKey: queryKeys.overview, queryFn })', hits: 0 },
  {
    rule: 'query-keys-registry',
    code: 'queryClient.invalidateQueries({ queryKey: queryKeys.dashboard.all })',
    hits: 0,
  },
  {
    rule: 'query-keys-registry',
    code: "useQuery({ queryKey: ['overview'], queryFn })",
    says: 'query-keys.ts',
    hits: 1,
  },
  {
    rule: 'query-keys-registry',
    code: "queryClient.invalidateQueries({ queryKey: ['dashboard'] })",
    says: 'query-keys.ts',
    hits: 1,
  },
  {
    rule: 'query-keys-registry',
    code: "queryClient.setQueryData(['settings'], value)",
    says: 'query-keys.ts',
    hits: 1,
  },
  {
    rule: 'query-keys-registry',
    code: "useQuery({ queryKey: ['overview'] as const, queryFn })",
    says: 'query-keys.ts',
    hits: 1,
  },
  {
    rule: 'query-keys-registry',
    code: "queryClient.setQueryData(['settings'] as const, value)",
    says: 'query-keys.ts',
    hits: 1,
  },

  { rule: 'no-raw-fetch-in-ui', code: 'client.overview()', hits: 0 },
  { rule: 'no-raw-fetch-in-ui', code: 'api.fetch()', hits: 0 },
  { rule: 'no-raw-fetch-in-ui', code: "fetch('/api/overview')", says: '~/lib/engine', hits: 1 },
  { rule: 'no-raw-fetch-in-ui', code: "window.fetch('/api/overview')", says: '~/lib/engine', hits: 1 },
  { rule: 'no-raw-fetch-in-ui', code: "globalThis.fetch('/api/overview')", says: '~/lib/engine', hits: 1 },

  { rule: 'no-mock-module-in-tests', code: 'const fn = mock(() => 1)', hits: 0 },
  {
    rule: 'no-mock-module-in-tests',
    code: "mock.module('../db/duckdb.ts', () => ({}))",
    says: '--no-isolate',
    hits: 1,
  },
  {
    rule: 'no-mock-module-in-tests',
    code: "jest.mock('../db/duckdb.ts')",
    says: '--no-isolate',
    hits: 1,
  },

  { rule: 'test-cleanup', code: 'const x = 1', ext: 'test.ts', hits: 0 },
  {
    rule: 'test-cleanup',
    code: 'afterEach(cleanup)\nasync function f() { await openTestEngine() }',
    ext: 'test.ts',
    hits: 0,
  },
  {
    rule: 'test-cleanup',
    code: 'async function f() { await openTestEngine() }',
    ext: 'test.ts',
    says: 'afterEach(cleanup)',
    hits: 1,
  },
  {
    rule: 'test-cleanup',
    code: "import { cleanup, openTestEngine } from '../testing/harness.ts'\nasync function f() { await openTestEngine() }",
    ext: 'test.ts',
    says: 'afterEach(cleanup)',
    hits: 1,
  },
  {
    rule: 'test-cleanup',
    code: 'async function f() { await openTestEngine(); onCleanup(() => {}) }',
    ext: 'test.ts',
    hits: 0,
  },
  {
    rule: 'test-cleanup',
    code: 'function f() { serveTestEngine(engine) }',
    ext: 'test.ts',
    says: 'afterEach(cleanup)',
    hits: 1,
  },

  { rule: 'no-debug-tag', code: "const label = 'debug mode'", hits: 0 },
  {
    rule: 'no-debug-tag',
    code: "console.log('[DEBUG-sync] state')",
    says: '[DEBUG-...]',
    hits: 1,
  },
  {
    rule: 'no-debug-tag',
    code: 'console.log(`[DEBUG-1] ${id}`)',
    says: '[DEBUG-...]',
    hits: 1,
  },

  {
    rule: 'engine-client-test-reset',
    code: "import { client, reloadEngine } from './engine'\nglobalThis.window = {}\nreloadEngine()",
    ext: 'test.ts',
    hits: 0,
  },
  {
    rule: 'engine-client-test-reset',
    code: "import { client } from './engine'\nglobalThis.window = { etlo: {} }",
    ext: 'test.ts',
    says: 'reloadEngine()',
    hits: 1,
  },
  {
    rule: 'engine-client-test-reset',
    code: "import { client } from '~/lib/engine'\nglobalThis.window = { etlo: {} }",
    ext: 'test.ts',
    says: 'reloadEngine()',
    hits: 1,
  },
  {
    rule: 'engine-client-test-reset',
    code: "import { engineHeaders } from './engine'\nglobalThis.window = {}",
    ext: 'test.ts',
    hits: 0,
  },
]
