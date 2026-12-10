import type { SpecFacts, SpecPath, SpecProblem } from '../declarative/interpreter.ts'
import { looksPlural } from '../plurals.ts'
import { schemaDriftOf, templateAsStream, type ConnectorSpec, type StreamSpec } from '../declarative/spec.ts'

interface CheckedStream {
  fact: SpecFacts['streams'][number]
  written: StreamSpec
  at: SpecPath
  where: string
  nameField: 'name' | 'id'
  dynamicTemplate: boolean
}

const problem = (path: SpecPath, message: string): SpecProblem => ({ path, message })

export function communityProblems(spec: ConnectorSpec, facts: SpecFacts) {
  const streams = [...checkedStreams(spec, facts), ...checkedTemplates(spec, facts)]
  const streamProblems = streams.flatMap((stream) => [
    ...primaryKeyProblems(stream),
    ...fullRefreshProblems(stream),
    ...schemaDriftProblems(stream),
    ...tableNameProblems(stream),
  ])
  return [...addSourceProblems(spec), ...streamProblems]
}

const MAX_DESCRIPTION_LENGTH = 140

function addSourceProblems(spec: ConnectorSpec) {
  const problems: SpecProblem[] = []
  if (spec.category === undefined) {
    problems.push(problem(['category'], 'Set a category, so add source can list the connector by kind'))
  }
  if (spec.description.length > MAX_DESCRIPTION_LENGTH) {
    const message = `Shorten the description to one sentence of at most ${MAX_DESCRIPTION_LENGTH} characters: what it syncs, not how`
    problems.push(problem(['description'], message))
  }
  if (spec.setup === undefined) {
    problems.push(
      problem(['setup'], 'Write setup steps: where to get each credential and which permissions it needs'),
    )
    return problems
  }
  const placed = new Set(spec.setup.steps.flatMap((step) => step.fields ?? []))
  for (const field of spec.config) {
    if (field.type !== 'secret' || placed.has(field.key)) continue
    const message = `setup: no step shows the secret "${field.key}"; add it to the fields of the step that creates it`
    problems.push(problem(['setup', 'steps'], message))
  }
  return problems
}

function checkedStreams(spec: ConnectorSpec, facts: SpecFacts): CheckedStream[] {
  const indexByName = new Map(spec.streams.map((stream, index) => [stream.name, index]))
  return facts.streams.map((fact) => {
    const name = fact.stream.name
    const index = indexByName.get(name) ?? -1
    const written = spec.streams[index]
    if (!written) throw new Error(`the facts name a stream "${name}" the spec doesn't have`)
    return {
      fact,
      written,
      at: ['streams', index],
      where: `streams.${name}`,
      nameField: 'name',
      dynamicTemplate: false,
    }
  })
}

function checkedTemplates(spec: ConnectorSpec, facts: SpecFacts): CheckedStream[] {
  const indexById = new Map(spec.streamTemplates.map((template, index) => [template.id, index]))
  return facts.templates.map((fact) => {
    const id = fact.stream.name
    const index = indexById.get(id) ?? -1
    const template = spec.streamTemplates[index]
    if (!template) throw new Error(`the facts name a stream template "${id}" the spec doesn't have`)
    const written = templateAsStream(template, template.id)
    const dynamicTemplate = template.schemaFrom !== undefined || schemaDriftOf(written) === 'evolve'
    return {
      fact,
      written,
      at: ['streamTemplates', index],
      where: `streamTemplates.${template.id}`,
      nameField: 'id',
      dynamicTemplate,
    }
  })
}

function tableNameProblems({ fact, at, where, nameField }: CheckedStream) {
  const problems: SpecProblem[] = []
  const table = fact.layout.table.name
  if (looksPlural(table)) {
    problems.push(problem([...at, nameField], `${where}: name the table in the singular, not "${table}"`))
  }
  for (const child of fact.layout.children) {
    if (!looksPlural(child.name)) continue
    const path = [...at, 'schema', 'properties', child.field, 'singular']
    const message = `${where}: child table "${child.name}" is plural; give ${child.field} a singular, e.g. the word for one item`
    problems.push(problem(path, message))
  }
  return problems
}

function primaryKeyProblems({ fact, written, at, where, dynamicTemplate }: CheckedStream) {
  if (dynamicTemplate || written.primaryKey.length > 0 || fact.stream.primaryKey.length > 0) return []
  return [problem([...at, 'primaryKey'], `${where}: needs a primaryKey, the fields that identify a record`)]
}

function schemaDriftProblems({ written, at, where }: CheckedStream) {
  if (written.schemaDrift !== undefined) return []
  return [
    problem(
      [...at, 'schemaDrift'],
      `${where}: set schemaDrift (keep, drop, fail or evolve), so what a sync does with fields the schema doesn't list and values that drift from their type is a choice, not a default`,
    ),
  ]
}

function fullRefreshProblems({ fact, written, at, where }: CheckedStream) {
  if (fact.stream.syncMode === 'incremental' || written.fullRefreshReason !== undefined) return []
  return [
    problem(
      [...at, 'fullRefreshReason'],
      `${where}: every sync reads it in full; add incremental if the API can filter by change, else say why not in fullRefreshReason`,
    ),
  ]
}
