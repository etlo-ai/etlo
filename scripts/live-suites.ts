import { join } from 'node:path'

interface LiveSuite {
  name: string
  watches: string[]
  tests: string
}

export const LIVE_SUITES: LiveSuite[] = [
  {
    name: 'Postgres',
    watches: [
      'packages/connectors/src/postgres/',
      'packages/connectors/package.json',
      'patches/pg-copy-streams@7.0.0.patch',
      'packages/connector-sdk/src/tls.ts',
      'packages/connector-sdk/src/tls-authorities.ts',
      'packages/connector-sdk/src/tls-settings.ts',
      'packages/connector-sdk/src/tunnel-settings.ts',
      'packages/connector-sdk/src/dial-stages.ts',
      'packages/engine/src/connector-side/guarded-dial.ts',
      'packages/engine/src/connector-side/ssh-tunnel.ts',
      'packages/engine/src/connector-side/session-from-start.ts',
      'packages/engine/src/testing/ssh-bastion.ts',
      'packages/engine/src/connector-process/subprocess-launcher.ts',
      'packages/engine/src/testing/postgres/',
    ],
    tests: 'packages/engine/src/testing/postgres/',
  },
]

export const suitesTouchedBy = (paths: string[]) =>
  LIVE_SUITES.filter(({ watches }) =>
    paths.some((path) => watches.some((watched) => path.startsWith(watched))),
  )

const root = join(import.meta.dir, '..')

async function runSuite({ name, tests }: LiveSuite) {
  console.log(`The commit touches what the ${name} live suite tests, so it runs too (${tests}).`)
  const run = Bun.spawn([process.execPath, join(root, 'scripts/test.ts'), tests], {
    cwd: root,
    stdio: ['inherit', 'inherit', 'inherit'],
  })
  return (await run.exited) === 0
}

if (import.meta.main) {
  let passed = true
  for (const suite of suitesTouchedBy(process.argv.slice(2))) passed = (await runSuite(suite)) && passed
  process.exit(passed ? 0 : 1)
}
