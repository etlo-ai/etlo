import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { report, runScript } from './run-quietly'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function packageWith(scripts: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'etlo-run-quietly-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'quietly', scripts }))
  return dir
}

test("a script's run keeps what it printed on both streams and its exit code, without the command echoed", async () => {
  const dir = packageWith({ noisy: 'echo out && echo err >&2 && exit 3' })

  const run = await runScript('noisy', dir)

  expect(run.exitCode).toBe(3)
  expect(run.output.split('\n').filter(Boolean).sort()).toEqual(['err', 'out'])
})

test('scripts that all passed are reported on one line', () => {
  const runs = [
    { script: 'lint', exitCode: 0, output: 'Done in 3.6s\n' },
    { script: 'knip', exitCode: 0, output: '' },
  ]

  expect(report(runs, 3_700)).toBe('Passed: lint, knip (3.7s)')
})

test('a script that failed is reported with all it printed, and the ones that passed by name alone', () => {
  const runs = [
    { script: 'lint', exitCode: 1, output: 'x  no-unused-vars\n\nFound 1 error.\n' },
    { script: 'knip', exitCode: 0, output: 'Done in 2.6s\n' },
    { script: 'fmt:check', exitCode: 2, output: 'a.ts\n' },
  ]

  expect(report(runs, 4_000)).toBe(
    [
      'lint failed (exit code 1):\nx  no-unused-vars\n\nFound 1 error.\n',
      'fmt:check failed (exit code 2):\na.ts\n',
      'Failed: lint, fmt:check. Passed: knip.',
    ].join('\n'),
  )
})

test('a failure with nothing passing names only the failure', () => {
  expect(report([{ script: 'lint', exitCode: 1, output: 'bad\n' }], 1_000)).toBe(
    'lint failed (exit code 1):\nbad\n\nFailed: lint.',
  )
})
