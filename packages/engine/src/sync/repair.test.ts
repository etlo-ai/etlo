import { describe, expect, test } from 'bun:test'
import type { ConnectorSpec } from '@etlo/connector-sdk'
import { repairMessage, scriptTextOf, type RepairInput } from './repair.ts'
import type { SyncTrace } from './trace.ts'

const specWithScript: ConnectorSpec = {
  id: 'site',
  name: 'Site',
  description: 'test',
  hosts: ['example.com'],
  streams: [{ name: 'orders', script: 'orders.js' }, { name: 'plain' }],
} as unknown as ConnectorSpec

function makeInput(overrides: Partial<RepairInput> = {}): RepairInput {
  return {
    source: { id: 'acme', name: 'Acme', connector: 'site' },
    run: {
      id: 'run-1',
      startedAt: '2026-12-01T10:00:00Z',
      finishedAt: '2026-12-01T10:01:00Z',
      startedBy: 'user',
      status: 'failed',
      error: 'failed',
      records: 0,
      streams: [],
    },
    stream: { stream: 'orders', failure: undefined, error: 'HTTP 500 with sk_live_secret_1234' },
    trace: null,
    script: { kind: 'none' },
    secrets: { apiKey: 'sk_live_secret_1234' },
    ...overrides,
  }
}

describe('scriptTextOf', () => {
  test('resolves none, missing, and written stream scripts', () => {
    expect(scriptTextOf(null, {}, 'orders')).toEqual({ kind: 'none' })
    expect(scriptTextOf(specWithScript, {}, 'plain')).toEqual({ kind: 'none' })
    expect(scriptTextOf(specWithScript, {}, 'unknown')).toEqual({ kind: 'none' })
    expect(scriptTextOf(specWithScript, {}, 'orders')).toEqual({ kind: 'missing', file: 'orders.js' })
    expect(scriptTextOf(specWithScript, { 'orders.js': 'export default 1\n' }, 'orders')).toEqual({
      kind: 'written',
      file: 'orders.js',
      text: 'export default 1\n',
    })
  })
})

describe('repairMessage', () => {
  test('redacts secrets in both stream failure and site repair messages', () => {
    const failureText = repairMessage(makeInput())
    expect(failureText).toContain('the stream orders of the source Acme (acme) failed')
    expect(failureText).toContain('HTTP 500 with ***')
    expect(failureText).not.toContain('sk_live_secret_1234')
    expect(failureText).toContain("connector's spec (site)")
    expect(failureText).toContain('none recorded')

    const repairText = repairMessage(
      makeInput({
        stream: { stream: 'orders', failure: 'repair', error: 'selector broke sk_live_secret_1234' },
      }),
    )
    expect(repairText).toContain('the source Acme (acme) needs repair')
    expect(repairText).toContain('selector broke ***')
    expect(repairText).not.toContain('sk_live_secret_1234')
    expect(repairText).toContain('Find what changed on the site, and repair the stream.')
  })

  test('renders written and missing script sections with script instructions', () => {
    const written = repairMessage(
      makeInput({ script: { kind: 'written', file: 'orders.js', text: 'return []\n\n' } }),
    )
    expect(written).toContain("The stream runs the script orders.js, beside the connector's spec:")
    expect(written).toContain('```js\nreturn []\n```')
    expect(written).toContain('or the script orders.js causes this')

    const missing = repairMessage(makeInput({ script: { kind: 'missing', file: 'orders.js' } }))
    expect(missing).toContain(
      "The stream runs the script orders.js, which isn't beside the connector's spec.",
    )
    expect(missing).toContain('or the script orders.js causes this')
  })

  test('filters visits by stream for stream failures, formats page/request entries, and trims above 15 visits', () => {
    const entries: SyncTrace['entries'] = [
      ...Array.from({ length: 16 }, (_, i) => ({
        type: 'request' as const,
        atMs: i * 1000,
        stream: 'orders',
        partition: null,
        method: 'GET',
        url: `https://example.com/p/${i}`,
        status: 200,
        ms: 10,
      })),
      {
        type: 'page',
        atMs: 16_500,
        stream: 'orders',
        partition: null,
        url: 'https://example.com/loaded',
        status: 200,
        ms: 42.4,
      },
      {
        type: 'page',
        atMs: 17_000,
        stream: 'orders',
        partition: null,
        url: 'https://example.com/timedout',
        status: null,
        error: 'timeout',
        ms: 500,
      },
      {
        type: 'page',
        atMs: 18_000,
        stream: 'orders',
        partition: null,
        url: 'https://example.com/unknown',
        status: null,
        ms: 100,
      },
      {
        type: 'request',
        atMs: 19_000,
        stream: 'other',
        partition: null,
        method: 'GET',
        url: 'https://example.com/other-stream',
        status: 200,
        ms: 5,
      },
    ]

    const msg = repairMessage(
      makeInput({
        trace: {
          startedAt: '2026-12-01T10:00:00Z',
          seconds: 20,
          streams: [],
          entries,
          omitted: 0,
          throughput: [],
        },
      }),
    )
    expect(msg).toContain('Its last pages and requests (4 earlier left out):')
    expect(msg).toContain('+16.5s page https://example.com/loaded 200 42 ms')
    expect(msg).toContain('+17.0s page https://example.com/timedout not loaded (timeout) 500 ms')
    expect(msg).toContain('+18.0s page https://example.com/unknown not loaded (unknown) 100 ms')
    expect(msg).not.toContain('other-stream')
  })
})
