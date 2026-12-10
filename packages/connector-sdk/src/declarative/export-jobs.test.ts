import { describe, expect, test } from 'bun:test'
import { parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'

type StreamInput = ConnectorSpecInput['streams'][number]

const BASE_URL = 'https://api.example.test'

function exportSpec(
  streamOverrides: Record<string, unknown> = {},
  specOverrides: Partial<ConnectorSpecInput> = {},
): ConnectorSpecInput {
  return {
    id: 'reports',
    name: 'Reports',
    hosts: ['api.example.test', 'downloads.example.test'],
    baseUrl: BASE_URL,
    config: [
      { key: 'account', label: 'Account', type: 'string', required: true },
      { key: 'token', label: 'Token', type: 'secret', required: true },
    ],
    auth: { type: 'bearer', token: '{{ secrets.token }}' },
    streams: [
      {
        name: 'report',
        export: {
          create: { path: '/v1/exports', body: { account: '{{ config.account }}' } },
          poll: { path: '/v1/exports/{{ job.id }}' },
          status: 'status',
          done: 'DONE',
        },
        file: { format: 'csv', url: '{{ export.downloadUrl }}' },
        primaryKey: ['id'],
        schema: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            updated_at: { type: 'string', format: 'date-time' },
          },
        },
        ...streamOverrides,
      } as StreamInput,
    ],
    ...specOverrides,
  } as ConnectorSpecInput
}

function problemsOf(
  streamOverrides: Record<string, unknown> = {},
  specOverrides: Partial<ConnectorSpecInput> = {},
  scripts: Record<string, string> = {},
) {
  const parsed = parseConnectorSpec(exportSpec(streamOverrides, specOverrides), scripts)
  return 'problems' in parsed ? parsed.problems : []
}

describe('export job spec validation', () => {
  test('accepts two-step direct file, three-step file, and export-then-paginate specs', () => {
    expect(problemsOf()).toEqual([])

    expect(
      problemsOf({
        file: { format: 'jsonl', urls: '{{ export.files }}' },
      }),
    ).toEqual([])

    expect(
      problemsOf({
        path: '/v1/documents/{{ export.documentId }}',
        file: { format: 'csv', url: '{{ response.url }}' },
      }),
    ).toEqual([])

    expect(
      problemsOf({
        path: '/v1/exports/{{ export.id }}/rows',
        file: undefined,
        records: 'rows',
        pagination: { type: 'cursor', path: 'next_cursor', param: 'cursor' },
      }),
    ).toEqual([])
  })

  test('refuses export on browser transport', () => {
    const problems = problemsOf({}, {
      transport: 'browser',
      browser: { startPage: BASE_URL },
    } as Partial<ConnectorSpecInput>)
    expect(
      problems.some((p) => p.path.join('.') === 'streams.0.export' && p.message.includes('"http"')),
    ).toBe(true)
  })

  test('refuses export beside script', () => {
    const problems = problemsOf(
      {
        script: 'report.js',
        file: undefined,
      },
      {},
      { 'report.js': 'export default async function* read() {}' },
    )
    expect(problems.some((p) => p.path.join('.') === 'streams.0.export')).toBe(true)
  })

  test('refuses tombstones on an export stream', () => {
    const problems = problemsOf({
      tombstones: { params: { deleted: 'true' } },
    })
    expect(problems.map((p) => p.path.join('.'))).toEqual(['streams.0.tombstones'])
    expect(problems[0]?.message).toContain('tombstone')
  })

  test('refuses secrets reads in export.create, export.poll, export.status, export.error and export.jobId', () => {
    const withSecrets = [
      {
        create: { path: '/v1/exports/{{ secrets.token }}' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        expectedPath: 'streams.0.export.create.path',
      },
      {
        create: { path: '/v1/exports', params: { key: '{{ secrets.token }}' } },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        expectedPath: 'streams.0.export.create.params.key',
      },
      {
        create: { path: '/v1/exports', headers: { 'X-Key': '{{ secrets.token }}' } },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        expectedPath: 'streams.0.export.create.headers.X-Key',
      },
      {
        create: { path: '/v1/exports', body: { key: '{{ secrets.token }}' } },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        expectedPath: 'streams.0.export.create.body.key',
      },
      {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}', params: { k: '{{ secrets.token }}' } },
        status: 'status',
        done: 'DONE',
        expectedPath: 'streams.0.export.poll.params.k',
      },
      {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}', headers: { Authorization: '{{ secrets.token }}' } },
        status: 'status',
        done: 'DONE',
        expectedPath: 'streams.0.export.poll.headers.Authorization',
      },
      {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: '{{ secrets.token }}',
        done: 'DONE',
        expectedPath: 'streams.0.export.status',
      },
      {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        failed: 'FAILED',
        error: '{{ secrets.token }}',
        expectedPath: 'streams.0.export.error',
      },
      {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        jobId: '{{ secrets.token }}',
        expectedPath: 'streams.0.export.jobId',
      },
    ]

    for (const { expectedPath, ...exp } of withSecrets) {
      const problems = problemsOf({ export: exp })
      expect(problems.map((p) => p.path.join('.'))).toContain(expectedPath)
    }
  })

  test('enforces timeout <= PT2H and positive ISO 8601 durations', () => {
    expect(
      problemsOf({
        export: {
          create: { path: '/v1/exports' },
          poll: { path: '/v1/exports/{{ job.id }}' },
          status: 'status',
          done: 'DONE',
          timeout: 'PT2H',
        },
      }),
    ).toEqual([])

    const overMax = problemsOf({
      export: {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        timeout: 'PT2H1M',
      },
    })
    expect(overMax.map((p) => p.path.join('.'))).toEqual(['streams.0.export.timeout'])
    expect(overMax[0]?.message).toContain('PT2H')

    const badInterval = problemsOf({
      export: {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        interval: 'PT0S',
      },
    })
    expect(badInterval.map((p) => p.path.join('.'))).toEqual(['streams.0.export.interval'])
  })

  test('refuses omitting path unless export feeds file.url or file.urls directly', () => {
    const noFile = problemsOf({ file: undefined })
    expect(noFile.map((p) => p.path.join('.'))).toEqual(['streams.0.path'])

    const directBodyFile = problemsOf({ file: { format: 'csv' } })
    expect(directBodyFile.map((p) => p.path.join('.'))).toEqual(['streams.0.path'])
  })

  test('refuses GET with body on export.create or export.poll', () => {
    const createGetBody = problemsOf({
      export: {
        create: { method: 'GET', path: '/v1/exports', body: { a: 1 } },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
      },
    })
    expect(createGetBody.map((p) => p.path.join('.'))).toEqual(['streams.0.export.create.method'])

    const pollGetBody = problemsOf({
      export: {
        create: { path: '/v1/exports' },
        poll: { path: '/v1/exports/{{ job.id }}', body: { a: 1 } },
        status: 'status',
        done: 'DONE',
      },
    })
    expect(pollGetBody.map((p) => p.path.join('.'))).toEqual(['streams.0.export.poll.method'])
  })

  test('validates export template scopes for window, cursor, job, export and incremental windows', () => {
    expect(
      problemsOf({
        export: {
          create: {
            path: '/v1/exports',
            body: { from: '{{ window.start }}', to: '{{ window.end }}', since: '{{ cursor ?: "" }}' },
          },
          poll: {
            path: '/v1/exports/{{ job.id }}',
            headers: { 'X-Etag': '{{ jobHeaders.etag }}', 'X-End': '{{ window.end }}' },
          },
          status: '{{ response.state }}',
          done: ['DONE', 'READY'],
          empty: 'NO_DATA',
          failed: ['FAILED', 'FATAL'],
          error: '{{ response.error.message }}',
        },
        incremental: { cursorField: 'updated_at', start: '2026-01-01T00:00:00Z', step: 'P1D' },
      }),
    ).toEqual([])

    const windowWithoutIncremental = problemsOf({
      export: {
        create: { path: '/v1/exports', body: { to: '{{ window.end }}' } },
        poll: { path: '/v1/exports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
      },
    })
    expect(windowWithoutIncremental.map((p) => p.path.join('.'))).toEqual(['streams.0.export.create.body.to'])

    const exportWithoutExport = problemsOf({
      export: undefined,
      path: '/v1/reports/{{ export.id }}',
      file: { format: 'csv', url: '{{ response.url }}' },
    })
    expect(exportWithoutExport.map((p) => p.path.join('.'))).toEqual(['streams.0.path'])

    const responseInTwoStepFileUrl = problemsOf({
      file: { format: 'csv', url: '{{ response.downloadUrl }}' },
    })
    expect(responseInTwoStepFileUrl.map((p) => p.path.join('.'))).toEqual(['streams.0.file.url'])
  })
})
