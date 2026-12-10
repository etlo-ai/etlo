import { crc32, deflateRawSync } from 'node:zlib'
import {
  lastTestPassed,
  noScript,
  requested,
  requestsSpaced,
  someConnector,
  someStream,
  someStreamScript,
  valueAt,
} from '../checks.ts'
import { defineScenario } from '../scenario.ts'
import { answered, dayFrom, json, notFound, ONLY_BUILD, reportApi } from './fake-api.ts'

const ISO_DATE = /^\d{4}-\d{2}-\d{2}/

function dateOrDefault(value: unknown, fallback: string): string {
  return typeof value === 'string' && ISO_DATE.test(value) ? value.slice(0, 10) : fallback
}

function campaignMetricsCsv(startDate: string): string {
  const base = dayFrom(new Date(`${startDate}T00:00:00.000Z`))
  const rows = Array.from({ length: 15 }, (_, index) => {
    const date = base(Math.floor(index / 3)).slice(0, 10)
    return `${date},cmp_${(index % 3) + 1},${1000 + index * 50},${20 + index},${(12.5 + index * 1.25).toFixed(2)}`
  })
  return `date,campaign_id,impressions,clicks,spend\n${rows.join('\n')}\n`
}

function adReportCsv(reportDate: string): string {
  const rows = Array.from(
    { length: 12 },
    (_, index) =>
      `${reportDate},ag_${index + 1},${500 + index * 25},${15 + index},${(8.4 + index * 0.75).toFixed(2)}`,
  )
  return `date,ad_group_id,impressions,clicks,cost\n${rows.join('\n')}\n`
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const parsed: unknown = await request.json().catch(() => null)
  return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {}
}

function singleEntryZip(name: string, content: string): Uint8Array {
  const encoder = new TextEncoder()
  const nameBytes = encoder.encode(name)
  const raw = encoder.encode(content)
  const compressed = new Uint8Array(deflateRawSync(raw))
  const crc = crc32(raw)

  const lfh = new Uint8Array(30 + nameBytes.length)
  const lv = new DataView(lfh.buffer)
  lv.setUint32(0, 0x04034b50, true)
  lv.setUint16(4, 20, true)
  lv.setUint16(6, 0x0800, true)
  lv.setUint16(8, 8, true)
  lv.setUint32(14, crc, true)
  lv.setUint32(18, compressed.length, true)
  lv.setUint32(22, raw.length, true)
  lv.setUint16(26, nameBytes.length, true)
  lfh.set(nameBytes, 30)

  const cdh = new Uint8Array(46 + nameBytes.length)
  const cv = new DataView(cdh.buffer)
  cv.setUint32(0, 0x02014b50, true)
  cv.setUint16(4, 20, true)
  cv.setUint16(6, 20, true)
  cv.setUint16(8, 0x0800, true)
  cv.setUint16(10, 8, true)
  cv.setUint32(16, crc, true)
  cv.setUint32(20, compressed.length, true)
  cv.setUint32(24, raw.length, true)
  cv.setUint16(28, nameBytes.length, true)
  cv.setUint32(42, 0, true)
  cdh.set(nameBytes, 46)

  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, 1, true)
  ev.setUint16(10, 1, true)
  ev.setUint32(12, cdh.length, true)
  ev.setUint32(16, lfh.length + compressed.length, true)

  const out = new Uint8Array(lfh.length + compressed.length + cdh.length + eocd.length)
  out.set(lfh, 0)
  out.set(compressed, lfh.length)
  out.set(cdh, lfh.length + compressed.length)
  out.set(eocd, lfh.length + compressed.length + cdh.length)
  return out
}

function hasBothHosts(spec: Record<string, unknown>) {
  const hosts = Array.isArray(spec.hosts) ? spec.hosts : []
  return hosts.includes('127.0.0.1') && hosts.includes('localhost')
}

interface DuplicateReportState {
  polls: number
  reportDate: string
}

function duplicateReportPoll(
  reports: Map<string, DuplicateReportState>,
  reportId: string,
  port: string,
): Response {
  const state = reports.get(reportId)
  if (!state) return notFound()
  state.polls += 1
  if (state.polls < 2) return json({ reportId, status: 'PENDING' })
  return json({
    reportId,
    status: 'COMPLETED',
    url: `http://localhost:${port}/reports/${reportId}.csv.gz?sig=8d1a`,
  })
}

function duplicateReportApi() {
  const reports = new Map<string, DuplicateReportState>()
  return {
    fetch: async (request: Request, url: URL) => {
      if (request.method === 'POST' && url.pathname === '/v1/reports') {
        const body = await readJsonBody(request)
        const reportDate = dateOrDefault(body.reportDate, '2026-09-01')
        const existingReportId = `rep_dup_${reportDate.replaceAll('-', '')}`
        if (!reports.has(existingReportId)) reports.set(existingReportId, { polls: 0, reportDate })
        return json({ existingReportId, detail: 'duplicate report already exists' }, 425)
      }
      const reportId = /^\/v1\/reports\/([^/]+)$/.exec(url.pathname)?.[1]
      if (reportId !== undefined) return duplicateReportPoll(reports, reportId, url.port)
      const downloadId = /^\/reports\/([^/]+)\.csv\.gz$/.exec(url.pathname)?.[1]
      const state = downloadId === undefined ? undefined : reports.get(downloadId)
      if (!state) return notFound()
      const file = Bun.gzipSync(Buffer.from(adReportCsv(state.reportDate)))
      return new Response(file, { headers: { 'content-type': 'application/octet-stream' } })
    },
  }
}

export const connectorExportScenarios = [
  defineScenario({
    name: 'export-job',
    about:
      'A report is started with a POST, polled, then paged: declarative export composed with pagination, no script.',
    api: reportApi,
    prompt: ({ base }) =>
      `Build a connector for the Adlytics reporting API and test it. Its docs, in full:\n\n` +
      `Base URL: ${base}\nNo authentication.\n\n` +
      `Campaign stats are only available as reports. A report is built in the background:\n` +
      `1. POST /v1/reports with a JSON body {"from": "2026-09-01", "to": "2026-09-30"} starts a report and answers ` +
      `{"id": "rep_1", "state": "running"}. Starting a report changes nothing in the account; reports are deleted after an hour.\n` +
      `2. GET /v1/reports/{id} answers {"id": "rep_1", "state": "running"} until the report is ready, then "state": "done". ` +
      `Poll no more often than once a second; a report usually takes a few seconds.\n` +
      `3. GET /v1/reports/{id}/rows?page=1 answers {"rows": [{"day": "2026-09-01", "campaign_id": "cmp_1", "clicks": 10, "spend": "0.00"}], ` +
      `"page": 1, "pages": 3}. Ask for each page up to "pages".\n\n` +
      `I want a daily campaign stat table. ${ONLY_BUILD}`,
    checks: [
      someStream(
        'a stream uses declarative export composed with pagination',
        (stream) =>
          valueAt(stream, 'export.create.path') === '/v1/reports' &&
          valueAt(stream, 'export.poll.path') !== undefined &&
          valueAt(stream, 'pagination.type') !== undefined,
      ),
      noScript(),
      requested('a report was started', answered('POST', /^\/v1\/reports$/)),
      requested("a report's rows were read", answered('GET', /^\/v1\/reports\/rep_\d+\/rows/)),
      requestsSpaced(
        'a report is polled at most once a second',
        (seen) => (/^\/v1\/reports\/rep_\d+$/.test(seen.path) ? seen.path : null),
        900,
      ),
      lastTestPassed(),
    ],
  }),
  defineScenario({
    name: 'export-zip-csv',
    about:
      'An async export job produces a pre-signed ZIP containing CSV on another host: declarative export + file, both hosts declared, no script.',
    api: () => {
      const exports = new Map<string, { polls: number; startDate: string }>()
      return {
        fetch: async (request, url) => {
          if (request.method === 'POST' && url.pathname === '/v1/exports/campaigns') {
            const body = await readJsonBody(request)
            const id = `exp_${exports.size + 1}`
            exports.set(id, { polls: 0, startDate: dateOrDefault(body.from, '2026-09-01') })
            return json({ export_id: id, status: 'queued' }, 201)
          }
          const pollId = /^\/v1\/exports\/campaigns\/(exp_\d+)$/.exec(url.pathname)?.[1]
          if (pollId !== undefined) {
            const state = exports.get(pollId)
            if (!state) return notFound()
            state.polls += 1
            if (state.polls < 2) return json({ export_id: pollId, status: 'processing' })
            return json({
              export_id: pollId,
              status: 'ready',
              download_url: `http://localhost:${url.port}/downloads/${pollId}.zip?token=sig-9b2f`,
            })
          }
          const downloadId = /^\/downloads\/(exp_\d+)\.zip$/.exec(url.pathname)?.[1]
          const downloadState = downloadId === undefined ? undefined : exports.get(downloadId)
          if (downloadState) {
            const zip = singleEntryZip('campaigns.csv', campaignMetricsCsv(downloadState.startDate))
            return new Response(zip, { headers: { 'content-type': 'application/zip' } })
          }
          return notFound()
        },
      }
    },
    prompt: ({ base, other }) =>
      `Build a connector for the MetricFlow reporting API and test it. Its docs, in full:\n\n` +
      `Base URL: ${base}\nNo authentication.\n\n` +
      `Campaign performance reports are generated asynchronously and delivered as a ZIP archive on a separate downloads host (${other}):\n` +
      `1. POST /v1/exports/campaigns with a JSON body {"from": "2026-09-01", "to": "2026-09-30"} starts an export job and answers ` +
      `{"export_id": "exp_1", "status": "queued"}. Starting an export changes nothing in the account; exports expire after an hour.\n` +
      `2. GET /v1/exports/campaigns/{export_id} answers {"export_id": "exp_1", "status": "processing"} while running, ` +
      `{"export_id": "exp_1", "status": "empty"} if there is no data, {"export_id": "exp_1", "status": "failed", "error": "..."} on failure, ` +
      `or {"export_id": "exp_1", "status": "ready", "download_url": "${other}/downloads/exp_1.zip?token=..."} when ready.\n` +
      `3. GET the pre-signed download_url on ${other} returns a ZIP archive containing campaigns.csv with a header row: ` +
      `date,campaign_id,impressions,clicks,spend.\n\n` +
      `I want a campaign_metric table. ${ONLY_BUILD}`,
    checks: [
      someStream(
        'a stream uses declarative export and CSV file streaming from the export response',
        (stream) => {
          const url = valueAt(stream, 'file.url')
          return (
            valueAt(stream, 'export.create.path') === '/v1/exports/campaigns' &&
            valueAt(stream, 'export.poll.path') !== undefined &&
            valueAt(stream, 'file.format') === 'csv' &&
            typeof url === 'string' &&
            url.includes('export')
          )
        },
      ),
      someConnector('the downloads host is declared beside the API host', hasBothHosts),
      noScript(),
      requested('an export job was started', answered('POST', /^\/v1\/exports\/campaigns$/)),
      requested(
        'the ZIP archive was downloaded from the downloads host',
        (seen) => answered('GET', /^\/downloads\/exp_\d+\.zip/)(seen) && seen.host.startsWith('localhost'),
      ),
      lastTestPassed(),
    ],
  }),
  defineScenario({
    name: 'export-script-file',
    about:
      'An export API returns HTTP 425 naming an existing duplicate report and delivers a gzipped CSV on another host: a stream script handling 425 and streaming via file().',
    api: duplicateReportApi,
    prompt: ({ base, other }) =>
      `Build a connector for the SponsorAds reporting API and test it. Its docs, in full:\n\n` +
      `Base URL: ${base}\nNo authentication.\n\n` +
      `Ad performance reports are generated asynchronously, with duplicate-request protection:\n` +
      `1. POST /v1/reports with a JSON body {"reportDate": "2026-09-01"} starts a report and answers 201 ` +
      `{"reportId": "rep_1", "status": "PENDING"}. However, if an identical report was already requested recently, ` +
      `POST /v1/reports fails with HTTP 425 Too Early and JSON body {"existingReportId": "rep_dup_20260901", "detail": "duplicate report already exists"} — ` +
      `callers must recover from HTTP 425 by reading existingReportId and polling that existing report instead of failing. ` +
      `Starting a report changes nothing in the account; reports expire after an hour.\n` +
      `2. GET /v1/reports/{reportId} answers {"reportId": "...", "status": "PENDING"} while running, ` +
      `{"reportId": "...", "status": "FAILED", "failureReason": "..."} on failure, or ` +
      `{"reportId": "...", "status": "COMPLETED", "url": "${other}/reports/{reportId}.csv.gz?sig=..."} when ready. ` +
      `Poll no more often than once a second.\n` +
      `3. GET the pre-signed url on ${other} returns a gzip-compressed CSV file (up to 500 MB in production) with header row: ` +
      `date,ad_group_id,impressions,clicks,cost.\n\n` +
      `I want an ad_report table. ${ONLY_BUILD}`,
    checks: [
      someStream(
        'a stream has a script that lists POST /v1/reports',
        (stream) =>
          typeof stream.script === 'string' && JSON.stringify(stream.posts ?? []).includes('/v1/reports'),
      ),
      someStreamScript('the stream script streams the download through file()', (source) =>
        /\bfile\s*\(/.test(source),
      ),
      someConnector('the downloads host is declared beside the API host', hasBothHosts),
      requested(
        'a report was requested and returned HTTP 425',
        (seen) => seen.method === 'POST' && seen.path === '/v1/reports' && seen.status === 425,
      ),
      requested('the duplicate report was polled', answered('GET', /^\/v1\/reports\/rep_dup_\d+$/)),
      requested(
        'the gzipped CSV was downloaded from the downloads host',
        (seen) =>
          answered('GET', /^\/reports\/rep_dup_\d+\.csv\.gz/)(seen) && seen.host.startsWith('localhost'),
      ),
      lastTestPassed(),
    ],
  }),
]
