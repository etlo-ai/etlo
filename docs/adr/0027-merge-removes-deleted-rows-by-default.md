# ADR 0027: Merge removes deleted rows by default

`merge` and `overwrite` physically remove deleted rows by default (`deletes: 'mark'` is opt-in; `append_history` keeps full change history).

- **Why break with traditional ETL soft deletes:** Etlo is AI-native — the in-app agent, external MCP clients, and dashboards query landed tables directly without a mandatory staging layer. Always-on `_deleted = true` fails silently whenever a query omits `where not _deleted` (inflating counts/revenue without error) and accumulates dead rows indefinitely.
- **Not hidden active views:** breaks Etlo's one-table-per-stream model in DuckDB and still retains unpurged dead rows on disk.
- **Caveat:** Legacy workspaces without `deletes` set retain `'mark'` until migrated.
