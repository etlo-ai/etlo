import { errorMessage, type Partition } from '../connector.ts'
import { PageSequence, type PageRequest } from './page-sequence.ts'
import { partitionLabel, partitionNames, syncOrder } from './partitions.ts'
import { SpecRequests, type BuiltRequest, type RequestScope, type TemplateValues } from './request-builder.ts'
import type { DiscoveredContext } from './run-tables.ts'
import type { ConnectorSpec, ExportJobSpec, StreamSpec } from './spec.ts'

export type PlannedRequest = SpecRequestPlan | ScriptRequestPlan

interface SpecRequestPlan {
  stream: string
  method: 'GET' | 'POST'
  url: string
  body?: unknown
  error?: string
  fetchesNext?: string
}

interface ScriptRequestPlan {
  stream: string
  requestsDecidedByScript: string
}

class StandIns {
  private readonly placeholders = new Map<string, string>()

  of(scope: string, key: string) {
    const standIn = `unknown${this.placeholders.size}x`
    this.placeholders.set(standIn, `{{ ${scope}.${key} }}`)
    return standIn
  }

  restore(text: string) {
    let restored = text
    for (const [standIn, placeholder] of this.placeholders) {
      restored = restored.replaceAll(standIn, placeholder)
    }
    return restored
  }
}

export async function plannedRequests(
  spec: ConnectorSpec,
  config: Record<string, unknown>,
): Promise<PlannedRequest[]> {
  const standIns = new StandIns()
  const requests = new SpecRequests(spec)
  const settings = Object.fromEntries(
    spec.config.map(({ key }) => [key, emptySetting(config[key]) ? standIns.of('config', key) : config[key]]),
  )
  const secrets = Object.fromEntries(
    spec.config
      .filter((field) => field.type === 'secret')
      .map(({ key }) => [key, standIns.of('secrets', key)]),
  )
  const values: TemplateValues = { config: settings, secrets }
  const planned: PlannedRequest[] = []
  for (const stream of syncOrder(spec)) {
    planned.push(await planStream(spec, requests, values, stream, standIns))
  }
  return planned
}

async function planStream(
  spec: ConnectorSpec,
  requests: SpecRequests,
  values: TemplateValues,
  stream: StreamSpec,
  standIns: StandIns,
): Promise<PlannedRequest> {
  if (stream.script !== undefined) return { stream: stream.name, requestsDecidedByScript: stream.script }
  const names = partitionNames(spec, stream)
  const partition = Object.fromEntries(names.map((name) => [name, standIns.of('partition', name)]))
  const discovered: DiscoveredContext | undefined = stream.schemaFrom
    ? {
        fields: [
          {
            source: standIns.of('discovered', 'field'),
            column: standIns.of('discovered', 'column'),
            type: 'VARCHAR',
          },
        ],
      }
    : undefined
  if (stream.export !== undefined) {
    const scope = exportPlanScope(stream, discovered, standIns)
    return plannedExportRequest(requests, values, stream, stream.export, partition, scope, standIns)
  }
  let built: { request: PageRequest } | { error: string }
  try {
    built = await requests.build(values, stream, partition, { discovered })
  } catch (error) {
    built = { error: standIns.restore(errorMessage(error)) }
  }
  return plannedRequest(stream, partition, built, standIns)
}

function exportPlanScope(
  stream: StreamSpec,
  discovered: DiscoveredContext | undefined,
  standIns: StandIns,
): RequestScope {
  if (!stream.incremental) return { discovered }
  return {
    discovered,
    window: { start: standIns.of('window', 'start'), end: standIns.of('window', 'end') },
    cursor: standIns.of('cursor', 'value'),
  }
}

function plannedRequest(
  stream: StreamSpec,
  partition: Partition,
  built: { request: PageRequest } | { error: string },
  standIns: StandIns,
): SpecRequestPlan {
  if ('error' in built) return { stream: stream.name, method: stream.method, url: '', error: built.error }
  const req = built.request
  const label = partitionLabel(stream, partition)
  const pages = new PageSequence({
    label,
    pagination: stream.pagination,
    keyset: stream.keyset,
    request: req,
  })
  const url = standIns.restore(pages.first.url.toString())
  const planned: SpecRequestPlan = { stream: stream.name, method: stream.method, url }
  const body = pages.first.body
  if (body !== undefined) planned.body = JSON.parse(standIns.restore(JSON.stringify(body)))
  const fileUrl = stream.file?.url
  if (fileUrl !== undefined) planned.fetchesNext = `a GET fetches the file its response names, at ${fileUrl}`
  const fileUrls = stream.file?.urls
  if (fileUrls !== undefined) {
    planned.fetchesNext = `GET requests fetch the files its response names, at ${fileUrls}`
  }
  return planned
}

async function plannedExportRequest(
  requests: SpecRequests,
  values: TemplateValues,
  stream: StreamSpec,
  exp: ExportJobSpec,
  partition: Partition,
  scope: RequestScope,
  standIns: StandIns,
): Promise<SpecRequestPlan> {
  let built: BuiltRequest
  try {
    built = await requests.buildStep(
      values,
      { at: `streams.${stream.name}.export.create`, request: exp.create },
      partition,
      scope,
    )
  } catch (error) {
    return {
      stream: stream.name,
      method: exp.create.method,
      url: '',
      error: standIns.restore(errorMessage(error)),
    }
  }
  const url = standIns.restore(built.request.url.toString())
  const planned: SpecRequestPlan = { stream: stream.name, method: exp.create.method, url }
  if (built.request.body !== undefined) {
    planned.body = JSON.parse(standIns.restore(JSON.stringify(built.request.body)))
  }
  planned.fetchesNext = `polls ${exp.poll.path}, then ${exportNextStep(stream)}`
  return planned
}

function exportNextStep(stream: StreamSpec): string {
  if (stream.path !== undefined) return `reads ${stream.path}`
  if (stream.file?.urls !== undefined) return `fetches the files at ${stream.file.urls}`
  return `fetches the file at ${stream.file?.url ?? ''}`
}

const emptySetting = (value: unknown) => value === undefined || value === null || value === ''
