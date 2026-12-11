import type { ReactNode } from 'react'
import { SqlBlock, type ToolPart } from '~/features/chat/tool-line'
import { firstLine } from '~/features/chat/tool-step-text'
import { plural } from '~/lib/format'

type QueryToolPart = Extract<ToolPart, { type: 'tool-run_query' }>

type QueryBatchEntry = { label?: string; sql?: string } | undefined

function queryCountLabel(count: number) {
  return count === 1 ? '1 query' : `${count} queries`
}

function batchDetail(
  queries: readonly QueryBatchEntry[],
  results: readonly { rows: readonly unknown[] }[] | undefined,
  complete: boolean,
) {
  const totalRows = results ? results.reduce((sum, item) => sum + item.rows.length, 0) : null
  return (
    <div className="flex flex-col gap-2">
      {queries.map((item, index) =>
        item?.sql ? <SqlBlock key={item.label ?? index} sql={item.sql} complete={complete} /> : null,
      )}
      {totalRows !== null && (
        <span className="text-muted-foreground">
          {queryCountLabel(queries.length)}, {plural(totalRows, 'row')}
        </span>
      )}
    </div>
  )
}

function singleDetail(
  sql: string,
  output: { rows: readonly unknown[]; truncated: boolean } | undefined,
  complete: boolean,
) {
  return (
    <div className="flex flex-col gap-2">
      <SqlBlock sql={sql} complete={complete} />
      {output && (
        <span className="text-muted-foreground">
          {plural(output.rows.length, 'row')}
          {output.truncated ? ' (truncated)' : ''}
        </span>
      )}
    </div>
  )
}

function batchStep(
  queries: readonly QueryBatchEntry[],
  output: Extract<QueryToolPart, { state: 'output-available' }>['output'] | undefined,
  complete: boolean,
): { title: string; detail: ReactNode } {
  const results = output && 'results' in output ? output.results : undefined
  return {
    title: `Ran ${queryCountLabel(queries.length)}`,
    detail: batchDetail(queries, results, complete),
  }
}

export function buildQueryStep(
  part: QueryToolPart,
  output: Extract<QueryToolPart, { state: 'output-available' }>['output'] | undefined,
): { title: string; detail: ReactNode } {
  const complete = part.state !== 'input-streaming'
  const queries = part.input?.queries
  if (queries && queries.length > 0) return batchStep(queries, output, complete)
  const sql = part.input?.sql
  const singleOut = output && 'rows' in output ? output : undefined
  return {
    title: sql ? `Queried ${firstLine(sql)}` : 'Writing query',
    detail: sql ? singleDetail(sql, singleOut, complete) : undefined,
  }
}
