import { describe, expect, test } from 'bun:test'
import { maskedTest, withReadiness, type ConnectionTest } from './connection-test.ts'
import { defineConnector, noDial } from './connector.ts'
import { durationMs, parseDuration } from './duration.ts'
import { localSession, type CallContext } from './session.ts'

test('a credential obtained again reaches the call once, and is kept once', async () => {
  const connector = defineConnector({
    id: 'basic',
    name: 'Basic',
    version: '1.0.0',
    description: 'test',
    hosts: [],
    configFields: [],
    async check(ctx) {
      for (let i = 0; i < 3; i++) ctx.credentialObtained?.('Basic dXNlcjpwYXNz')
    },
    discover: async () => [],
    async *read() {},
  })
  const secrets = { key: 'user-secret' }
  const session = localSession(connector, {
    config: {},
    secrets,
    limits: {},
    fetch: () => fetch,
    dial: () => noDial,
  })
  const heard: string[] = []
  const call: CallContext = {
    secrets: {},
    signal: new AbortController().signal,
    log: () => {},
    debug: () => {},
    credentialObtained: (value) => heard.push(value),
  }
  await session.check(call)
  expect(heard).toEqual(['Basic dXNlcjpwYXNz'])
  expect(Object.values(secrets)).toEqual(['user-secret', 'Basic dXNlcjpwYXNz'])
})

test('a connector without a check passes its check at once', async () => {
  const connector = defineConnector({
    id: 'uncheckable',
    name: 'Uncheckable',
    version: '1.0.0',
    description: 'test',
    hosts: [],
    configFields: [],
    discover: async () => [],
    async *read() {},
  })
  const session = localSession(connector, {
    config: {},
    secrets: {},
    limits: {},
    fetch: () => fetch,
    dial: () => noDial,
  })
  const call: CallContext = {
    secrets: {},
    signal: new AbortController().signal,
    log: () => {},
    debug: () => {},
  }

  await expect(session.check(call)).resolves.toBeUndefined()
})

describe('ISO 8601 durations', () => {
  test('a duration is weeks down to seconds, any of them with a fraction', () => {
    expect(durationMs('P30D')).toBe(2_592_000_000)
    expect(durationMs('P1W')).toBe(604_800_000)
    expect(durationMs('P1DT12H')).toBe(129_600_000)
    expect(durationMs('P1.5D')).toBe(129_600_000)
    expect(durationMs('PT1M30.5S')).toBe(90_500)
    expect(durationMs('PT0S')).toBe(0)
  })

  test('years and months are refused, since their length varies, and so is anything that is no duration', () => {
    expect(parseDuration('P1M')).toEqual({
      error: '"P1M" has years or months, whose length varies; write it in weeks or days, e.g. P30D',
    })
    expect(parseDuration('P1Y2D')).toHaveProperty('error')
    for (const text of ['P', 'PT', 'P1DT', '30D', 'P-1D', '']) {
      expect(parseDuration(text)).toEqual({
        error: `"${text}" isn't an ISO 8601 duration such as P30D, PT1H or P1DT12H`,
      })
    }
    expect(durationMs('P1M')).toBeUndefined()
    expect(durationMs(undefined)).toBeUndefined()
  })
})

describe('connection test readiness and masking', () => {
  const passed: Extract<ConnectionTest, { status: 'passed' }> = {
    status: 'passed',
    passed: [{ stage: 'reads', message: 'User reader can read the table asked for' }],
    notes: [],
  }

  test('a ready server passes one more stage', () => {
    const ready = withReadiness(passed, { lacks: [], statements: [] })
    expect(ready).toMatchObject({
      status: 'passed',
      passed: [{ stage: 'reads' }, { stage: 'replication', message: expect.stringContaining('ready') }],
    })
  })

  test('the first lack fails the stage, each other lack is a note of its own, and a statement for an owner comes as a script', () => {
    const lacking = withReadiness(passed, {
      lacks: [
        { kind: 'server', message: 'wal_level is replica' },
        { kind: 'server', message: 'reader may not replicate' },
        { kind: 'owner-runs', message: 'ask an owner to run this', statement: 'create publication "etlo_a"' },
      ],
      statements: [],
    })
    expect(lacking).toEqual({
      status: 'failed',
      passed: passed.passed,
      failed: { stage: 'replication', message: 'wal_level is replica' },
      notes: [
        { kind: 'note', message: 'reader may not replicate' },
        { kind: 'script', message: 'ask an owner to run this', script: 'create publication "etlo_a"' },
      ],
    })
  })

  test('a masked test masks a script note as well as its message', () => {
    const tested: ConnectionTest = {
      ...passed,
      notes: [{ kind: 'script', message: 'run as hunter2', script: "alter role reader password 'hunter2'" }],
    }
    expect(maskedTest(tested, (text) => text.replaceAll('hunter2', '***')).notes).toEqual([
      { kind: 'script', message: 'run as ***', script: "alter role reader password '***'" },
    ])
  })
})
