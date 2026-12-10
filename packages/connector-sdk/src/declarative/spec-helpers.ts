import type { ConfigField } from '../connector.ts'
import type { ConnectorSpec } from './spec.ts'
import type { SpecPath } from './spec-problems.ts'
import type { StreamTemplateSpec } from './spec-stream-templates.ts'

export const CONNECTOR_CATEGORIES = [
  'crm',
  'billing',
  'support',
  'marketing',
  'product_analytics',
  'finance',
  'hr',
  'developer_tools',
  'open_data',
  'other',
] as const

export type ConnectorCategory = (typeof CONNECTOR_CATEGORIES)[number]

export interface NamedScript {
  script: string
  path: SpecPath
  where: string
}

export const syncedStreams = (spec: ConnectorSpec) => spec.streams.filter((stream) => !stream.hidden)

export const templateDefaultSelected = (template: StreamTemplateSpec) => template.defaultSelected ?? true

export function configFieldsOf(spec: ConnectorSpec): ConfigField[] {
  return spec.config.map(({ options, fields, ...field }) => ({
    ...field,
    ...(options ? { options: true as const } : {}),
    ...(fields
      ? {
          fields: fields.map(({ options: subOptions, ...sub }) =>
            subOptions ? { ...sub, options: true as const } : sub,
          ),
        }
      : {}),
  }))
}

export function scriptsNamed(asWritten: unknown): NamedScript[] {
  if (typeof asWritten !== 'object' || asWritten === null) return []
  const streams = (asWritten as { streams?: unknown }).streams
  if (!Array.isArray(streams)) return []
  const named: NamedScript[] = []
  for (let i = 0; i < streams.length; i++) {
    const stream = streams[i]
    if (typeof stream !== 'object' || stream === null) continue
    const { name, script } = stream as { name?: unknown; script?: unknown }
    if (typeof script !== 'string') continue
    named.push({
      script,
      path: ['streams', i, 'script'],
      where: `streams.${typeof name === 'string' ? name : i}`,
    })
  }
  return named
}
