type TestOutcome = 'passed' | 'failed' | 'skipped' | 'failed-outside-a-test'

export interface TestCase {
  file: string
  line: number | 'none'
  name: string
  outcome: TestOutcome
}

export type JunitReport = { kind: 'written'; xml: string } | { kind: 'missing' }

export interface ParallelRun {
  exitCode: number
  report: JunitReport
  summary: string
}

export type RerunPlan =
  | { kind: 'passed' }
  | { kind: 'rerun'; files: string[]; failed: TestCase[] }
  | { kind: 'not-rerun'; why: string }

export interface RerunVerdict {
  passed: boolean
  lines: string[]
}

export const MOST_FILES_RERUN = 10

const TAG = /<(\/?)(testsuite|testcase|failure|error|skipped)\b((?:"[^"]*"|[^>"])*)>/g

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }

function unescapeXml(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      return String.fromCodePoint(parseInt(entity.slice(2), 16))
    }
    if (entity.startsWith('#')) return String.fromCodePoint(Number(entity.slice(1)))
    return ENTITIES[entity] ?? whole
  })
}

function attribute(attributes: string, name: string): string {
  const value = new RegExp(`\\b${name}="([^"]*)"`).exec(attributes)?.[1]
  return value === undefined ? '' : unescapeXml(value)
}

export function testCases(junit: string): TestCase[] {
  const cases: TestCase[] = []
  const suites: string[] = []
  for (const [, closing, tag, attributes = ''] of junit.matchAll(TAG)) {
    const selfClosing = attributes.endsWith('/')
    if (tag === 'testsuite') {
      if (closing) suites.pop()
      else if (!selfClosing) suites.push(attribute(attributes, 'name'))
    } else if (tag === 'testcase' && !closing) {
      const name = [...suites.slice(1), attribute(attributes, 'name')].join(' > ')
      const line = attribute(attributes, 'line')
      cases.push({
        file: attribute(attributes, 'file'),
        line: line === '' ? 'none' : Number(line),
        name,
        outcome: 'passed',
      })
    } else if (!closing) {
      const last = cases.at(-1)
      if (!last) continue
      if (tag === 'skipped') last.outcome = 'skipped'
      else last.outcome = last.line === 'none' ? 'failed-outside-a-test' : 'failed'
    }
  }
  return cases
}

type Counts = { kind: 'read'; fail: number; errors: number } | { kind: 'not-read' }

const RAN_LINE = /^Ran \d+ tests? across \d+ files?\. \[.+\]$/

const COUNT_LINE = /^\s*(\d+) (.+)$/

function countsBunPrintedLast(output: string): Counts {
  const lines = Bun.stripANSI(output).trimEnd().split('\n')
  if (!RAN_LINE.test(lines.at(-1) ?? '')) return { kind: 'not-read' }
  const counts: { count: number; of: string }[] = []
  for (const line of lines.slice(0, -1).reverse()) {
    const [, count, of] = COUNT_LINE.exec(line) ?? []
    if (count === undefined || of === undefined) break
    counts.push({ count: Number(count), of })
  }
  const fail = counts.find(({ of }) => of === 'fail')
  const errors = counts.find(({ of }) => of === 'error' || of === 'errors')
  return fail ? { kind: 'read', fail: fail.count, errors: errors?.count ?? 0 } : { kind: 'not-read' }
}

function key(test: TestCase): string {
  return `${test.file} > ${test.name}`
}

export function planRerun(run: ParallelRun): RerunPlan {
  if (run.exitCode === 0) return { kind: 'passed' }
  if (run.report.kind === 'missing') {
    return { kind: 'not-rerun', why: 'The parallel run left no report of its tests, so nothing is rerun.' }
  }
  const counts = countsBunPrintedLast(run.summary)
  if (counts.kind === 'not-read') {
    return {
      kind: 'not-rerun',
      why:
        "The parallel run's output does not end with bun's counts of its tests (the run was cut short, or " +
        'something printed after them), so nothing is rerun.',
    }
  }
  const cases = testCases(run.report.xml)
  const failed = cases.filter((test) => test.outcome === 'failed')
  const failedOutsideATest = cases.some((test) => test.outcome === 'failed-outside-a-test')
  if (failed.length === 0 || failedOutsideATest || counts.fail !== failed.length || counts.errors > 0) {
    return {
      kind: 'not-rerun',
      why:
        'The parallel run failed outside any one test (a file that did not load, a hook that threw, a worker ' +
        'that crashed, or an error between tests), so nothing is rerun.',
    }
  }
  const sharesItsName = failed.find((test) => cases.filter((other) => key(other) === key(test)).length > 1)
  if (sharesItsName) {
    return {
      kind: 'not-rerun',
      why: `More than one test is named ${key(sharesItsName)}, and a rerun could not tell which of them passed, so nothing is rerun. Give each its own name.`,
    }
  }
  const files = [...new Set(failed.map((test) => test.file))]
  if (files.length > MOST_FILES_RERUN) {
    return {
      kind: 'not-rerun',
      why: `Tests failed in ${files.length} files, more than the ${MOST_FILES_RERUN} a rerun takes, so nothing is rerun.`,
    }
  }
  return { kind: 'rerun', files, failed }
}

type RerunOutcome = 'passed' | 'failed' | 'skipped' | 'did-not-run' | 'ran-more-than-once'

const RERUN_LINE: Record<RerunOutcome, string> = {
  passed: 'Failed in the parallel run, passed when its file was rerun alone',
  failed: 'Failed again when its file was rerun alone',
  skipped: 'Was skipped when its file was rerun alone',
  'did-not-run': 'Did not run when its file was rerun alone',
  'ran-more-than-once': 'Ran more than once under one name when its file was rerun alone',
}

function rerunOutcome(test: TestCase, rerun: TestCase[]): RerunOutcome {
  const again = rerun.filter((ran) => key(ran) === key(test) && ran.line === test.line)
  const [only] = again
  if (only === undefined) return 'did-not-run'
  if (again.length > 1) return 'ran-more-than-once'
  return only.outcome === 'failed-outside-a-test' ? 'failed' : only.outcome
}

export function rerunVerdict(failed: TestCase[], rerun: TestCase[], rerunExitCode: number): RerunVerdict {
  const outcomes = failed.map((test) => ({ test, outcome: rerunOutcome(test, rerun) }))
  return {
    passed: rerunExitCode === 0 && outcomes.every(({ outcome }) => outcome === 'passed'),
    lines: outcomes.map(({ test, outcome }) => `${RERUN_LINE[outcome]}: ${key(test)}`),
  }
}
