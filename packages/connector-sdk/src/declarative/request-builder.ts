import type { ConnectorContext, Partition } from '../connector.ts'
import {
  RECORDS_LIMITS,
  Template,
  type ExpressionInput,
  type ExpressionReference,
  type RecordsInput,
  type RecordsLimits,
} from './expressions.ts'
import type { PageRequest, PageResponse } from './page-sequence.ts'
import type { CursorValue } from './partition-cursor.ts'
import { listValues } from './partitions.ts'
import {
  attachToken,
  basicAuthorization,
  followedLinkQuery,
  setHeader,
  type AuthQuery,
} from './request-auth.ts'
import type { DiscoveredContext } from './run-tables.ts'
import type { ConnectorSpec, ExportRequestSpec, StreamSpec } from './spec.ts'
import type { ScriptedCall, ScriptedFileCall } from './stream-script-read.ts'

export type TemplateValues = Pick<ConnectorContext, 'config' | 'secrets' | 'credentialObtained'>

type IsoTime = string

export interface RecordWindow {
  start?: IsoTime
  end: IsoTime
}

export interface ExportResult {
  body: unknown
  headers: Record<string, string>
}

export interface RequestScope {
  discovered?: DiscoveredContext
  item?: unknown
  window?: RecordWindow
  cursor?: CursorValue
  job?: ExportResult
  exported?: ExportResult
}

export interface RecordAt {
  partition: Partition
  record: unknown
  window?: RecordWindow
  item?: unknown
}

export interface RecordsPage {
  partition: Partition
  response: PageResponse
  window?: RecordWindow
  item?: unknown
}

export interface BuiltRequest {
  request: PageRequest
  headers: Record<string, string>
}

export interface ScriptedRequest extends BuiltRequest {
  host: 'base' | 'other'
}

export interface ScriptedFileRequest {
  url: URL
  headers: Record<string, string>
  host: 'base' | 'other'
}

type SecretsHanded = 'read' | 'withheld'

interface RenderedParams {
  first: Record<string, string>
  later: Record<string, string | null>
}

export class TemplateRenderer {
  private readonly parsed = new Map<string, Template>()
  private readonly parsedRecordsHooks = new Map<string, Template<RecordsLimits>>()

  constructor(
    private readonly fields: ConnectorSpec['config'],
    private readonly secrets: SecretsHanded,
  ) {}

  async records(text: string, where: string, values: TemplateValues, page: RecordsPage) {
    const { config } = this.input(values, page.partition)
    const input: RecordsInput = {
      config,
      partition: page.partition,
      response: page.response.json,
      headers: Object.fromEntries(page.response.headers),
    }
    if (page.window) input.window = page.window
    if (page.item !== undefined) input.item = page.item
    return this.recordsHook(text).records(input, where, values.secrets)
  }

  async text(
    text: string,
    where: string,
    values: TemplateValues,
    partition: Partition = {},
    scope?: RequestScope,
  ) {
    return this.template(text).render(this.input(values, partition, scope), where)
  }

  async value(
    text: string,
    where: string,
    values: TemplateValues,
    partition: Partition = {},
    scope?: RequestScope,
  ) {
    return this.template(text).value(this.input(values, partition, scope), where)
  }

  async textWhenSet(text: string, where: string, values: TemplateValues) {
    const template = this.template(text)
    const input = this.input(values, {})
    if (template.plainReferences().some((reference) => this.leftEmpty(reference, input))) return undefined
    const rendered = await template.optionalText(input, where)
    return rendered === '' ? undefined : rendered
  }

  async valueWhenSet(text: string, where: string, values: TemplateValues) {
    const template = this.template(text)
    const input = this.input(values, {})
    if (template.plainReferences().some((reference) => this.leftEmpty(reference, input))) return undefined
    const value = await template.optionalValue(input, where)
    return value === '' ? undefined : value
  }

  private leftEmpty({ scope, key }: ExpressionReference, input: ExpressionInput) {
    if (key === undefined || (scope !== 'config' && scope !== 'secrets')) return false
    const field = this.fields.find((candidate) => candidate.key === key)
    if (!field || field.required) return false
    const value = input[scope][key]
    return value === undefined || value === null || value === ''
  }

  async compute(text: string, where: string, input: ExpressionInput) {
    return this.template(text).compute(input, where)
  }

  recordInput(values: TemplateValues, at: RecordAt): ExpressionInput {
    const context = at.item === undefined ? undefined : { item: at.item }
    return { ...this.input(values, at.partition, context), record: at.record, window: at.window }
  }

  async json(
    value: unknown,
    where: string,
    values: TemplateValues,
    partition: Partition,
    scope?: RequestScope,
  ): Promise<unknown> {
    if (typeof value === 'string') return this.value(value, where, values, partition, scope)
    if (Array.isArray(value)) {
      const items: unknown[] = []
      for (const [i, item] of value.entries()) {
        const rendered = await this.json(item, `${where}[${i}]`, values, partition, scope)
        items.push(rendered)
      }
      return items
    }
    if (!value || typeof value !== 'object') return value
    const rendered: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      rendered[key] = await this.json(item, `${where}.${key}`, values, partition, scope)
    }
    return rendered
  }

  async params(
    map: Record<string, string>,
    at: string,
    values: TemplateValues,
    partition: Partition,
    scope?: RequestScope,
  ): Promise<RenderedParams> {
    const rendered: RenderedParams = { first: {}, later: {} }
    const input = this.input(values, partition, scope)
    for (const [key, text] of Object.entries(map)) {
      const template = this.template(text)
      const where = `${at}.${key}`
      const first = await template.optionalText({ ...input, firstPage: true }, where)
      if (first !== undefined) rendered.first[key] = first
      if (!template.references().some((reference) => reference.scope === 'firstPage')) continue
      const later = await template.optionalText({ ...input, firstPage: false }, where)
      rendered.later[key] = later ?? null
    }
    return rendered
  }

  async optionalParams(
    map: Record<string, string>,
    at: string,
    values: TemplateValues,
    partition: Partition,
    scope?: RequestScope,
  ): Promise<Record<string, string>> {
    const rendered: Record<string, string> = {}
    const input = this.input(values, partition, scope)
    for (const [key, text] of Object.entries(map)) {
      const value = await this.template(text).optionalText(input, `${at}.${key}`)
      if (value !== undefined) rendered[key] = value
    }
    return rendered
  }

  private template(text: string) {
    return parsedOnce(this.parsed, text, () => Template.parse(text))
  }

  private recordsHook(text: string) {
    return parsedOnce(this.parsedRecordsHooks, text, () => Template.parse(text, RECORDS_LIMITS))
  }

  input(values: TemplateValues, partition: Partition, scope?: RequestScope): ExpressionInput {
    const { config, secrets } = this.fieldValues(values)
    const extra = extraScope(scope)
    if (this.secrets === 'withheld') {
      return { config, secrets: {}, partition, withheldSecrets: secrets, ...extra }
    }
    const input: ExpressionInput = { config, secrets, partition, ...extra }
    if (values.credentialObtained) input.credentialObtained = values.credentialObtained
    return input
  }

  private fieldValues(values: TemplateValues) {
    const config = { ...values.config }
    const secrets: Record<string, string> = {}
    for (const field of this.fields) {
      if (field.type === 'list' && field.key in config) config[field.key] = listValues(config[field.key])
      const value = values.secrets[field.key]
      if (field.type === 'secret' && value !== undefined) secrets[field.key] = value
    }
    return { config, secrets }
  }
}

function extraScope(scope?: RequestScope): Partial<ExpressionInput> {
  if (!scope) return {}
  return {
    ...(scope.discovered ? { discovered: scope.discovered } : {}),
    ...(scope.item !== undefined ? { item: scope.item } : {}),
    ...(scope.window ? { window: scope.window } : {}),
    ...(scope.cursor !== undefined ? { cursor: scope.cursor } : {}),
    ...(scope.job ? { job: scope.job.body, jobHeaders: scope.job.headers } : {}),
    ...(scope.exported ? { export: scope.exported.body, exportHeaders: scope.exported.headers } : {}),
  }
}

function parsedOnce<Parsed extends Template<RecordsLimits> | Template>(
  cache: Map<string, Parsed>,
  text: string,
  parse: () => Parsed | { error: string },
) {
  const known = cache.get(text)
  if (known) return known
  const template = parse()
  if ('error' in template) throw new Error(template.error)
  cache.set(text, template)
  return template
}

function runtimeHeaders(json: boolean): Record<string, string> {
  return json
    ? { accept: 'application/json', 'content-type': 'application/json' }
    : { accept: 'application/json' }
}

export const joinedUrl = (baseUrl: string, path: string) => `${baseUrl.replace(/\/+$/, '')}${path}`

export class SpecRequests {
  readonly templates: TemplateRenderer
  readonly authTemplates: TemplateRenderer

  constructor(private readonly spec: ConnectorSpec) {
    this.templates = new TemplateRenderer(spec.config, 'withheld')
    this.authTemplates = new TemplateRenderer(spec.config, 'read')
  }

  async build(
    values: TemplateValues,
    stream: StreamSpec,
    partition: Partition = {},
    scope?: RequestScope,
  ): Promise<BuiltRequest & { laterParams: Record<string, string | null> }> {
    const at = `streams.${stream.name}`
    if (stream.path === undefined) {
      throw new Error(`${at}: its requests are decided by its script ${stream.script}`)
    }
    const rendered = await this.body(values, stream, partition, scope)
    const path = { text: stream.path, at: `${at}.path` }
    const { url, headers, body } = await this.base(values, stream, path, partition, rendered, scope)
    const params = await this.templates.params(stream.params, `${at}.params`, values, partition, scope)
    for (const [key, value] of Object.entries(params.first)) url.searchParams.set(key, value)
    const request: PageRequest = { url, body }
    return { request, headers, laterParams: params.later }
  }

  async buildStep(
    values: TemplateValues,
    step: { at: string; request: ExportRequestSpec },
    partition: Partition = {},
    scope?: RequestScope,
  ): Promise<BuiltRequest> {
    const { at, request: spec } = step
    const rendered = spec.body
      ? ((await this.templates.json(spec.body, `${at}.body`, values, partition, scope)) as Record<
          string,
          unknown
        >)
      : undefined
    const base = await this.templates.text(this.spec.baseUrl, 'baseUrl', values)
    const rest = await this.templates.text(spec.path, `${at}.path`, values, partition, scope)
    const url = new URL(joinedUrl(base, rest))
    const headers = await this.stepHeaders(
      values,
      spec.headers,
      `${at}.headers`,
      partition,
      rendered !== undefined,
      scope,
    )
    await this.authenticate(values, url.searchParams, headers)
    const params = await this.templates.optionalParams(spec.params, `${at}.params`, values, partition, scope)
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
    const body = rendered && (await this.withExtraBody(values, rendered))
    return { request: { url, body }, headers }
  }

  async streamHeaders(
    values: TemplateValues,
    stream: StreamSpec,
    partition: Partition,
    scope?: RequestScope,
  ) {
    return this.headers(values, stream, partition, false, scope)
  }

  private async body(values: TemplateValues, stream: StreamSpec, partition: Partition, scope?: RequestScope) {
    if (!stream.body) return undefined
    const rendered = await this.templates.json(
      stream.body,
      `streams.${stream.name}.body`,
      values,
      partition,
      scope,
    )
    return rendered as Record<string, unknown>
  }

  async base(
    values: TemplateValues,
    stream: StreamSpec,
    path: { text: string; at: string },
    partition: Partition,
    body: Record<string, unknown> | undefined,
    scope?: RequestScope,
  ) {
    const base = await this.templates.text(this.spec.baseUrl, 'baseUrl', values)
    const rest = await this.templates.text(path.text, path.at, values, partition, scope)
    const url = new URL(joinedUrl(base, rest))
    const headers = await this.headers(values, stream, partition, body !== undefined, scope)
    await this.authenticate(values, url.searchParams, headers)
    return { url, headers, body: body && (await this.withExtraBody(values, body)) }
  }

  async onBaseOrigin(values: TemplateValues, url: URL) {
    return url.origin === new URL(await this.templates.text(this.spec.baseUrl, 'baseUrl', values)).origin
  }

  async later(values: TemplateValues, request: PageRequest, firstHeaders: Record<string, string>) {
    if (!(await this.onBaseOrigin(values, request.url))) {
      const body = request.body && (await this.withoutExtraBody(values, request.body))
      return { request: { url: request.url, body }, headers: runtimeHeaders(body !== undefined) }
    }
    const headers = { ...firstHeaders }
    await this.authenticate(values, followedLinkQuery(request.url), headers)
    return { request, headers }
  }

  async scripted(
    values: TemplateValues,
    stream: StreamSpec,
    partition: Partition,
    call: ScriptedCall,
    scope?: RequestScope,
  ): Promise<ScriptedRequest> {
    const { target } = call
    const base = await this.templates.text(this.spec.baseUrl, 'baseUrl', values)
    const url = target.type === 'url' ? new URL(target.url) : new URL(joinedUrl(base, target.path))
    for (const [name, sent] of Object.entries(call.params)) {
      url.searchParams.delete(name)
      for (const value of sent) url.searchParams.append(name, value)
    }
    const body = call.method === 'POST' ? call.body : undefined
    const onBase = await this.onBaseOrigin(values, url)
    const headers = onBase
      ? await this.headers(values, stream, partition, body !== undefined, scope)
      : runtimeHeaders(body !== undefined)
    for (const [name, value] of Object.entries(call.headers)) setHeader(headers, name, value)
    if (!onBase) return { request: { url, body }, headers, host: 'other' }
    await this.authenticate(values, url.searchParams, headers)
    const request = { url, body: body && (await this.withExtraBody(values, body)) }
    return { request, headers, host: 'base' }
  }

  async scriptedFile(values: TemplateValues, call: ScriptedFileCall): Promise<ScriptedFileRequest> {
    const { target } = call
    const base = await this.templates.text(this.spec.baseUrl, 'baseUrl', values)
    const url = target.type === 'url' ? new URL(target.url) : new URL(joinedUrl(base, target.path))
    const onBase = url.origin === new URL(base).origin
    const headers: Record<string, string> = {}
    if (onBase) {
      for (const [key, value] of Object.entries(this.spec.headers)) {
        setHeader(headers, key, await this.templates.text(value, `headers.${key}`, values))
      }
    }
    for (const [name, value] of Object.entries(call.headers)) setHeader(headers, name, value)
    if (!onBase) return { url, headers, host: 'other' }
    await this.authenticate(values, followedLinkQuery(url), headers)
    return { url, headers, host: 'base' }
  }

  private async headers(
    values: TemplateValues,
    stream: StreamSpec,
    partition: Partition,
    json: boolean,
    scope?: RequestScope,
  ) {
    return this.stepHeaders(values, stream.headers, `streams.${stream.name}.headers`, partition, json, scope)
  }

  private async stepHeaders(
    values: TemplateValues,
    extra: Record<string, string>,
    at: string,
    partition: Partition,
    json: boolean,
    scope?: RequestScope,
  ) {
    const spec = this.spec
    const contentType = [...Object.keys(spec.headers), ...Object.keys(extra)].some(
      (key) => key.toLowerCase() === 'content-type',
    )
    const headers = runtimeHeaders(json && !contentType)
    for (const [key, value] of Object.entries(spec.headers)) {
      setHeader(headers, key, await this.templates.text(value, `headers.${key}`, values))
    }
    for (const [key, value] of Object.entries(extra)) {
      setHeader(headers, key, await this.templates.text(value, `${at}.${key}`, values, partition, scope))
    }
    return headers
  }

  private async extraBody(values: TemplateValues) {
    const extra: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(this.spec.auth.extra.body)) {
      const rendered = await this.authTemplates.valueWhenSet(value, `auth.extra.body.${key}`, values)
      if (rendered !== undefined) extra[key] = rendered
    }
    return extra
  }

  private async withExtraBody(values: TemplateValues, body: Record<string, unknown>) {
    return { ...body, ...(await this.extraBody(values)) }
  }

  private async withoutExtraBody(values: TemplateValues, body: Record<string, unknown>) {
    const extra = await this.extraBody(values)
    return Object.fromEntries(Object.entries(body).filter(([key]) => !Object.hasOwn(extra, key)))
  }

  async authenticate(values: TemplateValues, query: AuthQuery, headers: Record<string, string>) {
    const extra = this.spec.auth.extra
    for (const [key, value] of Object.entries(extra.headers)) {
      const rendered = await this.authTemplates.textWhenSet(value, `auth.extra.headers.${key}`, values)
      if (rendered !== undefined) setHeader(headers, key, rendered)
    }
    for (const [key, value] of Object.entries(extra.params)) {
      const rendered = await this.authTemplates.textWhenSet(value, `auth.extra.params.${key}`, values)
      if (rendered !== undefined) query.set(key, rendered)
    }
    await this.attachCredential(values, query, headers)
  }

  private async attachCredential(values: TemplateValues, query: AuthQuery, headers: Record<string, string>) {
    const auth = this.spec.auth
    const templates = this.authTemplates
    if (auth.type === 'bearer') {
      const token = await templates.text(auth.token, 'auth.token', values)
      attachToken(auth, token, { headers, query })
    }
    if (auth.type === 'header' || auth.type === 'query') {
      const value = await templates.textWhenSet(auth.value, 'auth.value', values)
      if (value !== undefined) attachToken(auth, value, { headers, query })
    }
    if (auth.type === 'basic') {
      const username = await templates.text(auth.username, 'auth.username', values)
      const password = await templates.text(auth.password, 'auth.password', values)
      setHeader(headers, 'authorization', basicAuthorization(username, password, values.credentialObtained))
    }
  }
}
