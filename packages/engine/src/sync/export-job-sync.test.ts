import { afterEach, describe, expect, test } from 'bun:test'
import { localServer } from '../security/fixtures.ts'
import { cleanup, duckdbOf, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'

afterEach(cleanup)

describe('declarative export job sync on real DuckDB', () => {
  test('syncs an ephemeral POST export stream across partitions and incremental windows without a trust screen', async () => {
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const dayMs = 86_400_000
    const baseMs = Date.now() - 2 * dayMs
    const startIso = new Date(baseMs).toISOString()
    const day1Record = new Date(baseMs + 3_600_000).toISOString()
    const day2Record = new Date(baseMs + dayMs + 3_600_000).toISOString()
    const recentRecord = new Date(Date.now() - 1_000).toISOString()

    const jobs = new Map<string, { region: string; fromMs: number; since: string | null; polls: number }>()
    const created: { region: string; from: string; to: string; since: string | null }[] = []
    let seq = 0

    const server = localServer(async (request) => {
      const url = new URL(request.url)
      if (url.pathname === '/v1/exports' && request.method === 'POST') {
        const body = (await request.json()) as { region: string; from: string; to: string }
        const since = url.searchParams.get('since')
        created.push({ ...body, since })
        const id = `job-${++seq}`
        jobs.set(id, { region: body.region, fromMs: Date.parse(body.from), since, polls: 0 })
        return Response.json({ id, status: 'PENDING' })
      }
      if (url.pathname.startsWith('/v1/exports/')) {
        const id = url.pathname.slice('/v1/exports/'.length)
        const job = jobs.get(id)
        if (!job) return new Response('not found', { status: 404 })
        job.polls++
        if (job.polls === 1) return Response.json({ id, status: 'RUNNING' })
        if (job.since === null && job.region === 'eu' && job.fromMs < baseMs + dayMs / 2) {
          return Response.json({ id, status: 'DONE_NO_DATA' })
        }
        return Response.json({
          id,
          status: 'DONE',
          downloadUrl: `http://127.0.0.1:${server.port}/files/${id}.csv`,
        })
      }
      if (url.pathname.startsWith('/files/')) {
        const id = url.pathname.slice('/files/'.length, -'.csv'.length)
        const job = jobs.get(id)
        if (!job) return new Response('not found', { status: 404 })
        if (job.since !== null) {
          return new Response(
            `id,amount,updated_at\n${job.region === 'us' ? `3,99.5,${recentRecord}` : `11,12.0,${recentRecord}`}\n`,
          )
        }
        if (job.region === 'us' && job.fromMs < baseMs + dayMs / 2) {
          return new Response(`id,amount,updated_at\n1,10.5,${day1Record}\n`)
        }
        if (job.region === 'us') {
          return new Response(`id,amount,updated_at\n2,25.0,${day2Record}\n`)
        }
        return new Response(`id,amount,updated_at\n10,40.0,${day2Record}\n`)
      }
      return new Response('not found', { status: 404 })
    })

    const saved = await engine.saveConnector(owner, {
      id: 'ad_reports',
      name: 'Ad Reports',
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${server.port}`,
      config: [{ key: 'regions', label: 'Regions', type: 'list', required: true }],
      streams: [
        {
          name: 'spend',
          partition: { type: 'list', config: 'regions', name: 'region' },
          primaryKey: ['region', 'id'],
          incremental: { cursorField: 'updated_at', start: startIso, step: 'P1D' },
          export: {
            create: {
              path: '/v1/exports',
              params: { since: '{{ cursor }}' },
              body: {
                region: '{{ partition.region }}',
                from: '{{ window.start }}',
                to: '{{ window.end }}',
              },
            },
            poll: { path: '/v1/exports/{{ job.id }}' },
            status: 'status',
            done: 'DONE',
            empty: 'DONE_NO_DATA',
            interval: 'PT0.005S',
            maxInterval: 'PT0.01S',
          },
          file: { format: 'csv', url: '{{ export.downloadUrl }}' },
          schema: {
            type: 'object',
            properties: {
              id: { type: 'integer' },
              amount: { type: 'number' },
              updated_at: { type: 'string', format: 'date-time' },
            },
          },
        },
      ],
    })
    expect(saved.result).toMatchObject({ saved: true })

    await workspaceOf(engine).saveSource({
      id: 'ads',
      name: 'Ads',
      connector: 'ad_reports',
      config: { regions: ['us', 'eu'] },
    })

    const first = await engine.sync(owner, 'ads')
    expect(first.status).toBe('succeeded')
    expect(first.warnings).toEqual([])
    expect(created.length).toBeGreaterThanOrEqual(4)

    const afterFirst = await engine.query(
      owner,
      'select region, id::int as id, amount from ads.spend order by region, id',
    )
    expect(afterFirst.rows).toEqual([
      { region: 'eu', id: 10, amount: 40 },
      { region: 'us', id: 1, amount: 10.5 },
      { region: 'us', id: 2, amount: 25 },
    ])

    created.length = 0
    const second = await engine.sync(owner, 'ads')
    expect(second.status).toBe('succeeded')
    expect(created.some((entry) => entry.region === 'us' && entry.since !== null)).toBe(true)
    expect(created.some((entry) => entry.region === 'eu' && entry.since !== null)).toBe(true)

    const afterSecond = await engine.query(
      owner,
      'select region, id::int as id, amount from ads.spend order by region, id',
    )
    expect(afterSecond.rows).toEqual([
      { region: 'eu', id: 10, amount: 40 },
      { region: 'eu', id: 11, amount: 12 },
      { region: 'us', id: 1, amount: 10.5 },
      { region: 'us', id: 2, amount: 25 },
      { region: 'us', id: 3, amount: 99.5 },
    ])
  })

  test('resumes polling an interrupted export job on real DuckDB and advances the cursor only once the read finishes', async () => {
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const startIso = new Date(Date.now() - 3_600_000).toISOString()
    const row1At = new Date(Date.now() - 1_800_000).toISOString()
    const row2At = new Date(Date.now() - 600_000).toISOString()
    const row3At = new Date(Date.now() - 1_000).toISOString()

    const creates: { id: string; since: string | null }[] = []
    const polls: string[] = []
    let stopOnFirstPoll = true
    let expireFirstDownload = true
    let seq = 0

    const server = localServer(async (request) => {
      const url = new URL(request.url)
      if (url.pathname === '/v1/exports' && request.method === 'POST') {
        const id = `job-${++seq}`
        creates.push({ id, since: url.searchParams.get('since') })
        return Response.json({ id, status: 'PENDING' })
      }
      if (url.pathname.startsWith('/v1/exports/')) {
        const id = url.pathname.slice('/v1/exports/'.length)
        polls.push(id)
        if (id === 'job-1' && stopOnFirstPoll) {
          stopOnFirstPoll = false
          void engine.stopSync(owner, 'ads_resume')
          return Response.json({ id, status: 'RUNNING' }, { headers: { 'Retry-After': '5' } })
        }
        const sig = id === 'job-1' && expireFirstDownload ? 'expired' : 'fresh'
        return Response.json({
          id,
          status: 'DONE',
          downloadUrl: `http://127.0.0.1:${server.port}/files/${id}.csv?sig=${sig}`,
        })
      }
      if (url.pathname === '/files/job-1.csv') {
        if (url.searchParams.get('sig') === 'expired') {
          expireFirstDownload = false
          return new Response('Signature expired', { status: 403 })
        }
        return new Response(`id,amount,updated_at\n1,12.5,${row1At}\n2,27.5,${row2At}\n`)
      }
      if (url.pathname === '/files/job-2.csv') {
        return new Response(`id,amount,updated_at\n3,50.0,${row3At}\n`)
      }
      return new Response('not found', { status: 404 })
    })

    const saved = await engine.saveConnector(owner, {
      id: 'ad_reports_resume',
      name: 'Ad Reports Resume',
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${server.port}`,
      streams: [
        {
          name: 'spend',
          primaryKey: ['id'],
          incremental: { cursorField: 'updated_at', start: startIso },
          export: {
            create: { path: '/v1/exports', params: { since: '{{ cursor }}' } },
            poll: { path: '/v1/exports/{{ job.id }}' },
            status: 'status',
            done: 'DONE',
            jobId: 'id',
            interval: 'PT0.005S',
            maxInterval: 'PT0.01S',
          },
          file: { format: 'csv', url: '{{ export.downloadUrl }}' },
          schema: {
            type: 'object',
            properties: {
              id: { type: 'integer' },
              amount: { type: 'number' },
              updated_at: { type: 'string', format: 'date-time' },
            },
          },
        },
      ],
    })
    expect(saved.result).toMatchObject({ saved: true })

    await workspaceOf(engine).saveSource({
      id: 'ads_resume',
      name: 'Ads Resume',
      connector: 'ad_reports_resume',
      config: {},
    })

    const first = await engine.sync(owner, 'ads_resume')
    expect(first.status).toBe('stopped')
    expect(creates).toEqual([{ id: 'job-1', since: null }])
    expect(polls).toEqual(['job-1'])

    const afterStop = await engine.query(owner, 'select count(*)::int as n from ads_resume.spend')
    expect(afterStop.rows).toEqual([{ n: 0 }])

    const second = await engine.sync(owner, 'ads_resume')
    expect(second.status).toBe('succeeded')
    expect(creates).toEqual([{ id: 'job-1', since: null }])
    expect(polls).toEqual(['job-1', 'job-1', 'job-1'])

    const afterResume = await engine.query(
      owner,
      'select id::int as id, amount from ads_resume.spend order by id',
    )
    expect(afterResume.rows).toEqual([
      { id: 1, amount: 12.5 },
      { id: 2, amount: 27.5 },
    ])

    const third = await engine.sync(owner, 'ads_resume')
    expect(third.status).toBe('succeeded')
    expect(creates).toHaveLength(2)
    expect(creates[1]?.id).toBe('job-2')
    expect(Date.parse(creates[1]!.since!)).toBe(Date.parse(row2At))

    const afterThird = await engine.query(
      owner,
      'select id::int as id, amount from ads_resume.spend order by id',
    )
    expect(afterThird.rows).toEqual([
      { id: 1, amount: 12.5 },
      { id: 2, amount: 27.5 },
      { id: 3, amount: 50 },
    ])
  })

  test('resumes polling an interrupted keyless overwrite export job without recreating it and clears state once complete', async () => {
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const creates: string[] = []
    const polls: string[] = []
    let stopOnFirstPoll = true
    let seq = 0

    const server = localServer((request) => {
      const url = new URL(request.url)
      if (url.pathname === '/v1/exports' && request.method === 'POST') {
        const id = `job-${++seq}`
        creates.push(id)
        return Response.json({ id, status: 'PENDING' })
      }
      if (url.pathname.startsWith('/v1/exports/')) {
        const id = url.pathname.slice('/v1/exports/'.length)
        polls.push(id)
        if (id === 'job-1' && stopOnFirstPoll) {
          stopOnFirstPoll = false
          void engine.stopSync(owner, 'ads_overwrite')
          return Response.json({ id, status: 'RUNNING' }, { headers: { 'Retry-After': '5' } })
        }
        return Response.json({
          id,
          status: 'DONE',
          downloadUrl: `http://127.0.0.1:${server.port}/files/${id}.csv`,
        })
      }
      if (url.pathname === '/files/job-1.csv') {
        return new Response('campaign,spend\nalpha,15.5\nbeta,42.0\n')
      }
      if (url.pathname === '/files/job-2.csv') {
        return new Response('campaign,spend\ngamma,99.0\n')
      }
      return new Response('not found', { status: 404 })
    })

    const saved = await engine.saveConnector(owner, {
      id: 'ad_reports_overwrite',
      name: 'Ad Reports Overwrite',
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${server.port}`,
      streams: [
        {
          name: 'summary',
          export: {
            create: { path: '/v1/exports' },
            poll: { path: '/v1/exports/{{ job.id }}' },
            status: 'status',
            done: 'DONE',
            jobId: 'id',
            interval: 'PT0.005S',
            maxInterval: 'PT0.01S',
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
      id: 'ads_overwrite',
      name: 'Ads Overwrite',
      connector: 'ad_reports_overwrite',
      config: {},
    })

    const first = await engine.sync(owner, 'ads_overwrite')
    expect(first.status).toBe('stopped')
    expect(creates).toEqual(['job-1'])
    expect(polls).toEqual(['job-1'])

    const second = await engine.sync(owner, 'ads_overwrite')
    expect(second.status).toBe('succeeded')
    expect(creates).toEqual(['job-1'])
    expect(polls).toEqual(['job-1', 'job-1'])

    const afterResume = await engine.query(
      owner,
      'select campaign, spend from ads_overwrite.summary order by campaign',
    )
    expect(afterResume.rows).toEqual([
      { campaign: 'alpha', spend: 15.5 },
      { campaign: 'beta', spend: 42 },
    ])

    const savedAfterComplete = await duckdbOf(engine).rows<{ state: string }>(
      `select state from _sync.stream_state where source_id = 'ads_overwrite' and stream = 'summary'`,
    )
    expect(savedAfterComplete).toEqual([])

    const third = await engine.sync(owner, 'ads_overwrite')
    expect(third.status).toBe('succeeded')
    expect(creates).toEqual(['job-1', 'job-2'])

    const afterThird = await engine.query(
      owner,
      'select campaign, spend from ads_overwrite.summary order by campaign',
    )
    expect(afterThird.rows).toEqual([{ campaign: 'gamma', spend: 99 }])
  })

  test('clears a terminally failed partition pendingJob in overwrite mode even after an earlier partition staged rows', async () => {
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const creates: string[] = []
    const polls: string[] = []
    let failB = true
    let jobSeq = 0
    const server = localServer(async (req) => {
      const url = new URL(req.url)
      if (req.method === 'POST' && url.pathname === '/v1/exports') {
        const body = (await req.json()) as { region: string }
        const id = `${body.region}-${++jobSeq}`
        creates.push(id)
        return Response.json({ id, status: 'PENDING' })
      }
      if (req.method === 'GET' && url.pathname.startsWith('/v1/exports/')) {
        const id = url.pathname.slice('/v1/exports/'.length)
        polls.push(id)
        if (id.startsWith('eu-') && failB) {
          return Response.json({ status: 'FAILED', error: 'temporary export failure' })
        }
        return Response.json({ status: 'DONE', downloadUrl: `${base}/files/${id}.csv` })
      }
      if (req.method === 'GET' && url.pathname.startsWith('/files/')) {
        const id = url.pathname.slice('/files/'.length, -'.csv'.length)
        return new Response(`campaign,spend\n${id},10\n`)
      }
      return new Response('not found', { status: 404 })
    })
    const base = `http://127.0.0.1:${server.port}`

    const saved = await engine.saveConnector(owner, {
      id: 'ad_reports_part_overwrite',
      name: 'Ad Reports Part Overwrite',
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
            failed: 'FAILED',
            error: 'error',
            jobId: 'id',
            interval: 'PT0.005S',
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
      id: 'ads_part_overwrite',
      name: 'Ads Part Overwrite',
      connector: 'ad_reports_part_overwrite',
      config: { regions: ['us', 'eu'] },
    })

    const first = await engine.sync(owner, 'ads_part_overwrite')
    expect(first.status).toBe('failed')
    expect(creates).toEqual(['us-1', 'eu-2'])

    const stateAfterFailure = await duckdbOf(engine).rows<{ state: string }>(
      `select state from _sync.stream_state where source_id = 'ads_part_overwrite' and stream = 'summary'`,
    )
    expect(stateAfterFailure).toEqual([])

    failB = false
    const second = await engine.sync(owner, 'ads_part_overwrite')
    expect(second.status).toBe('succeeded')
    expect(polls.filter((id) => id === 'eu-2')).toHaveLength(1)
    expect(creates).toEqual(['us-1', 'eu-2', 'us-3', 'eu-4'])
  })
})
