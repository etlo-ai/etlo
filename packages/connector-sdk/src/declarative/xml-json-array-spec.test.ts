import { describe, expect, test } from 'bun:test'
import { parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'

type StreamInput = ConnectorSpecInput['streams'][number]

function problemsOf(file: unknown, transport: Partial<ConnectorSpecInput> = {}) {
  const parsed = parseConnectorSpec({
    id: 'feeds',
    name: 'Feeds',
    hosts: ['127.0.0.1'],
    baseUrl: 'http://127.0.0.1:1',
    streams: [
      {
        name: 'item',
        path: '/feed',
        file: file as StreamInput['file'],
        primaryKey: ['id'],
        schema: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
          },
        },
      },
    ],
    ...transport,
  } as ConnectorSpecInput)
  return 'problems' in parsed ? parsed.problems : []
}

describe('xml and json_array file spec validation', () => {
  test('accepts xml file streams with recordPath and optional forceArrays and url', () => {
    expect(problemsOf({ format: 'xml', recordPath: 'rss.channel.item' })).toEqual([])
    expect(
      problemsOf({
        format: 'xml',
        url: '{{ response.download_uri }}',
        recordPath: 'AmazonEnvelope.Message.OrderReport',
        forceArrays: ['Item', 'Tag'],
      }),
    ).toEqual([])
  })

  test('requires a valid dot-separated recordPath for xml', () => {
    const missing = problemsOf({ format: 'xml' })
    expect(missing.map((p) => p.path)).toEqual([['streams', 0, 'file', 'recordPath']])

    for (const bad of ['', '.item', 'rss..item', 'rss.item.', 'rss item']) {
      const problems = problemsOf({ format: 'xml', recordPath: bad })
      expect(problems.map((p) => p.path)).toEqual([['streams', 0, 'file', 'recordPath']])
    }
  })

  test('accepts json_array file streams with omitted, empty, or nested recordsPath', () => {
    expect(problemsOf({ format: 'json_array' })).toEqual([])
    expect(problemsOf({ format: 'json_array', recordsPath: '' })).toEqual([])
    expect(problemsOf({ format: 'json_array', recordsPath: 'results' })).toEqual([])
    expect(problemsOf({ format: 'json_array', recordsPath: 'data.items' })).toEqual([])
    expect(problemsOf({ format: 'json_array', recordsPath: '[*].results[*]' })).toEqual([])
    expect(
      problemsOf({
        format: 'json_array',
        url: '{{ response.download_uri }}',
        recordsPath: 'pages[0].items[*]',
      }),
    ).toEqual([])
  })

  test('rejects invalid recordsPath syntax on json_array', () => {
    for (const bad of ['..results', 'results[bad]', 'results[', 'results.']) {
      const problems = problemsOf({ format: 'json_array', recordsPath: bad })
      expect(problems.map((p) => p.path)).toEqual([['streams', 0, 'file', 'recordsPath']])
    }
  })

  test.each([
    ['recordPath on jsonl', 'recordPath', { format: 'jsonl', recordPath: 'rss.channel.item' }],
    ['forceArrays on jsonl', 'forceArrays', { format: 'jsonl', forceArrays: ['item'] }],
    ['recordsPath on jsonl', 'recordsPath', { format: 'jsonl', recordsPath: 'results' }],
    ['recordPath on csv', 'recordPath', { format: 'csv', recordPath: 'rss.channel.item' }],
    ['forceArrays on csv', 'forceArrays', { format: 'csv', forceArrays: ['item'] }],
    ['recordsPath on csv', 'recordsPath', { format: 'csv', recordsPath: 'results' }],
    ['recordsPath on xml', 'recordsPath', { format: 'xml', recordPath: 'a.b', recordsPath: 'results' }],
    ['delimiter on xml', 'delimiter', { format: 'xml', recordPath: 'a.b', delimiter: ',' }],
    ['recordPath on json_array', 'recordPath', { format: 'json_array', recordPath: 'a.b' }],
    ['forceArrays on json_array', 'forceArrays', { format: 'json_array', forceArrays: ['x'] }],
    ['delimiter on json_array', 'delimiter', { format: 'json_array', delimiter: ',' }],
  ])('refuses %s', (_label, option, file) => {
    const problems = problemsOf(file)
    expect(problems.length).toBeGreaterThan(0)
    expect(problems.some((p) => p.path[2] === 'file' && p.message.includes(option))).toBe(true)
  })

  test('keeps xml and json_array file streams refused on browser transport', () => {
    const browser = { transport: 'browser', browser: { startPage: 'http://127.0.0.1:1/' } } as const
    for (const file of [{ format: 'xml', recordPath: 'rss.channel.item' }, { format: 'json_array' }]) {
      expect(problemsOf(file, browser)).toEqual([
        {
          path: ['streams', 0, 'file'],
          message:
            'streams.item: a file is downloaded over HTTP, so only a connector with transport "http" reads one; remove file',
        },
      ])
    }
  })
})
