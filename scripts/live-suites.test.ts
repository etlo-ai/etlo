import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { LIVE_SUITES, suitesTouchedBy } from './live-suites.ts'

const names = (paths: string[]) => suitesTouchedBy(paths).map(({ name }) => name)

test('a commit touching the Postgres connector or the shared connection layer runs the Postgres live suite', () => {
  expect(names(['packages/connectors/src/postgres/postgres.ts'])).toEqual(['Postgres'])
  expect(names(['README.md', 'packages/engine/src/connector-side/guarded-dial.ts'])).toEqual(['Postgres'])
  expect(names(['packages/engine/src/testing/postgres/tables.live.test.ts'])).toEqual(['Postgres'])
  expect(names(['packages/engine/src/connector-side/session-from-start.ts'])).toEqual(['Postgres'])
})

test('a commit touching neither runs no live suite', () => {
  expect(
    names(['packages/connectors/src/csv.ts', 'packages/engine/src/connector-side/guarded-fetch.ts']),
  ).toEqual([])
  expect(names([])).toEqual([])
})

test("every path a live suite watches exists, so a rename can't switch its suite off", () => {
  const root = join(import.meta.dir, '..')
  for (const suite of LIVE_SUITES) {
    for (const path of [...suite.watches, suite.tests]) {
      expect({ path, exists: existsSync(join(root, path)) }).toEqual({ path, exists: true })
    }
  }
})
