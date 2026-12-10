import { errorMessage } from '../connector.ts'
import { setPath } from './paths.ts'
import { joinedUrl } from './request-builder.ts'
import { recordsRead, type Columnar, type ConnectorSpec, type StreamSpec } from './spec.ts'
import {
  loneExpressionProblems,
  problem,
  type SpecProblem,
  type StreamAt,
} from './spec-problems-templates.ts'

function paginationBodyTargets(pagination: StreamSpec['pagination']): [field: string, path: string][] {
  if (!('in' in pagination) || pagination.in !== 'body') return []
  const targets: [string, string][] = [['pagination.param', pagination.param]]
  if (pagination.type === 'page' && pagination.sizeParam) {
    targets.push(['pagination.sizeParam', pagination.sizeParam])
  }
  if (pagination.type === 'offset') targets.push(['pagination.limitParam', pagination.limitParam])
  return targets
}

function incrementalBodyTargets(incremental: StreamSpec['incremental']): [field: string, path: string][] {
  if (incremental?.in !== 'body') return []
  const targets: [string, string][] = []
  if (incremental.param !== undefined) targets.push(['incremental.param', incremental.param])
  if (incremental.endParam !== undefined) targets.push(['incremental.endParam', incremental.endParam])
  return targets
}

function bodyTargets(stream: StreamSpec): [field: string, path: string][] {
  return [
    ...paginationBodyTargets(stream.pagination),
    ...incrementalBodyTargets(stream.incremental),
    ...(stream.keyset?.in === 'body' ? ([['keyset.param', stream.keyset.param]] as [string, string][]) : []),
  ]
}

function unexpectedPostsProblems(stream: StreamSpec, at: StreamAt): SpecProblem[] {
  if (!stream.posts || stream.script !== undefined) return []
  const message =
    `${at.where}: posts are the POSTs a scraper's stream sends from a page or a stream script sends, so only a ` +
    'connector with transport "browser" or a stream with a script has them'
  return [problem([...at.path, 'posts'], message)]
}

export function browserPostProblems(spec: ConnectorSpec, stream: StreamSpec, at: StreamAt): SpecProblem[] {
  if (spec.transport !== 'browser') return unexpectedPostsProblems(stream, at)
  if (stream.method !== 'POST' || stream.page || stream.path === undefined) return []
  if (`${spec.baseUrl}${stream.path}`.includes('{{')) return []
  const url = joinedUrl(spec.baseUrl, stream.path)
  if (!URL.canParse(url)) return []
  const sent = new URL(url).pathname
  if (stream.posts?.some((post) => post.path === sent)) return []
  const message =
    `${at.where}: a browser connector sends a POST only once the user approved it for the stream; add ` +
    `{ "path": "${sent}", "reads": "<what it reads>" } to the stream's posts, or read it with GET`
  return [problem([...at.path, 'method'], message)]
}

export function bodyProblems(stream: StreamSpec, at: StreamAt): SpecProblem[] {
  const { where } = at
  const problems: SpecProblem[] = []
  if (stream.body && stream.method === 'GET') {
    problems.push(problem([...at.path, 'method'], `${where}: a body needs method "POST"`))
  }
  for (const [field, target] of bodyTargets(stream)) {
    const path = [...at.path, ...field.split('.')]
    if (!stream.body) {
      problems.push(
        problem(
          path,
          `${where}: ${field} goes in the body (in: "body"), but the stream has no body; add one, e.g. {}`,
        ),
      )
      continue
    }
    try {
      setPath(structuredClone(stream.body), target, 0)
    } catch (error) {
      problems.push(problem(path, `${where}: ${field} "${target}": ${errorMessage(error)}`))
    }
  }
  return problems
}

function isArrayProperty(stream: StreamSpec, field: string) {
  const type = stream.schema.properties[field]?.type
  return Array.isArray(type) ? type.includes('array') : type === 'array'
}

function paginationSourceProblems(pagination: StreamSpec['pagination'], at: StreamAt): SpecProblem[] {
  if (pagination.type !== 'cursor' && pagination.type !== 'next_url') return []
  const template = pagination.type === 'cursor' ? 'token' : 'url'
  const given = [pagination.path, pagination.type === 'cursor' ? pagination.token : pagination.url]
  const count = given.filter((value) => value !== undefined).length
  if (count === 1) return []
  const what = count === 0 ? 'needs' : 'takes'
  const tail = count === 0 ? '' : ', not both'
  const message = `${at.where}: a ${pagination.type} pagination ${what} path or ${template}${tail}`
  return [problem([...at.path, 'pagination'], message)]
}

function recordsProblems(stream: StreamSpec, at: StreamAt): SpecProblem[] {
  const read = recordsRead(stream)
  if (read.kind === 'hook') return recordsHookProblems(stream, read.expression, at)
  if (read.kind === 'columnar') return columnarProblems(stream, read.columnar, at)
  return []
}

function recordsHookProblems(stream: StreamSpec, expression: string, at: StreamAt): SpecProblem[] {
  const { where } = at
  const problems = loneExpressionProblems([...at.path, 'records'], `${where}: records`, expression)
  if (stream.single) {
    const message =
      `${where}: single reads the object at a records path; a records expression gives one object as one ` +
      'record itself, so remove single'
    problems.push(problem([...at.path, 'single'], message))
  }
  if (stream.columnar) {
    const message =
      `${where}: columnar reads the rows a records path points at; a records expression names its values ` +
      'itself, so remove columnar'
    problems.push(problem([...at.path, 'columnar'], message))
  }
  return problems
}

function columnarProblems(stream: StreamSpec, columnar: Columnar, at: StreamAt): SpecProblem[] {
  const path = [...at.path, 'columnar']
  if (stream.single) {
    return [problem(path, `${at.where}: columnar reads a list of rows, and single one object; remove single`)]
  }
  if (columnar.names === undefined && stream.pagination.type !== 'none') {
    const message =
      `${at.where}: columnar without names reads each page's first row as its column names, so a paged stream ` +
      'would drop the first record of every later page; give names as a path to the column names, or read the ' +
      'rows with a records expression'
    return [problem(path, message)]
  }
  return []
}

function keysetProblems(stream: StreamSpec, at: StreamAt): SpecProblem[] {
  if (!stream.keyset) return []
  const { where } = at
  const problems: SpecProblem[] = []
  if (stream.pagination.type === 'none') {
    problems.push(
      problem(
        [...at.path, 'keyset'],
        `${where}: keyset only applies to a paged read; add pagination, or remove keyset`,
      ),
    )
  }
  if (stream.incremental?.order !== undefined) {
    problems.push(
      problem(
        [...at.path, 'incremental', 'order'],
        `${where}: keyset reads sort by keyset.key, not by the cursor, so incremental.order can't hold; remove order`,
      ),
    )
  }
  return problems
}

function lookupProblems(stream: StreamSpec, at: StreamAt, partitioned: string[]): SpecProblem[] {
  const { where } = at
  const dynamic = stream.schemaFrom !== undefined
  const problems: SpecProblem[] = []
  for (const [i, lookup] of stream.lookups.entries()) {
    const label = `${where}: lookups[${i}]`
    const path = [...at.path, 'lookups', i]
    const declared = Object.hasOwn(stream.schema.properties, lookup.field)
    const missingOrWrong = (!dynamic || declared) && !isArrayProperty(stream, lookup.field)
    if (missingOrWrong || partitioned.includes(lookup.field)) {
      problems.push(
        problem(
          [...path, 'field'],
          `${label}.field "${lookup.field}" must be in schema.properties with type "array": the results land in it`,
        ),
      )
    }
    if (lookup.in !== 'body') continue
    try {
      setPath({}, lookup.param, [])
    } catch (error) {
      problems.push(problem([...path, 'param'], `${label}.param "${lookup.param}": ${errorMessage(error)}`))
    }
  }
  return problems
}

export function readProblems(stream: StreamSpec, at: StreamAt, partitioned: string[]): SpecProblem[] {
  const { where } = at
  const problems: SpecProblem[] = []
  if (stream.single && (stream.pagination.type !== 'none' || stream.keyset)) {
    problems.push(
      problem(
        [...at.path, 'single'],
        `${where}: single reads one object per request, so there are no pages; remove pagination and keyset, or remove single`,
      ),
    )
  }
  problems.push(...recordsProblems(stream, at))
  problems.push(...paginationSourceProblems(stream.pagination, at))
  problems.push(...keysetProblems(stream, at))
  problems.push(...lookupProblems(stream, at, partitioned))
  if (stream.tombstones && stream.primaryKey.length === 0) {
    problems.push(
      problem(
        [...at.path, 'tombstones'],
        `${where}: tombstones mark records deleted by key, so the stream needs a primaryKey`,
      ),
    )
  }
  return problems
}
