import type { ColumnType } from '../connector.ts'
import { durationMs } from '../duration.ts'
import { columnTypes } from '../json-schema.ts'
import { columnName } from '../normalize.ts'
import { partitionNames } from './partitions.ts'
import { EXTRA_COLUMN } from './schema-drift.ts'
import {
  MAX_EXPORT_TIMEOUT_MS,
  schemaDriftOf,
  type ConnectorSpec,
  type PageExtractionSpec,
  type StreamSpec,
} from './spec.ts'
import {
  schemaFromMappingTemplates,
  schemaFromSourceTemplates,
  withExtraScopes,
  type SpecPath,
} from './spec-templates.ts'
import {
  loneExpressionProblems,
  problem,
  templateProblems,
  type ConfigFields,
  type SpecProblem,
  type StreamAt,
  type StreamScope,
} from './spec-problems-templates.ts'
import { readProblems } from './spec-problems-requests.ts'
import { hiddenStreamProblems } from './spec-problems-setup.ts'

function missingIncrementalParamProblems(
  incremental: NonNullable<StreamSpec['incremental']>,
  where: string,
  path: SpecPath,
  hasExport: boolean,
): SpecProblem[] {
  const fields = hasExport ? (['endParam'] as const) : (['endParam', 'step', 'start'] as const)
  const problems: SpecProblem[] = []
  for (const field of fields) {
    if (incremental[field] === undefined) continue
    problems.push(
      problem(
        [...path, field],
        `${where}.${field} needs param: the API has to filter by time for windows and bounds to mean anything`,
      ),
    )
  }
  return problems
}

const hasDynamicColumns = (stream: StreamSpec) =>
  stream.schemaFrom !== undefined || schemaDriftOf(stream) === 'evolve'

function cursorFieldProblems(
  stream: StreamSpec,
  cursorField: string,
  columns: Record<string, ColumnType>,
  where: string,
  path: SpecPath,
): SpecProblem[] {
  const type = columns[cursorField]
  if (type === 'TIMESTAMP' || type === 'BIGINT') return []
  if (type === undefined && hasDynamicColumns(stream)) return []
  return [
    problem(
      [...path, 'cursorField'],
      `${where}.cursorField must be an integer or a string with format "date-time"`,
    ),
  ]
}

function incrementalProblems(
  stream: StreamSpec,
  at: StreamAt,
  columns: Record<string, ColumnType>,
): SpecProblem[] {
  const incremental = stream.incremental
  if (!incremental) return []
  const where = `${at.where}: incremental`
  const path = [...at.path, 'incremental']
  const problems: SpecProblem[] = []
  if (stream.fullRefreshReason !== undefined) {
    problems.push(
      problem(
        [...at.path, 'fullRefreshReason'],
        `${at.where}: fullRefreshReason says why a stream without incremental is read in full; this one has incremental, so drop it`,
      ),
    )
  }
  problems.push(...cursorFieldProblems(stream, incremental.cursorField, columns, where, path))
  if (incremental.param === undefined && incremental.in === 'body') {
    problems.push(
      problem(
        [...path, 'in'],
        `${where}.in is "body", but there is no incremental.param to write the cursor to; add param, or leave in out`,
      ),
    )
  }
  if (incremental.param === undefined && stream.script === undefined) {
    problems.push(...missingIncrementalParamProblems(incremental, where, path, stream.export !== undefined))
  }
  if (incremental.step !== undefined && incremental.start === undefined) {
    problems.push(
      problem(
        [...path, 'start'],
        `${where}.step needs start: without it the first sync reads all history in one window, past any result cap`,
      ),
    )
  }
  return problems
}

function schemaPropertiesProblems(stream: StreamSpec, at: StreamAt): SpecProblem[] {
  if (Object.keys(stream.schema.properties).length > 0 || hasDynamicColumns(stream)) return []
  return [
    problem(
      [...at.path, 'schema', 'properties'],
      `${at.where}.schema.properties: needs at least one property`,
    ),
  ]
}

function primaryKeyProblems(
  stream: StreamSpec,
  at: StreamAt,
  columns: Record<string, ColumnType>,
  partitioned: string[],
): SpecProblem[] {
  if (hasDynamicColumns(stream)) return []
  const problems: SpecProblem[] = []
  for (const [i, key] of stream.primaryKey.entries()) {
    if (!(key in columns) && !partitioned.includes(key)) {
      problems.push(
        problem(
          [...at.path, 'primaryKey', i],
          `${at.where}: primary key "${key}" is not in schema.properties`,
        ),
      )
    }
  }
  return problems
}

function mappedFieldProblems(
  stream: StreamSpec,
  at: StreamAt,
  columns: Record<string, ColumnType>,
  partitioned: string[],
): SpecProblem[] {
  const dynamic = hasDynamicColumns(stream)
  const problems: SpecProblem[] = []
  for (const column of Object.keys(stream.fields)) {
    const path = [...at.path, 'fields', column]
    if (partitioned.includes(column)) {
      problems.push(
        problem(
          path,
          `${at.where}: fields.${column} can't be mapped: it's a partition value, filled in for every record`,
        ),
      )
    } else if (!dynamic && !(column in columns)) {
      problems.push(problem(path, `${at.where}: fields.${column} is not in schema.properties`))
    }
  }
  return problems
}

export function streamProblems(
  spec: ConnectorSpec,
  stream: StreamSpec,
  at: StreamAt,
  fields: ConfigFields,
  extraScopes: readonly string[] = [],
): SpecProblem[] {
  const problems: SpecProblem[] = []
  const columns = columnTypes(stream.schema)
  const partitioned = partitionNames(spec, stream)
  problems.push(...schemaPropertiesProblems(stream, at))
  problems.push(...schemaFromProblems(spec, stream, at, fields, extraScopes))
  problems.push(...primaryKeyProblems(stream, at, columns, partitioned))
  problems.push(...mappedFieldProblems(stream, at, columns, partitioned))
  problems.push(...computedProblems(stream, at, columns, partitioned))
  problems.push(...extraColumnProblems(stream, at, columns, partitioned))
  if (stream.incremental && stream.primaryKey.length === 0) {
    problems.push(
      problem(
        [...at.path, 'primaryKey'],
        `${at.where}: incremental streams need a primaryKey to update records in place`,
      ),
    )
  }
  if (stream.page) problems.push(...pageProblems(spec, stream, stream.page, at))
  else if (stream.incremental) problems.push(...incrementalProblems(stream, at, columns))
  problems.push(...readProblems(stream, at, partitioned))
  problems.push(...requiredProblems(spec, stream, at, columns, partitioned))
  problems.push(...fileProblems(spec, stream, at))
  problems.push(...exportProblems(spec, stream, at))
  return problems
}

function schemaFromSourceProblems(spec: ConnectorSpec, stream: StreamSpec, at: StreamAt): SpecProblem[] {
  const schemaFrom = stream.schemaFrom
  if (!schemaFrom) return []
  const base = [...at.path, 'schemaFrom']
  const { where } = at
  const problems: SpecProblem[] = []
  const hasStream = schemaFrom.stream !== undefined
  const hasFrom = schemaFrom.from !== undefined
  if (!hasStream && !hasFrom) {
    problems.push(
      problem(
        base,
        `${where}: schemaFrom needs stream (a hidden metadata stream) or from (a config expression)`,
      ),
    )
    return problems
  }
  if (hasStream && hasFrom) {
    problems.push(problem(base, `${where}: schemaFrom takes stream or from, not both`))
    return problems
  }
  if (schemaFrom.stream !== undefined) {
    problems.push(
      ...hiddenStreamProblems(spec, schemaFrom.stream, [...base, 'stream'], `${where}: schemaFrom.stream`),
    )
  }
  if (schemaFrom.from !== undefined) {
    problems.push(...loneExpressionProblems([...base, 'from'], `${where}: schemaFrom.from`, schemaFrom.from))
    if (schemaFrom.partition !== undefined) {
      problems.push(
        problem(
          [...base, 'partition'],
          `${where}: schemaFrom.partition only applies with schemaFrom.stream; remove partition`,
        ),
      )
    }
  }
  return problems
}

function schemaFromMappingScope(spec: ConnectorSpec, stream: StreamSpec): StreamScope {
  const metadataName = stream.schemaFrom?.stream
  if (!metadataName) return null
  const metadata = spec.streams.find((candidate) => candidate.name === metadataName)
  if (!metadata) return null
  return {
    stream: metadata.name,
    names: partitionNames(spec, metadata),
    incremental: false,
    dynamicSchema: false,
    hasExport: metadata.export !== undefined,
  }
}

function schemaFromProblems(
  spec: ConnectorSpec,
  stream: StreamSpec,
  at: StreamAt,
  fields: ConfigFields,
  extraScopes: readonly string[] = [],
): SpecProblem[] {
  const schemaFrom = stream.schemaFrom
  if (!schemaFrom) return []
  const base = [...at.path, 'schemaFrom']
  const { where } = at
  if (spec.transport !== 'http') {
    return [
      problem(
        base,
        `${where}: schemaFrom discovers columns over HTTP, so only a connector with transport "http" has it; remove schemaFrom`,
      ),
    ]
  }
  if (stream.hidden) {
    return [
      problem(
        base,
        `${where}: a hidden stream isn't landed into a table, so it has no schemaFrom; remove schemaFrom`,
      ),
    ]
  }
  const problems = schemaFromSourceProblems(spec, stream, at)
  for (const template of withExtraScopes(schemaFromSourceTemplates(stream, at.path), extraScopes)) {
    problems.push(...templateProblems(template, fields, null))
  }
  const scope = schemaFromMappingScope(spec, stream)
  for (const template of withExtraScopes(schemaFromMappingTemplates(stream, at.path), extraScopes)) {
    problems.push(...templateProblems(template, fields, scope))
  }
  return problems
}

function fileProblems(spec: ConnectorSpec, stream: StreamSpec, at: StreamAt): SpecProblem[] {
  if (!stream.file) return []
  const { where } = at
  const refuse = (field: string, message: string) => problem([...at.path, field], `${where}: ${message}`)
  if (spec.transport !== 'http') {
    return [
      refuse(
        'file',
        'a file is downloaded over HTTP, so only a connector with transport "http" reads one; remove file',
      ),
    ]
  }
  const problems: SpecProblem[] = []
  const lineRecords = "a file's lines are its records, so it has no"
  if (stream.records !== '') {
    problems.push(refuse('records', `${lineRecords} records; read a field inside a line with a fields path`))
  }
  if (stream.columnar) problems.push(refuse('columnar', `${lineRecords} columnar; remove columnar`))
  if (stream.single) problems.push(refuse('single', `${lineRecords} single; remove single`))
  if (stream.pagination.type !== 'none') {
    problems.push(
      refuse('pagination', 'a file is read to its end, so it has no pages to ask for; remove pagination'),
    )
  }
  problems.push(...fileOptionProblems(stream.file, at))
  return problems
}

function exportProblems(spec: ConnectorSpec, stream: StreamSpec, at: StreamAt): SpecProblem[] {
  const exp = stream.export
  if (!exp) return []
  const base = [...at.path, 'export']
  if (spec.transport !== 'http') {
    return [
      problem(
        base,
        `${at.where}: an export job runs over HTTP, so only a connector with transport "http" has it; remove export`,
      ),
    ]
  }
  const problems = [
    ...exportTimeoutProblems(exp, at, base),
    ...exportStepProblems(exp, at, base),
    ...exportIncrementalProblems(stream, at),
  ]
  if (stream.tombstones !== undefined) {
    problems.push(
      problem(
        [...at.path, 'tombstones'],
        `${at.where}: an export stream does not support a separate tombstone query; remove tombstones`,
      ),
    )
  }
  return problems
}

function exportTimeoutProblems(
  exp: NonNullable<StreamSpec['export']>,
  at: StreamAt,
  base: SpecPath,
): SpecProblem[] {
  if ((durationMs(exp.timeout) ?? 0) <= MAX_EXPORT_TIMEOUT_MS) return []
  return [problem([...base, 'timeout'], `${at.where}: export.timeout cannot exceed PT2H; lower timeout`)]
}

function exportStepProblems(
  exp: NonNullable<StreamSpec['export']>,
  at: StreamAt,
  base: SpecPath,
): SpecProblem[] {
  const problems: SpecProblem[] = []
  for (const step of ['create', 'poll'] as const) {
    if (exp[step].body && exp[step].method === 'GET') {
      problems.push(
        problem([...base, step, 'method'], `${at.where}: export.${step}: a body needs method "POST"`),
      )
    }
  }
  return problems
}

function exportIncrementalProblems(stream: StreamSpec, at: StreamAt): SpecProblem[] {
  if (stream.path !== undefined || !stream.incremental) return []
  const problems: SpecProblem[] = []
  for (const field of ['param', 'endParam'] as const) {
    if (stream.incremental[field] === undefined) continue
    problems.push(
      problem(
        [...at.path, 'incremental', field],
        `${at.where}: incremental.${field} needs a stream path; read window.start, window.end or cursor in export.create instead`,
      ),
    )
  }
  return problems
}

function fileOptionProblems(file: NonNullable<StreamSpec['file']>, at: StreamAt): SpecProblem[] {
  const { where } = at
  const problems: SpecProblem[] = []
  if (file.url !== undefined && file.urls !== undefined) {
    problems.push(
      problem([...at.path, 'file', 'urls'], `${where}: file takes url or urls, not both; remove one`),
    )
  }
  if (file.urls !== undefined) {
    problems.push(...loneExpressionProblems([...at.path, 'file', 'urls'], `${where}: file.urls`, file.urls))
  }
  if (file.format === 'csv' && file.skipHeader && file.headers === true) {
    problems.push(
      problem(
        [...at.path, 'file', 'skipHeader'],
        `${where}: file.skipHeader skips a header row only when file.headers lists the replacement column names; ` +
          'pass an array for file.headers, or remove skipHeader',
      ),
    )
  }
  return problems
}

function requiredProblems(
  spec: ConnectorSpec,
  stream: StreamSpec,
  at: StreamAt,
  columns: Record<string, ColumnType>,
  partitioned: string[],
): SpecProblem[] {
  const required = stream.required
  if (!required) return []
  const { where } = at
  if (spec.transport !== 'browser') {
    const message = `${where}: required is for a scraper's streams, so only a connector with transport "browser" has it`
    return [problem([...at.path, 'required'], message)]
  }
  return required.flatMap((column, i) => {
    const path = [...at.path, 'required', i]
    if (stream.primaryKey.includes(column)) {
      return [problem(path, `${where}: "${column}" is in the primaryKey, which every record needs already`)]
    }
    if (column in columns || partitioned.includes(column)) return []
    return [problem(path, `${where}: required column "${column}" is not in schema.properties`)]
  })
}

function pageRecordsConflict(stream: StreamSpec): 'records' | 'columnar' | 'single' | undefined {
  if (stream.records !== '') return 'records'
  if (stream.columnar) return 'columnar'
  if (stream.single) return 'single'
  return undefined
}

function pagePaginationProblem(stream: StreamSpec, page: PageExtractionSpec, at: StreamAt): SpecProblem[] {
  const paging = stream.pagination.type
  if (paging === 'none') return []
  if (
    page.next === undefined &&
    (paging === 'page' || (page.jsonScript !== undefined && (paging === 'cursor' || paging === 'next_url')))
  ) {
    return []
  }
  const message =
    paging === 'page'
      ? 'pages by page.next or by a page number, not both; remove one'
      : `pages by page.next or pagination "page", not "${paging}"`
  return [problem([...at.path, 'pagination'], `${at.where}: ${message}`)]
}

function pageProblems(
  spec: ConnectorSpec,
  stream: StreamSpec,
  page: PageExtractionSpec,
  at: StreamAt,
): SpecProblem[] {
  const { where } = at
  if (spec.transport !== 'browser') {
    const message = `${where}: page reads a website's pages, so only a connector with transport "browser" has it`
    return [problem([...at.path, 'page'], message)]
  }
  const problems: SpecProblem[] = []
  const refuse = (field: string, message: string) =>
    problems.push(problem([...at.path, field], `${where}: ${message}`))
  if (stream.incremental) {
    refuse(
      'incremental',
      'a stream read from the page is read in full each sync and merged on its primaryKey; remove incremental',
    )
  }
  if (stream.method !== 'GET') refuse('method', 'a page is opened, never posted to; remove method and body')
  if (page.jsonScript === undefined) {
    const conflict = pageRecordsConflict(stream)
    if (conflict) refuse(conflict, `page.items picks the records of a page; remove ${conflict}`)
  } else if (stream.columnar) {
    refuse('columnar', 'page.jsonScript does not support columnar; remove columnar')
  }
  problems.push(...pagePaginationProblem(stream, page, at))
  return problems
}

function extraColumnProblems(
  stream: StreamSpec,
  at: StreamAt,
  columns: Record<string, ColumnType>,
  partitioned: string[],
): SpecProblem[] {
  if (schemaDriftOf(stream) !== 'keep') return []
  const taken = [...Object.keys(columns), ...partitioned].some((name) => columnName(name) === EXTRA_COLUMN)
  if (!taken) return []
  const message =
    `${at.where}: keep stores what doesn't fit the schema in the column "${EXTRA_COLUMN}", which the stream already ` +
    'has; rename that column (with fields), or set schemaDrift to drop or fail'
  return [problem([...at.path, 'schemaDrift'], message)]
}

function computedProblems(
  stream: StreamSpec,
  at: StreamAt,
  columns: Record<string, ColumnType>,
  partitioned: string[],
): SpecProblem[] {
  const { where } = at
  const dynamic = hasDynamicColumns(stream)
  const problems: SpecProblem[] = []
  for (const column of Object.keys(stream.computed)) {
    const path = [...at.path, 'computed', column]
    if (partitioned.includes(column)) {
      problems.push(
        problem(path, `${where}: computed.${column} is a partition value, filled in for every record`),
      )
    } else if (!dynamic && !(column in columns)) {
      problems.push(problem(path, `${where}: computed.${column} is not in schema.properties`))
    } else if (column in stream.fields) {
      problems.push(
        problem(path, `${where}: "${column}" is mapped by fields too; set it in fields or computed`),
      )
    }
  }
  if (stream.filter !== undefined) {
    problems.push(...loneExpressionProblems([...at.path, 'filter'], `${where}: filter`, stream.filter))
  }
  return problems
}
