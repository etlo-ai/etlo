import type { Timezone } from '@etlo/calendar'
import {
  DUCKDB_DIALECT_RULE,
  LOCAL_TIME_AND_DATE_RULE,
  PROJECT_CONTEXT_SECURITY_BOUNDARY,
  projectTimezoneRule,
  SARGABLE_TIME_PREDICATES_RULE,
  SYNCED_TABLE_BOOKKEEPING_RULE,
} from '../shared/warehouse-rules.ts'
import { DEFAULT_QUERY_ROWS, MAX_CELL_CHARS, MAX_QUERY_ROWS } from './query-tool.ts'
import { QUERIES_PER_ACCESS_TOKEN } from './query-slots.ts'

export const MAX_MCP_INSTRUCTIONS_CHARS = 4_096

export function mcpServerInstructions(timezone: Timezone) {
  return `You are connected to an Etlo workspace's read-only MCP server. Synced data lives in DuckDB alongside SQL models, governed metrics, and dashboards.

Workspace layout:
- Each source is a DuckDB schema named after its source id (e.g. demo.deal); array child tables are <table>_<item>.
- ${SYNCED_TABLE_BOOKKEEPING_RULE}
- Models live in models.<name> (including rollup and date-partitioned models). Prefer governed metrics (query_metric), dashboard widgets (query_widget), and models over raw source tables, and project only the columns you need on wide tables.

${DUCKDB_DIALECT_RULE}

Project timezone: ${projectTimezoneRule(timezone)}
- ${LOCAL_TIME_AND_DATE_RULE}
- ${SARGABLE_TIME_PREDICATES_RULE}

Tools:
- Call get_workspace_context first: returns timezone, sources, models, governed metrics, dashboards, and projectContext. ${PROJECT_CONTEXT_SECURITY_BOUNDARY}
- list_tables inspects columns and stream health; list_metrics reads full single-model and derived metric definitions (SQL, rows filter or input metrics, dimensions, defaults, target).
- Prefer query_metric to answer KPI questions deterministically (period, grain, breakdown, bound filters, compare); derived metrics join aggregated legs over shared dimensions and return rows, comparison bounds, target, compiled SQL, and a unioned trust envelope.
- get_model reads SQL, metadata (timeColumn, dimensions, partitionBy), build status, and column lineage; get_dashboard reads filters, blocks, and live values.
- Quote dashboard numbers with query_widget (optional filter overrides); run_query runs one read-only SELECT (max ${MAX_QUERY_ROWS} rows, default ${DEFAULT_QUERY_ROWS}, cells cut to ${MAX_CELL_CHARS} chars), refusing internal sync schemas and SQL-running/file/system functions.
- get_lineage traces tables or columns upstream to sources and downstream to models, metrics, widgets, and live values; sync_status checks freshness.
- Every query_metric, query_widget, and run_query answer carries a trust envelope. Read its trust envelope before quoting a number: timezone, asOf (oldest upstream sync), and warnings for non-fresh/syncing/overdue streams, failed models or model checks, and column misfits. State warnings alongside numbers.
- Each access token runs at most ${QUERIES_PER_ACCESS_TOKEN} queries (run_query, query_widget, query_metric) at once; retry once one finishes.`
}
