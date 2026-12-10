import { afterEach, describe, expect, test } from 'bun:test'
import { localServer } from '../security/fixtures.ts'
import { cleanup, duckdbOf, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'

afterEach(cleanup)

const jsonLines = (rows: unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join('')

describe('declarative export job overwrite resume edge cases', () => {
  test('does not drop rows before a mid-download ascending checkpoint when an overwrite export retries', async () => {
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const creates: string[] = []
    const polls: string[] = []
    let failShard2 = true
    let seq = 0

    const server = localServer((request) => {
      const url = new URL(request.url)
      if (request.method === 'POST' && url.pathname === '/v1/exports') {
        const id = `job-${++seq}`
        creates.push(id)
        return Response.json({ id, status: 'PENDING' })
      }
      if (request.method === 'GET' && url.pathname.startsWith('/v1/exports/')) {
        const id = url.pathname.slice('/v1/exports/'.length)
        polls.push(id)
        return Response.json({
          id,
          status: 'DONE',
          files: [`${base}/shard-1.jsonl`, `${base}/shard-2.jsonl`],
        })
      }
      if (request.method === 'GET' && url.pathname === '/shard-1.jsonl') {
        return new Response(
          jsonLines([
            { id: 1, name: 'At06', updated_at: '2026-01-01T06:00:00Z' },
            { id: 2, name: 'At07', updated_at: '2026-01-01T07:00:00Z' },
            { id: 3, name: 'At08', updated_at: '2026-01-01T08:00:00Z' },
          ]),
        )
      }
      if (request.method === 'GET' && url.pathname === '/shard-2.jsonl') {
        if (failShard2) return new Response('gone', { status: 404 })
        return new Response(jsonLines([{ id: 4, name: 'At09', updated_at: '2026-01-01T09:00:00Z' }]))
      }
      return new Response('not found', { status: 404 })
    })
    const base = `http://127.0.0.1:${server.port}`

    const saved = await engine.saveConnector(owner, {
      id: 'asc_overwrite_export',
      name: 'Ascending Overwrite Export',
      hosts: ['127.0.0.1'],
      baseUrl: base,
      streams: [
        {
          name: 'events',
          primaryKey: ['id'],
          incremental: { cursorField: 'updated_at', order: 'asc', lookbackSeconds: 0 },
          export: {
            create: { path: '/v1/exports' },
            poll: { path: '/v1/exports/{{ job.id }}' },
            status: 'status',
            done: 'DONE',
            jobId: 'id',
            interval: 'PT0.005S',
          },
          file: { format: 'jsonl', urls: '{{ export.files }}' },
          schema: {
            type: 'object',
            properties: {
              id: { type: 'integer' },
              name: { type: 'string' },
              updated_at: { type: 'string', format: 'date-time' },
            },
          },
        },
      ],
    })
    expect(saved.result).toMatchObject({ saved: true })

    await workspaceOf(engine).saveSource({
      id: 'asc_overwrite',
      name: 'Ascending Overwrite',
      connector: 'asc_overwrite_export',
      config: {},
      streams: { events: { mode: 'overwrite' } },
    })

    const first = await engine.sync(owner, 'asc_overwrite')
    expect(first.status).toBe('failed')
    expect(creates).toEqual(['job-1'])

    failShard2 = false
    const retry = await engine.sync(owner, 'asc_overwrite')
    expect(retry.status).toBe('succeeded')
    expect(creates).toEqual(['job-1'])
    expect(polls).toEqual(['job-1', 'job-1'])

    const rows = await engine.query(owner, 'select id::int as id, name from asc_overwrite.events order by id')
    expect(rows.rows).toEqual([
      { id: 1, name: 'At06' },
      { id: 2, name: 'At07' },
      { id: 3, name: 'At08' },
      { id: 4, name: 'At09' },
    ])

    const savedAfter = await duckdbOf(engine).rows<{ state: string }>(
      `select state from _sync.stream_state where source_id = 'asc_overwrite' and stream = 'events'`,
    )
    expect(savedAfter).toEqual([])
  })

  test('keeps another partition pendingJob across an earlier partition completion in multi-partition overwrite mode', async () => {
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const creates: string[] = []
    const euPolls: string[] = []
    let stoppedRun1 = false
    let failEuOnRun2 = true
    let seq = 0

    const server = localServer(async (request) => {
      const url = new URL(request.url)
      if (request.method === 'POST' && url.pathname === '/v1/exports') {
        const body = (await request.json()) as { region: string }
        const id = `${body.region}-${++seq}`
        creates.push(id)
        return Response.json({ id, status: 'PENDING' })
      }
      if (request.method === 'GET' && url.pathname.startsWith('/v1/exports/')) {
        const id = url.pathname.slice('/v1/exports/'.length)
        if (id.startsWith('eu-')) {
          euPolls.push(id)
          if (!stoppedRun1) {
            const savedRows = await duckdbOf(engine).rows<{ state: string }>(
              `select state from _sync.stream_state where source_id = 'multi_overwrite' and stream = 'summary'`,
            )
            if (savedRows[0]?.state.includes('eu-2')) {
              stoppedRun1 = true
              void engine.stopSync(owner, 'multi_overwrite')
              return Response.json({ id, status: 'RUNNING' }, { headers: { 'Retry-After': '5' } })
            }
            return Response.json({ id, status: 'RUNNING' })
          }
          if (failEuOnRun2) {
            failEuOnRun2 = false
            return new Response('transient poll error', { status: 400 })
          }
        }
        return Response.json({ id, status: 'DONE', downloadUrl: `${base}/files/${id}.csv` })
      }
      if (request.method === 'GET' && url.pathname.startsWith('/files/')) {
        const id = url.pathname.slice('/files/'.length, -'.csv'.length)
        return new Response(`campaign,spend\n${id},10\n`)
      }
      return new Response('not found', { status: 404 })
    })
    const base = `http://127.0.0.1:${server.port}`

    const saved = await engine.saveConnector(owner, {
      id: 'multi_overwrite_export',
      name: 'Multi Overwrite Export',
      hosts: ['127.0.0.1'],
      baseUrl: base,
      config: [{ key: 'regions', label: 'Regions', type: 'list', required: true }],
      streams: [
        {
          name: 'summary',
          partition: { type: 'list', name: 'region', config: 'regions' },
          export: {
            create: { path: '/v1/exports', body: { region: '{{ partition.region }}' } },
            poll: { path: '/v1/exports/{{ job.id }}' },
            status: 'status',
            done: 'DONE',
            jobId: 'id',
            interval: 'PT0.02S',
            maxInterval: 'PT0.05S',
          },
          file: { format: 'csv', url: '{{ export.downloadUrl }}' },
          schema: {
            type: 'object',
            properties: {
              campaign: { type: 'string' },
              spend: { type: 'number' },
            },
          },
        },
      ],
    })
    expect(saved.result).toMatchObject({ saved: true })

    await workspaceOf(engine).saveSource({
      id: 'multi_overwrite',
      name: 'Multi Overwrite',
      connector: 'multi_overwrite_export',
      config: { regions: ['us', 'eu'] },
    })

    const first = await engine.sync(owner, 'multi_overwrite')
    expect(first.status).toBe('stopped')
    expect(creates).toEqual(['us-1', 'eu-2'])

    const second = await engine.sync(owner, 'multi_overwrite')
    expect(second.status).toBe('failed')
    expect(creates).toEqual(['us-1', 'eu-2', 'us-3'])

    const third = await engine.sync(owner, 'multi_overwrite')
    expect(third.status).toBe('succeeded')
    expect(creates.filter((id) => id.startsWith('eu-'))).toEqual(['eu-2'])
    expect(euPolls.every((id) => id === 'eu-2')).toBe(true)
    expect(euPolls.length).toBeGreaterThanOrEqual(3)

    const rows = await engine.query(
      owner,
      'select region, campaign from multi_overwrite.summary order by region',
    )
    expect(rows.rows).toEqual([
      { region: 'eu', campaign: 'eu-2' },
      { region: 'us', campaign: 'us-4' },
    ])

    const savedAfter = await duckdbOf(engine).rows<{ state: string }>(
      `select state from _sync.stream_state where source_id = 'multi_overwrite' and stream = 'summary'`,
    )
    expect(savedAfter).toEqual([])
  })
})
