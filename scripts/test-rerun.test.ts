import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MOST_FILES_RERUN, planRerun, rerunVerdict, testCases, type TestCase } from './test-rerun'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const JUNIT = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="4" assertions="3" failures="2" skipped="0" time="0.07">
  <testsuite name="a.test.ts" file="a.test.ts" tests="1" assertions="1" failures="0" skipped="0" time="0.001">
    <testcase name="passes" classname="" time="0.0001" file="a.test.ts" line="3" assertions="1" />
  </testsuite>
  <testsuite name="sub/b.test.ts" file="sub/b.test.ts" tests="3" assertions="2" failures="2" skipped="0" time="0.05">
    <testsuite name="outer &quot;q&quot; &amp; &lt;x&gt;" file="sub/b.test.ts" line="2" tests="1" failures="1">
      <testsuite name="inner" file="sub/b.test.ts" line="2" tests="1" failures="1">
        <testcase name="deep one" classname="inner &gt; outer" time="0.00006" file="sub/b.test.ts" line="2" assertions="1">
          <failure type="AssertionError" message="Expected: &gt; 0">AssertionError: Expected: &gt; 0&#10;</failure>
        </testcase>
      </testsuite>
    </testsuite>
    <testcase name="times out" classname="" time="0.05" file="sub/b.test.ts" line="3" assertions="0">
      <failure type="TimeoutError" message="test timed out" />
    </testcase>
    <testcase name="after a describe" classname="" time="0.0001" file="sub/b.test.ts" line="4" assertions="1" />
  </testsuite>
</testsuites>`

const SUMMARY = '\n 2 pass\n 2 fail\n 3 expect() calls\nRan 4 tests across 2 files. [71.00ms]\n'

const deepOne: TestCase = {
  file: 'sub/b.test.ts',
  line: 2,
  name: 'outer "q" & <x> > inner > deep one',
  outcome: 'failed',
}
const timesOut: TestCase = { file: 'sub/b.test.ts', line: 3, name: 'times out', outcome: 'failed' }

function written(xml: string) {
  return { kind: 'written' as const, xml }
}

test('a test is named by its describe blocks, outermost first, and failed when it holds a failure', () => {
  expect(testCases(JUNIT)).toEqual([
    { file: 'a.test.ts', line: 3, name: 'passes', outcome: 'passed' },
    deepOne,
    timesOut,
    { file: 'sub/b.test.ts', line: 4, name: 'after a describe', outcome: 'passed' },
  ])
})

test('the report bun writes is read as bun names its tests', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'etlo-test-rerun-'))
  dirs.push(dir)
  writeFileSync(
    join(dir, 'one.test.ts'),
    "import { describe, expect, test } from 'bun:test'\n" +
      "describe('a <group>', () => { test('fails', () => { expect(1).toBe(2) }) })\n" +
      "test('passes', () => {})\n",
  )
  const run = Bun.spawn([process.execPath, 'test', '--reporter=junit', '--reporter-outfile=report.xml'], {
    cwd: dir,
    stdio: ['ignore', 'ignore', 'ignore'],
  })
  await run.exited

  expect(testCases(await Bun.file(join(dir, 'report.xml')).text())).toEqual([
    { file: 'one.test.ts', line: 2, name: 'a <group> > fails', outcome: 'failed' },
    { file: 'one.test.ts', line: 3, name: 'passes', outcome: 'passed' },
  ])
})

test('the report bun writes tells a skipped test, and a failure outside any test, from a test that failed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'etlo-test-rerun-'))
  dirs.push(dir)
  writeFileSync(
    join(dir, 'one.test.ts'),
    "import { afterAll, expect, test } from 'bun:test'\n" +
      "afterAll(() => { throw new Error('the hook broke') })\n" +
      "test.skipIf(true)('skipped', () => { expect(1).toBe(2) })\n" +
      "test.todo('to do')\n" +
      "test('passes', () => {})\n" +
      "test('fails', () => { expect(1).toBe(2) })\n",
  )
  const run = Bun.spawn([process.execPath, 'test', '--reporter=junit', '--reporter-outfile=report.xml'], {
    cwd: dir,
    stdio: ['ignore', 'ignore', 'ignore'],
  })
  await run.exited

  expect(testCases(await Bun.file(join(dir, 'report.xml')).text())).toEqual([
    { file: 'one.test.ts', line: 3, name: 'skipped', outcome: 'skipped' },
    { file: 'one.test.ts', line: 4, name: 'to do', outcome: 'skipped' },
    { file: 'one.test.ts', line: 5, name: 'passes', outcome: 'passed' },
    { file: 'one.test.ts', line: 6, name: 'fails', outcome: 'failed' },
    { file: 'one.test.ts', line: 'none', name: '(unnamed)', outcome: 'failed-outside-a-test' },
  ])
})

test('a run that failed in tests alone reruns the files those tests are in', () => {
  expect(planRerun({ exitCode: 1, report: written(JUNIT), summary: SUMMARY })).toEqual({
    kind: 'rerun',
    files: ['sub/b.test.ts'],
    failed: [deepOne, timesOut],
  })
})

test('a run that passed reruns nothing', () => {
  expect(planRerun({ exitCode: 0, report: written(JUNIT), summary: SUMMARY })).toEqual({ kind: 'passed' })
})

test('a run that failed outside any one test reruns nothing, and says why', () => {
  const failedToLoad = SUMMARY.replace(' 2 fail', ' 3 fail\n 1 error')
  const counted = planRerun({ exitCode: 1, report: written(JUNIT), summary: failedToLoad })
  const uncounted = planRerun({
    exitCode: 1,
    report: written(JUNIT),
    summary: SUMMARY.replace(' 2 fail', ''),
  })
  const unreported = planRerun({ exitCode: 1, report: { kind: 'missing' }, summary: SUMMARY })
  const nothingFailed = planRerun({
    exitCode: 1,
    report: written(JUNIT.replaceAll(/<failure[^>]*>/g, '')),
    summary: SUMMARY,
  })

  expect(counted).toEqual({ kind: 'not-rerun', why: expect.stringContaining('outside any one test') })
  expect(uncounted).toEqual({ kind: 'not-rerun', why: expect.stringContaining("bun's counts") })
  expect(unreported).toEqual({ kind: 'not-rerun', why: expect.stringContaining('no report') })
  expect(nothingFailed).toEqual({ kind: 'not-rerun', why: expect.stringContaining('outside any one test') })
})

test('a run with a failure bun reports without a line, as it does for an afterAll hook or a crashed worker, reruns nothing', () => {
  const withAFailureNamed = (name: string) =>
    JUNIT.replace(
      '<testcase name="after a describe"',
      `<testcase name="${name}" classname="" time="0.0001" file="sub/b.test.ts" assertions="0"><failure type="Error" message="broke" /></testcase>\n    <testcase name="after a describe"`,
    )
  const summary = SUMMARY.replace(' 2 fail', ' 3 fail')

  for (const name of ['(unnamed)', '(worker crashed)']) {
    expect(planRerun({ exitCode: 1, report: written(withAFailureNamed(name)), summary })).toEqual({
      kind: 'not-rerun',
      why: expect.stringContaining('outside any one test'),
    })
  }
})

test('a failed test that shares its name with another test of its file reruns nothing', () => {
  const twice = JUNIT.replace('name="after a describe"', 'name="times out"')

  expect(planRerun({ exitCode: 1, report: written(twice), summary: SUMMARY })).toEqual({
    kind: 'not-rerun',
    why: expect.stringContaining('sub/b.test.ts > times out'),
  })
})

test("bun's own counts are the ones that end the output, whatever a test printed before them and in whatever color", () => {
  const countsOfATestThenAnError = `\n 2 fail\n 0 errors\n${SUMMARY.replace(' 2 fail', ' 3 fail\n 1 error')}`
  const anErrorCountOfATest = `\u001B[31m 7 errors\u001B[0m\n${SUMMARY}`
  const colored = SUMMARY.replace(' 2 fail', '\u001B[31m 2 fail\u001B[0m')

  expect(planRerun({ exitCode: 1, report: written(JUNIT), summary: countsOfATestThenAnError })).toEqual({
    kind: 'not-rerun',
    why: expect.stringContaining('outside any one test'),
  })
  expect(planRerun({ exitCode: 1, report: written(JUNIT), summary: anErrorCountOfATest })).toMatchObject({
    kind: 'rerun',
  })
  expect(planRerun({ exitCode: 1, report: written(JUNIT), summary: colored })).toMatchObject({
    kind: 'rerun',
  })
})

test("output that does not end with bun's counts reruns nothing: something printed after them, or they were cut off", () => {
  const anErrorThenALateCount = `${SUMMARY.replace(' 2 fail', ' 2 fail\n 1 error')} 0 errors\n`
  const cutOff = 'x'.repeat(200)

  for (const summary of [anErrorThenALateCount, `${SUMMARY}a late line\n`, cutOff]) {
    expect(planRerun({ exitCode: 1, report: written(JUNIT), summary })).toEqual({
      kind: 'not-rerun',
      why: expect.stringContaining("bun's counts"),
    })
  }
})

test('a run whose failures spread over more files than a rerun takes reruns nothing', () => {
  const files = Array.from({ length: MOST_FILES_RERUN + 1 }, (_, index) => `f${index}.test.ts`)
  const xml = files
    .map(
      (file) =>
        `<testsuite name="${file}" file="${file}"><testcase name="t" file="${file}" line="1"><failure /></testcase></testsuite>`,
    )
    .join('\n')
  const summary = `\n 0 pass\n ${files.length} fail\nRan ${files.length} tests across ${files.length} files. [1.00ms]\n`

  expect(planRerun({ exitCode: 1, report: written(xml), summary })).toEqual({
    kind: 'not-rerun',
    why: expect.stringContaining(`more than the ${MOST_FILES_RERUN}`),
  })
})

test('a test that passes on the rerun passes the run, and is named as having failed first', () => {
  const rerun: TestCase[] = [
    { ...deepOne, outcome: 'passed' },
    { ...timesOut, outcome: 'passed' },
  ]

  expect(rerunVerdict([deepOne, timesOut], rerun, 0)).toEqual({
    passed: true,
    lines: [
      'Failed in the parallel run, passed when its file was rerun alone: sub/b.test.ts > outer "q" & <x> > inner > deep one',
      'Failed in the parallel run, passed when its file was rerun alone: sub/b.test.ts > times out',
    ],
  })
})

test('a test that fails again, or does not run again, fails the run', () => {
  const rerun = [deepOne]

  expect(rerunVerdict([deepOne, timesOut], rerun, 1)).toEqual({
    passed: false,
    lines: [
      'Failed again when its file was rerun alone: sub/b.test.ts > outer "q" & <x> > inner > deep one',
      'Did not run when its file was rerun alone: sub/b.test.ts > times out',
    ],
  })
})

test('a test the rerun skipped, left out, replaced by one of its name on another line, or ran twice fails the run, whatever the rerun exited with', () => {
  const skipped = rerunVerdict([timesOut], [{ ...timesOut, outcome: 'skipped' }], 0)
  const leftOut = rerunVerdict([timesOut], [{ ...deepOne, outcome: 'passed' }], 0)
  const replaced = rerunVerdict([timesOut], [{ ...timesOut, line: 9, outcome: 'passed' }], 0)
  const twice = rerunVerdict(
    [timesOut],
    [
      { ...timesOut, outcome: 'passed' },
      { ...timesOut, outcome: 'passed' },
    ],
    0,
  )

  expect(skipped).toEqual({
    passed: false,
    lines: ['Was skipped when its file was rerun alone: sub/b.test.ts > times out'],
  })
  expect(leftOut).toEqual({
    passed: false,
    lines: ['Did not run when its file was rerun alone: sub/b.test.ts > times out'],
  })
  expect(replaced).toEqual(leftOut)
  expect(twice).toEqual({
    passed: false,
    lines: ['Ran more than once under one name when its file was rerun alone: sub/b.test.ts > times out'],
  })
})

test('a rerun that fails in another test of the file fails the run', () => {
  expect(rerunVerdict([timesOut], [{ ...timesOut, outcome: 'passed' }], 1)).toMatchObject({ passed: false })
})
