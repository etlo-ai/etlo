import type { ConfigField, Partition } from '../connector.ts'
import type { ConnectorSpec, PartitionSpec, StreamSpec } from './spec.ts'

export type PartitionPart = Exclude<PartitionSpec, { type: 'product' }>

export function partitionParts(partition: PartitionSpec): PartitionPart[] {
  return partition.type === 'product' ? partition.of : [partition]
}

type PartInput = { type: 'parent'; stream: string } | { type: 'list' }

interface PartitionHolder {
  partition?:
    | PartInput
    | { type: 'union'; from: readonly PartInput[] }
    | { type: 'product'; of: readonly PartInput[] }
}

export function checkStream(spec: Pick<ConnectorSpec, 'streams'>): StreamSpec | undefined {
  const streams = spec.streams.filter((s) => s.script === undefined && s.export === undefined)
  return streams.find((s) => !s.partition) ?? streams.find((s) => s.partition?.type === 'list')
}

export function parentNames(stream: PartitionHolder): string[] {
  const partition = stream.partition
  if (!partition) return []
  let parts: readonly PartInput[] = [partition as PartInput]
  if (partition.type === 'union') parts = partition.from
  if (partition.type === 'product') parts = partition.of
  const names: string[] = []
  for (const part of parts) {
    if (part.type === 'parent') names.push(part.stream)
  }
  return names
}

export function partitionNames(
  spec: ConnectorSpec,
  stream: StreamSpec,
  seen: ReadonlySet<string> = new Set(),
): string[] {
  const extra = [...spec.streams, ...spec.streamTemplates].flatMap((candidate) =>
    candidate.schemaFrom?.stream === stream.name && candidate.schemaFrom.partition
      ? Object.keys(candidate.schemaFrom.partition)
      : [],
  )
  const partition = stream.partition
  if (!partition || seen.has(stream.name)) return [...new Set(extra)]
  const within = new Set([...seen, stream.name])
  const names = partitionParts(partition).flatMap((part) => {
    if (part.type !== 'parent') return [part.name]
    const parent = spec.streams.find((s) => s.name === part.stream)
    const inherited = parent ? partitionNames(spec, parent, within) : []
    return [...inherited, ...Object.keys(part.values)]
  })
  return [...new Set([...extra, ...names])]
}

export function syncOrder(spec: ConnectorSpec): StreamSpec[] {
  const byName = new Map(spec.streams.map((s) => [s.name, s]))
  const result: StreamSpec[] = []
  const visit = (stream: StreamSpec, path: Set<StreamSpec>) => {
    if (result.includes(stream) || path.has(stream)) return
    for (const name of parentNames(stream)) {
      const parent = byName.get(name)
      if (parent) visit(parent, new Set([...path, stream]))
    }
    result.push(stream)
  }
  for (const stream of spec.streams) visit(stream, new Set())
  return result
}

export const describePartition = (partition: Partition) =>
  Object.entries(partition)
    .map(([name, value]) => `${name} ${value}`)
    .join(', ')

export const partitionLabel = (stream: StreamSpec, partition: Partition) =>
  Object.keys(partition).length > 0
    ? `streams.${stream.name} (${describePartition(partition)})`
    : `streams.${stream.name}`

export function partitionKey(partition: Partition): string {
  const keys = Object.keys(partition)
  if (keys.length === 0) return '{}'
  if (keys.length === 1) return JSON.stringify(partition)
  return JSON.stringify(Object.fromEntries(Object.entries(partition).sort(([a], [b]) => a.localeCompare(b))))
}

export const ALL_OPTIONS = { all: true } as const

export function fieldDefault(
  field: Pick<ConfigField, 'type' | 'default' | 'choices'> & { options?: unknown },
) {
  if (field.type === 'boolean') return field.default ?? false
  if (field.type === 'choice') return field.choices?.[0]?.value
  return field.type === 'list' && field.options ? ALL_OPTIONS : undefined
}

export const isAllOptions = (value: unknown) =>
  typeof value === 'object' && value !== null && (value as { all?: unknown }).all === true

export function listValues(value: unknown): string[] {
  const items = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\n,]/) : []
  return [...new Set(items.map((item) => String(item ?? '').trim()).filter(Boolean))]
}

export class PartitionLimitError extends Error {}
