import { join } from 'node:path'

export type ProofGateCheck = 'run-built' | 'specimen'

const UI_WATCH_PREFIXES = [
  'apps/desktop/src/',
  'apps/desktop/vite.config.ts',
  'apps/desktop/index.html',
  'packages/theme/',
  'scripts/proof/',
  'scripts/proof.ts',
] as const

const SPECIMEN_WATCH_PREFIXES = [
  'apps/desktop/src/components/ui/',
  'apps/desktop/src/styles/',
  'apps/desktop/src/features/specimen/',
  'packages/theme/',
  'scripts/proof/specimen-audit.ts',
] as const

function matchesAny(paths: readonly string[], prefixes: readonly string[]): boolean {
  return paths.some((path) => prefixes.some((prefix) => path.startsWith(prefix)))
}

export function proofChecksFor(paths: readonly string[]): ProofGateCheck[] {
  const checks: ProofGateCheck[] = []
  if (matchesAny(paths, UI_WATCH_PREFIXES)) checks.push('run-built')
  if (matchesAny(paths, SPECIMEN_WATCH_PREFIXES)) checks.push('specimen')
  return checks
}

const root = join(import.meta.dir, '..')

async function runGateCheck(check: ProofGateCheck): Promise<boolean> {
  const proofArgs =
    check === 'run-built'
      ? ['run', '--built', '--rebuild', '--clean-workspace']
      : ['specimen', '--built', '--clean-workspace']
  console.log(`The merge touches UI or proof code, so the proof gate runs (${proofArgs.join(' ')}).`)
  const run = Bun.spawn(
    [
      process.execPath,
      join(root, 'scripts/test-slots.ts'),
      '--slot=proof',
      process.execPath,
      join(root, 'scripts/proof.ts'),
      ...proofArgs,
    ],
    {
      cwd: root,
      env: { ...process.env, ETLO_PROOF_NO_AUTO_DAEMON: '1' },
      stdio: ['inherit', 'inherit', 'inherit'],
    },
  )
  return (await run.exited) === 0
}

if (import.meta.main) {
  if (process.env.ETLO_SKIP_PROOF === '1') {
    console.log('Skipping proof gate (ETLO_SKIP_PROOF=1).')
    process.exit(0)
  }
  const checks = proofChecksFor(process.argv.slice(2))
  for (const check of checks) {
    if (!(await runGateCheck(check))) process.exit(1)
  }
}
