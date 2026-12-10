export type TestScope = { kind: 'none' } | { kind: 'all' } | { kind: 'changed'; extraTargets: string[] }

const CHANGED_PREFIXES = ['packages/', 'apps/', 'tooling/', 'scripts/']

const FULL_SUITE_PREFIXES = [
  'patches/',
  '.githooks/',
  '.claude/hooks/',
  'packages/engine/src/testing/',
  'packages/engine/src/connector-side/',
]

const FULL_SUITE_FILES = new Set([
  'package.json',
  'bun.lock',
  'bunfig.toml',
  'knip.jsonc',
  'packages/engine/scripts/seed-demo-workspace.ts',
  'scripts/test.ts',
  'scripts/test-preload.ts',
  'scripts/test-cache.ts',
  'scripts/test-runs.ts',
  'scripts/test-rerun.ts',
  'scripts/test-partition.ts',
  'scripts/test-slots.ts',
  'scripts/test-scope.ts',
])

const SKILL_YAML = /^\.(?:agents|claude)\/skills\/.+\.ya?ml$/
const TSCONFIG_FILE = /(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/
const TS_SOURCE = /\.tsx?$/

function isDocOnly(path: string): boolean {
  return path.endsWith('.md') || SKILL_YAML.test(path)
}

function forcesFullSuite(path: string): boolean {
  if (FULL_SUITE_FILES.has(path)) return true
  if (path.endsWith('/package.json') || TSCONFIG_FILE.test(path)) return true
  return FULL_SUITE_PREFIXES.some((prefix) => path.startsWith(prefix))
}

function isChangedEligible(path: string): boolean {
  if (path === '.oxlintrc.json') return true
  if (path.startsWith('apps/desktop/src/') && path.endsWith('.css')) return true
  return TS_SOURCE.test(path) && CHANGED_PREFIXES.some((prefix) => path.startsWith(prefix))
}

function extraTargetFor(path: string): string | undefined {
  if (path === '.oxlintrc.json') return 'tooling'
  if (path.startsWith('apps/desktop/src/')) return 'apps/desktop/src/styles/colors.test.ts'
  if (path.startsWith('packages/engine/src/agent/sign-ins/')) {
    return 'packages/engine/src/agent/sign-ins/sign-ins.test.ts'
  }
  return undefined
}

export function testScopeFor(paths: string[]): TestScope {
  let sawCode = false
  const extraTargets = new Set<string>()
  for (const path of paths) {
    if (isDocOnly(path)) continue
    sawCode = true
    if (forcesFullSuite(path) || !isChangedEligible(path)) return { kind: 'all' }
    const extra = extraTargetFor(path)
    if (extra) extraTargets.add(extra)
  }
  if (!sawCode) return { kind: 'none' }
  return { kind: 'changed', extraTargets: [...extraTargets] }
}

if (import.meta.main) {
  const scope = testScopeFor(process.argv.slice(2))
  if (scope.kind === 'all') console.log('all')
  else if (scope.kind === 'changed') console.log(['changed', ...scope.extraTargets].join('\n'))
}
