import { parentNames } from './partitions.ts'
import type { ConfigFieldSpec, ConnectorSpec, FieldOptionsSpec } from './spec.ts'
import {
  connectorTemplates,
  HOST_SITE,
  readKeys,
  recordTemplates,
  refreshTokenKey,
  streamTemplates,
  templateReads,
  type SpecPath,
  type TemplateAt,
} from './spec-templates.ts'
import {
  problem,
  streamAt,
  templateProblems,
  type ConfigFields,
  type SpecProblem,
} from './spec-problems-templates.ts'

export function setupProblems(spec: ConnectorSpec, fields: ConfigFields): SpecProblem[] {
  const problems: SpecProblem[] = []
  const claimed = new Set<string>()
  for (const [i, step] of (spec.setup?.steps ?? []).entries()) {
    const keys = step.fields ?? []
    if (step.url === undefined && keys.length > 1) {
      const named = keys.map((key) => `"${key}"`).join(', ')
      const message = `setup.steps.${i}: a step without a page to open is one setting; give each of ${named} its own step`
      problems.push(problem(['setup', 'steps', i, 'fields'], message))
    }
    for (const [j, key] of keys.entries()) {
      const path = ['setup', 'steps', i, 'fields', j]
      if (!fields.has(key)) {
        problems.push(
          problem(path, `setup.steps.${i}.fields: "${key}" isn't a config field; use one of config's keys`),
        )
      } else if (claimed.has(key)) {
        problems.push(
          problem(path, `setup.steps.${i}.fields: "${key}" is already in an earlier step; keep it in one`),
        )
      }
      claimed.add(key)
    }
  }
  return problems
}

export function optionProblems(spec: ConnectorSpec, fields: ConfigFields): SpecProblem[] {
  const problems: SpecProblem[] = []
  for (const [i, field] of spec.config.entries()) {
    if (field.options) {
      problems.push(
        ...fieldOptionProblems(spec, field, field.options, ['config', i, 'options'], {
          where: `config.${field.key}`,
          stepKey: field.key,
        }),
      )
    }
    if (field.type === 'structured_list') {
      problems.push(...structuredListProblems(spec, field, i))
    }
  }
  problems.push(...accountProblems(spec))
  for (const template of recordTemplates(spec)) problems.push(...templateProblems(template, fields, null))
  problems.push(...pickerReadProblems(spec))
  return problems
}

function structuredListProblems(spec: ConnectorSpec, field: ConfigFieldSpec, index: number): SpecProblem[] {
  const problems: SpecProblem[] = []
  const seen = new Set<string>()
  for (const [j, sub] of (field.fields ?? []).entries()) {
    if (seen.has(sub.key)) {
      problems.push(
        problem(
          ['config', index, 'fields', j, 'key'],
          `config.${field.key}.fields: duplicate sub-field key "${sub.key}"`,
        ),
      )
    }
    seen.add(sub.key)
    if (!sub.options) continue
    problems.push(
      ...fieldOptionProblems(spec, sub, sub.options, ['config', index, 'fields', j, 'options'], {
        where: `config.${field.key}.${sub.key}`,
        stepKey: field.key,
      }),
    )
  }
  return problems
}

function pickerReadProblems(spec: ConnectorSpec): SpecProblem[] {
  const streams = optionStreams(spec)
  if (streams.size === 0) return []
  const pickers = new Set(
    spec.config
      .filter((field) => field.options || field.type === 'structured_list')
      .map((field) => field.key),
  )
  const pickersRead = (at: TemplateAt) =>
    [...readKeys(spec, templateReads(at.text))].filter((key) => pickers.has(key))
  const problems: SpecProblem[] = []
  const everyRequest = [
    ...spec.hosts.map((text, i) => ({ path: ['hosts', i], text, ...HOST_SITE })),
    ...connectorTemplates(spec),
  ]
  for (const at of everyRequest) {
    for (const key of pickersRead(at)) {
      const message =
        `"${at.text}" reads config.${key}, a setting with options, and every request sends it; the requests for ` +
        "options and the account can't depend on what is picked"
      problems.push(problem(at.path, message))
    }
  }
  for (const [i, stream] of spec.streams.entries()) {
    if (!streams.has(stream.name)) continue
    for (const at of streamTemplates(stream, ['streams', i])) {
      for (const key of pickersRead(at)) {
        const message =
          `streams.${stream.name}: "${at.text}" reads config.${key}, a setting with options; a stream read for ` +
          "options or the account can't depend on what is picked"
        problems.push(problem(at.path, message))
      }
    }
  }
  return problems
}

interface OptionContext {
  where: string
  stepKey: string
}

function fieldOptionProblems(
  spec: ConnectorSpec,
  field: Pick<ConfigFieldSpec, 'key' | 'type'>,
  options: FieldOptionsSpec,
  path: SpecPath,
  { where, stepKey }: OptionContext,
): SpecProblem[] {
  const problems: SpecProblem[] = []
  if (field.type !== 'string' && field.type !== 'list') {
    problems.push(problem(path, `${where}: only a string or list setting takes options, not a ${field.type}`))
  }
  if (options.values === undefined && options.stream === undefined) {
    problems.push(problem(path, `${where}: options needs values, a stream, or both`))
  }
  if (options.stream === undefined) {
    if (options.value !== undefined || options.label !== undefined) {
      const at = [...path, options.value !== undefined ? 'value' : 'label']
      const message = `${where}: options.value and options.label read the records of options.stream; set stream`
      problems.push(problem(at, message))
    }
    return problems
  }
  problems.push(...streamOptionProblems(spec, stepKey, options, options.stream, path, where))
  return problems
}

function streamOptionProblems(
  spec: ConnectorSpec,
  stepKey: string,
  options: FieldOptionsSpec,
  streamName: string,
  path: SpecPath,
  where: string,
): SpecProblem[] {
  const problems: SpecProblem[] = []
  if (options.value === undefined) {
    problems.push(
      problem(
        [...path, 'value'],
        `${where}: options.value is needed with options.stream: the template giving each record's value, ` +
          'e.g. "{{ record.id }}"',
      ),
    )
  }
  problems.push(...hiddenStreamProblems(spec, streamName, [...path, 'stream'], `${where}: options.stream`))
  if (!spec.setup?.steps.length) return problems
  const step = setupStepOf(spec, stepKey)
  for (const secret of secretsRead(spec, streamName)) {
    if (setupStepOf(spec, secret) < step) continue
    const message =
      `${where}: its options are read with secrets.${secret}, so they load only once it is filled in; put ` +
      `${stepKey} in the fields of a setup step after the one holding ${secret}`
    problems.push(problem(path, message))
  }
  return problems
}

function secretsRead(spec: ConnectorSpec, name: string) {
  const i = spec.streams.findIndex((s) => s.name === name)
  const target = spec.streams[i]
  const own = target ? streamTemplates(target, ['streams', i]) : []
  const reads = [...connectorTemplates(spec), ...own].flatMap((at) => templateReads(at.text))
  const keys = readKeys(spec, reads)
  const refreshToken = refreshTokenKey(spec)
  if (refreshToken !== undefined) keys.add(refreshToken)
  return [...keys].filter((key) => spec.config.some((field) => field.key === key && field.type === 'secret'))
}

function setupStepOf(spec: ConnectorSpec, key: string) {
  const steps = spec.setup?.steps ?? []
  const index = steps.findIndex((step) => step.fields?.includes(key))
  return index === -1 ? steps.length : index
}

function accountProblems(spec: ConnectorSpec): SpecProblem[] {
  const account = spec.account
  if (!account) return []
  const path = ['account', 'stream']
  const problems = hiddenStreamProblems(spec, account.stream, path, 'account.stream')
  const stream = spec.streams.find((s) => s.name === account.stream)
  if (stream && !stream.single) {
    const message = `account.stream "${account.stream}" must have single: true: the account is one record`
    problems.push(problem(path, message))
  }
  return problems
}

export function hiddenStreamProblems(
  spec: ConnectorSpec,
  name: string,
  path: SpecPath,
  what: string,
): SpecProblem[] {
  const stream = spec.streams.find((s) => s.name === name)
  if (!stream) return [problem(path, `${what} "${name}" isn't a stream in this spec`)]
  if (stream.hidden) return []
  return [problem(path, `${what} "${name}" must be a hidden stream; add hidden: true to it`)]
}

function optionStreams(spec: ConnectorSpec) {
  const names = new Set<string>()
  for (const field of spec.config) {
    if (field.options?.stream !== undefined) names.add(field.options.stream)
    if (field.type !== 'structured_list') continue
    for (const sub of field.fields ?? []) {
      if (sub.options?.stream !== undefined) names.add(sub.options.stream)
    }
  }
  if (spec.account) names.add(spec.account.stream)
  return names
}

function schemaFromStreams(spec: ConnectorSpec) {
  return [...spec.streams, ...spec.streamTemplates].flatMap((stream) =>
    stream.schemaFrom?.stream ? [stream.schemaFrom.stream] : [],
  )
}

function streamTemplateDiscoveryStreams(spec: ConnectorSpec) {
  return spec.streamTemplates.flatMap((template) =>
    template.from.type === 'stream' ? [template.from.stream] : [],
  )
}

export function hiddenProblems(spec: ConnectorSpec): SpecProblem[] {
  const problems: SpecProblem[] = []
  const used = new Set([
    ...spec.streams.flatMap(parentNames),
    ...spec.streamTemplates.flatMap(parentNames),
    ...optionStreams(spec),
    ...schemaFromStreams(spec),
    ...streamTemplateDiscoveryStreams(spec),
  ])
  for (const [i, stream] of spec.streams.entries()) {
    if (!stream.hidden) continue
    const { path, where } = streamAt(stream, i)
    if (!used.has(stream.name)) {
      problems.push(
        problem(
          [...path, 'hidden'],
          `${where}: it's hidden, but no stream reads it as a parent, no setting takes its options and it isn't ` +
            'the account; remove it, or remove hidden',
        ),
      )
    }
    if (stream.incremental) {
      problems.push(
        problem(
          [...path, 'incremental'],
          `${where}: a hidden stream is only read in full, as a parent; remove incremental`,
        ),
      )
    }
  }
  const synced = spec.streams.some((s) => !s.hidden) || spec.streamTemplates.length > 0
  if (!synced) problems.push(problem(['streams'], 'every stream is hidden; at least one must be synced'))
  return problems
}
