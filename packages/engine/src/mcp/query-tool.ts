import { z } from 'zod'
import { truncateCells } from '../shared/truncate-cells.ts'
import type { McpServerTool } from './tools.ts'
import { trustOf } from './trust-envelope.ts'

export const MAX_QUERY_ROWS = 100
export const DEFAULT_QUERY_ROWS = 50
export const MAX_CELL_CHARS = 200

const runQueryInput = z.object({
  sql: z.string().describe('One DuckDB SELECT over source tables and models'),
  maxRows: z
    .number()
    .int()
    .min(1)
    .max(MAX_QUERY_ROWS)
    .optional()
    .describe(`How many rows to return, at most ${MAX_QUERY_ROWS}; ${DEFAULT_QUERY_ROWS} unless given`),
})

export const runQueryTool: McpServerTool<typeof runQueryInput> = {
  name: 'run_query',
  description: `Run one read-only DuckDB SELECT over the source tables and models that list_tables lists. Returns up to ${MAX_QUERY_ROWS} rows (${DEFAULT_QUERY_ROWS} by default) with each cell cut to ${MAX_CELL_CHARS} characters, whether more rows exist (truncated), the tables it read, how long it took (durationMs) and its trust envelope: the project timezone, asOf (the oldest last successful sync among the streams it reads) and, when something upstream is stale, failing or has misfits, warnings to state before quoting a number. It refuses anything but a single SELECT, the internal sync schemas, SQL-running functions such as query(), file and system functions, and other catalogs. Prefer query_widget when a dashboard widget already answers the question.`,
  inputSchema: runQueryInput,
  async execute({ sql, maxRows }, { engine, caller: { principal }, signal, now, querySlot }) {
    return querySlot(async () => {
      const started = performance.now()
      const result = await engine.readOnlyQuery(principal, sql, {
        maxRows: maxRows ?? DEFAULT_QUERY_ROWS,
        signal,
      })
      const durationMs = Math.round(performance.now() - started)
      const [upstream, lintWarnings, profile] = await Promise.all([
        engine.queryUpstream(principal, result.reads),
        engine.lintAdHocSql(principal, sql).catch(() => []),
        durationMs >= 500
          ? engine.profileSql(principal, sql, 3_000).catch(() => null)
          : Promise.resolve(null),
      ])
      return {
        columns: result.columns.map((column) => `${column.name} ${column.type}`),
        rows: truncateCells(result.rows, MAX_CELL_CHARS),
        truncated: result.truncated,
        durationMs,
        tables: result.tables,
        trust: await trustOf(engine, principal, upstream, now),
        ...(lintWarnings.length > 0 ? { lintWarnings } : {}),
        ...(profile ? { profile } : {}),
      }
    })
  },
}
