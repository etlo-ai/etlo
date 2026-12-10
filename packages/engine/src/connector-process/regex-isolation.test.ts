import { afterEach, describe, expect, test } from 'bun:test'
import {
  cleanup,
  onCleanup,
  openTestEngine,
  owner,
  saveSourceSecrets,
  until,
  workspaceOf,
} from '../testing/harness.ts'
import { limits } from './isolation-fixtures.ts'

afterEach(cleanup)

const BACKTRACKING_TEXT = `${'a'.repeat(24)}!`.repeat(1000)
const BACKTRACKING = '/(a+)+b|!/'

async function openBacktracking() {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => Response.json([{ id: 1, text: BACKTRACKING_TEXT }]),
  })
  onCleanup(() => server.stop(true))
  const engine = await openTestEngine({ allowPrivateNetwork: true, limits, subprocess: true, blank: false })
  await engine.saveConnector(owner, {
    id: 'backtracking',
    name: 'Backtracking',
    hosts: ['127.0.0.1'],
    baseUrl: `http://127.0.0.1:${server.port}`,
    streams: [
      {
        name: 'items',
        path: '/items',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' }, text: { type: 'string' } } },
        filter: `{{ $count($match(record.text, ${BACKTRACKING})) > 0 }}`,
      },
    ],
  })
  await workspaceOf(engine).saveSource({
    id: 'backtracking',
    name: 'backtracking',
    connector: 'backtracking',
    config: {},
  })
  await saveSourceSecrets(engine, 'backtracking', {})
  return engine
}

describe('a declarative spec stuck in a regex', () => {
  test('its test run ends at the test time limit, saying so for the stream it was reading', async () => {
    const engine = await openBacktracking()

    const started = performance.now()
    const outcome = await engine.testConnector(owner, 'backtracking')
    const took = performance.now() - started

    if (outcome.status !== 'tested') throw new Error(`The test didn't run: ${outcome.status}`)
    expect(outcome.result.streams).toMatchObject([
      { stream: 'items', error: expect.stringMatching(/^The test ran out of time/) },
    ])
    expect(took).toBeLessThan(limits.testTimeMs + limits.graceMs + 1000)
  })

  test('its stream fails as stalled, while a query runs and another source syncs', async () => {
    const engine = await openBacktracking()

    const stuck = engine.sync(owner, 'backtracking')
    await until(
      () => engine.isSyncing(owner, 'backtracking'),
      (syncing) => syncing,
    )
    const answer = await engine.query(owner, 'select 42 as answer')
    expect(answer.rows).toEqual([{ answer: 42 }])
    expect((await engine.sync(owner, 'demo')).status).toBe('succeeded')

    expect(await stuck).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('items failed: no progress for'),
      records: 0,
    })
  })

  test('is refused when saved with a regex in a host template, which the engine resolves itself', async () => {
    const engine = await openTestEngine()

    const saved = await engine.saveConnector(owner, {
      id: 'regex_host',
      name: 'Regex host',
      hosts: [`{{ $replace(config.url, ${BACKTRACKING}, '') }}`],
      baseUrl: '{{ config.url }}',
      config: [{ key: 'url', label: 'Address', type: 'string', required: true }],
      streams: [
        {
          name: 'items',
          path: '/items',
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
        },
      ],
    })

    expect(saved.result).toEqual({
      saved: false,
      errors: [expect.stringContaining("a host template can't run a regex")],
    })
  })
})
