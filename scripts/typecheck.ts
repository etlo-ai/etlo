import { availableParallelism } from 'node:os'

const CONCURRENCY = Math.min(6, Math.max(3, availableParallelism()))

const projects = [
  'apps/desktop',
  'packages/engine',
  'scripts',
  'packages/connector-sdk',
  'packages/connectors',
  'apps/community',
  'packages/calendar/tsconfig.test.json',
  'tooling/oxlint-plugin',
  'packages/theme/tsconfig.test.json',
  'tooling/mutate',
  'packages/charts/tsconfig.test.json',
  'packages/theme',
  'packages/live-value/tsconfig.test.json',
  'packages/live-value',
  'packages/calendar',
  'packages/charts',
]

interface TypecheckResult {
  project: string
  output: string
  passed: boolean
}

async function typecheck(project: string): Promise<TypecheckResult> {
  const run = Bun.spawn(['tsc', '--noEmit', '-p', project], { stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ])
  return { project, output: stdout + stderr, passed: code === 0 }
}

async function runPool<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = Array.from<R>({ length: items.length })
  let next = 0
  async function worker() {
    while (next < items.length) {
      const index = next++
      const item = items[index]
      if (item !== undefined) results[index] = await work(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

const results = await runPool(projects, CONCURRENCY, typecheck)
const failed = results.filter((result) => !result.passed)
for (const result of failed) {
  console.error(`${result.project}:\n${result.output.trimEnd()}\n`)
}
if (failed.length > 0) {
  const names = failed.map((result) => result.project).join(', ')
  console.error(`Typecheck failed in ${names}.`)
  process.exit(1)
}
