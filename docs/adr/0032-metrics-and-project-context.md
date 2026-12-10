# Metrics live as standalone project files over checked models, derived metrics join aggregated legs with per-leg rows behind, and project context lives in `context.md`

A **metric** is a standalone, git-versioned project file (`metrics/<id>.json`) with a stable id decoupled from its
backing **model**, authored agent-first and read by the in-app agent, the **MCP server** and dashboard **widgets**.
Table-level semantics—`timeColumn`, declared **dimensions** (with optional physical `column` mapping so models with
different column names share a dimension key), `description` and `notes`—live in the model's existing JSON sidecar
(`models/<name>.json`, alongside `checks` and `partitionBy` from ADR 0029). Durable non-metric business knowledge
(fiscal calendar, caveats, acronyms and domain rules) lives in a root-level Markdown file, `context.md` (**project
context**), capped at 8 KB and treated strictly as data that can never override SQL safety, host confirmations or
permissions.

Single-model metrics are defined as plain DuckDB SQL aggregate expressions (with optional `rows` predicate, `timeColumn`
override, `dimensions` subset, `timeMode: "period" | "latest"` for point-in-time snapshots, `defaultGrain`,
`defaultPeriod`, `category`, and `target`), never a constrained aggregation DSL. When `rows` is declared, the compiler
applies it as the base `WHERE` filter before evaluating `sql`, so the metric's value and its **rows behind** can never
drift out of sync while ratio metrics can still aggregate with `FILTER (WHERE ...)` over the full denominator row set.
Cross-model **derived metrics** compose named metrics via a DuckDB expression (acyclic DAG, max depth 4), carrying their
own optional `defaultGrain`, `defaultPeriod`, `category`, and `target`: each leg aggregates independently to the
requested **grain** and **breakdown** before a `FULL OUTER JOIN` in DuckDB, so joins never multiply rows and missing
buckets are never silently dropped. Metric-backed widgets (`"metric"` or `"metrics"`, up to 5) compile through Etlo's
existing filter, timezone, comparison, explore and cache pipeline (inheriting `target` as KPI goal / reference line
unless overridden), and any metric can be opened directly in **explore view** from the Metrics catalog without first
being placed on a dashboard. On a derived metric, **rows behind** opens per leg (one tab per input metric narrowed to
the same point) and **narrowing** applies across every leg on shared dimensions.

We chose standalone metric files over checked SQL models rather than a YAML join-graph semantic layer because
Etlo's local DuckDB warehouse already materializes SQL models guarded by blocking **model checks**. Keeping joins and
grain guarantees in plain SQL models eliminates query-time fan-out machinery, plays to LLM SQL strengths, lets the agent
edit a metric without rebuilding its model or touching its checks, preserves metric ids across model refactors, and
gives single-model and derived metrics one home from day one.

## Considered options

- **Embedding metrics inside `models/<name>.json`**: avoids a `metrics/` directory, but couples metric ids to model
  names, mixes metric edits with model rebuilds/checks, and splits future cross-model derived metrics into a second
  location.
- **A YAML join-graph semantic layer (`explores/*.yml`)**: handles dynamic multi-table joins at query time, but
  duplicates SQL models, requires symmetric-aggregate and fan-out machinery, and imposes a heavy proprietary DSL on
  agents.
- **A structured aggregation DSL (`agg: "sum" | "count_distinct"`)**: simplifies static inspection, but blocks real
  expressions (`FILTER (WHERE ...)`, ratios, quantiles) and adds an unnecessary translation layer over DuckDB SQL.
- **Disabling rows behind on derived metrics (extending ADR 0013's two-row-set rule)**: simpler, but leaves users with
  no drill-down when investigating why a ratio moved; per-leg tabs give full provenance for every input metric.
- **JSON notes array in `project.json` for business context**: keeps fewer root files, but is harder to read, hand-edit
  and diff than plain Markdown in `context.md`.

## Consequences

- Every single-model metric's `sql` and `rows` expressions are validated on save and on model rebuild via DuckDB's SQL
  AST (ADR 0026) and a `LIMIT 0` dry-run against `models.<name>`, refusing non-aggregates, unknown columns and forbidden
  functions (file, URL, system, or SQL-running functions).
- An unreadable or broken `metrics/<id>.json` fails closed as an **unreadable metric** on its own without affecting
  other metrics or dashboards; metrics participate in **readers**, **lineage** (`source → model → metric → widget / live
  value`) and **value changes**.
- `query_metric` (on both the in-app agent and the read-only **MCP server**) returns rows, comparison bounds, compiled
  SQL and the **trust envelope** (unioned across all legs for derived metrics), with self-correcting refusals naming
  valid metrics and shared dimensions.
- Multi-metric widgets (`"metrics"`) reuse the same leg-join compiler as derived metrics and refuse cleanly when the
  requested breakdown is not shared across every leg.
- `context.md` is injected into in-app agent turns, edited via `save_project_context` as a normal git project change,
  and returned as read-only data inside MCP `get_workspace_context` (while keeping MCP server instructions within the
  4,096-character client budget).
