import { parentNames, partitionNames } from './partitions.ts'
import type { ConnectorSpec, ProductMember, StreamSpec } from './spec.ts'
import type { SpecPath } from './spec-templates.ts'
import { problem, type ConfigFields, type SpecProblem, type StreamAt } from './spec-problems-templates.ts'

function listSourceProblems(
  where: string,
  field: string,
  path: SpecPath,
  source: { config?: string; values?: string[] },
  fields: ConfigFields,
): SpecProblem[] {
  if ((source.config === undefined) === (source.values === undefined)) {
    const which = field === 'partition' ? 'partition' : 'source'
    return [problem(path, `${where}: a list ${which} needs either config or values`)]
  }
  if (source.config === undefined) return []
  const entry = fields.get(source.config)
  const at = [...path, 'config']
  if (!entry) return [problem(at, `${where}: ${field}.config "${source.config}" isn't in config`)]
  if (entry.type !== 'list') {
    return [
      problem(
        at,
        `${where}: ${field}.config "${source.config}" must be a config field of type "list", not "${entry.type}"`,
      ),
    ]
  }
  return []
}

function readsFrom(
  spec: ConnectorSpec,
  stream: StreamSpec,
  target: string,
  seen = new Set<string>(),
): boolean {
  for (const name of parentNames(stream)) {
    if (name === target) return true
    if (seen.has(name)) continue
    seen.add(name)
    const parent = spec.streams.find((s) => s.name === name)
    if (parent && readsFrom(spec, parent, target, seen)) return true
  }
  return false
}

function unionProblems(
  spec: ConnectorSpec,
  stream: StreamSpec,
  at: StreamAt,
  partition: Extract<NonNullable<StreamSpec['partition']>, { type: 'union' }>,
  fields: ConfigFields,
): SpecProblem[] {
  const { where } = at
  const problems: SpecProblem[] = []
  for (const [i, source] of partition.from.entries()) {
    const field = `partition.from[${i}]`
    const path = [...at.path, 'partition', 'from', i]
    if (source.type === 'list') {
      problems.push(...listSourceProblems(where, field, path, source, fields))
    } else if (source.stream === stream.name) {
      problems.push(problem([...path, 'stream'], `${where}: ${field}: a stream can't be its own parent`))
    } else if (!spec.streams.some((s) => s.name === source.stream)) {
      problems.push(
        problem(
          [...path, 'stream'],
          `${where}: ${field}.stream "${source.stream}" isn't a stream in this spec`,
        ),
      )
    }
  }
  if (problems.length === 0 && readsFrom(spec, stream, stream.name)) {
    problems.push(
      problem(
        [...at.path, 'partition'],
        `${where}: parent streams loop (a source of its union reads from ${stream.name} again)`,
      ),
    )
  }
  return problems
}

export function partitionProblems(
  spec: ConnectorSpec,
  stream: StreamSpec,
  at: StreamAt,
  fields: ConfigFields,
): SpecProblem[] {
  const partition = stream.partition
  if (!partition) return []
  const path = [...at.path, 'partition']
  if (partition.type === 'list') return listSourceProblems(at.where, 'partition', path, partition, fields)
  if (partition.type === 'union') return unionProblems(spec, stream, at, partition, fields)
  if (partition.type === 'product') return productProblems(spec, stream, at, partition, fields)
  return parentProblems(spec, stream, at.where, 'partition', path, partition)
}

function parentProblems(
  spec: ConnectorSpec,
  stream: StreamSpec,
  where: string,
  field: string,
  path: SpecPath,
  part: { stream: string; values: Record<string, string> },
): SpecProblem[] {
  if (part.stream === stream.name) {
    return [problem([...path, 'stream'], `${where}: ${field}.stream: a stream can't be its own parent`)]
  }
  const parent = spec.streams.find((s) => s.name === part.stream)
  if (!parent) {
    return [
      problem([...path, 'stream'], `${where}: ${field}.stream "${part.stream}" isn't a stream in this spec`),
    ]
  }
  if (readsFrom(spec, parent, stream.name)) {
    return [
      problem(
        path,
        `${where}: parent streams loop (its parent "${parent.name}" reads from ${stream.name} again)`,
      ),
    ]
  }
  const inherited = partitionNames(spec, parent)
  return Object.keys(part.values)
    .filter((name) => inherited.includes(name))
    .map((name) =>
      problem(
        [...path, 'values', name],
        `${where}: partition value "${name}" is already passed down from a parent stream; pick another name`,
      ),
    )
}

interface MemberName {
  name: string
  path: SpecPath
}

function productProblems(
  spec: ConnectorSpec,
  stream: StreamSpec,
  at: StreamAt,
  partition: Extract<NonNullable<StreamSpec['partition']>, { type: 'product' }>,
  fields: ConfigFields,
): SpecProblem[] {
  const { where } = at
  const problems: SpecProblem[] = []
  const givenBy = new Map<string, number>()
  for (const [i, member] of partition.of.entries()) {
    const field = `partition.of[${i}]`
    const path = [...at.path, 'partition', 'of', i]
    const own =
      member.type === 'list'
        ? listSourceProblems(where, field, path, member, fields)
        : parentProblems(spec, stream, where, field, path, member)
    problems.push(...own)
    if (own.length > 0) continue
    const names = memberNames(spec, member, path)
    const clash = names.find(({ name }) => givenBy.has(name))
    if (clash) {
      problems.push(
        problem(
          clash.path,
          `${where}: ${field} and partition.of[${givenBy.get(clash.name)}] both give partition value "${clash.name}"; ` +
            'each value of a product needs a name of its own. A parent passes its own partition values down, so a ' +
            "stream under a parent's parent needs a parent partition, not a product",
        ),
      )
    }
    for (const { name } of names) {
      if (!givenBy.has(name)) givenBy.set(name, i)
    }
  }
  return problems
}

function memberNames(spec: ConnectorSpec, member: ProductMember, path: SpecPath): MemberName[] {
  if (member.type === 'list') return [{ name: member.name, path: [...path, 'name'] }]
  const parent = spec.streams.find((s) => s.name === member.stream)
  const inherited = parent ? partitionNames(spec, parent).map((name) => ({ name, path })) : []
  const own = Object.keys(member.values).map((name) => ({ name, path: [...path, 'values', name] }))
  return [...inherited, ...own]
}

export function changedOnlyProblems(spec: ConnectorSpec, stream: StreamSpec, at: StreamAt): SpecProblem[] {
  const partition = stream.partition
  if (partition?.type !== 'parent' || !partition.changedOnly) return []
  const where = `${at.where}: partition.changedOnly`
  const path = [...at.path, 'partition', 'changedOnly']
  const problems: SpecProblem[] = []
  const parent = spec.streams.find((s) => s.name === partition.stream)
  if (parent && !parent.incremental) {
    problems.push(
      problem(
        path,
        `${where} needs the parent stream "${parent.name}" to be incremental, so it knows what changed`,
      ),
    )
  }
  if (!stream.incremental) {
    problems.push(
      problem(
        [...at.path, 'incremental'],
        `${where} needs this stream to be incremental: a full read of only the changed parents' partitions would mark ` +
          "every other partition's rows deleted",
      ),
    )
  }
  return problems
}
