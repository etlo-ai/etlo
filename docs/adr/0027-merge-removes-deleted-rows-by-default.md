# Merge removes deleted rows by default

In `merge` and `overwrite` modes, rows deleted at the source (by logical-replication tombstones or by absence from a
complete snapshot) are removed from the **landed table** by default; `append` mode likewise omits `_deleted` and
discards incoming tombstones (while retaining previously appended rows). In-table soft deletes (`deletes: 'mark'`) are
an explicit per-stream opt-in, while `append_history` remains the mode for full change and delete history.

We broke with the traditional always-on soft-delete default because Etlo is AI-native: the in-app agent, external **MCP
server** clients, dashboards and users query landed tables directly without a mandatory staging layer. Always-on soft
deletes fail silently whenever any query omits `where not _deleted` (inflating counts and revenue without error), break
symmetry with hard-deleting **child tables**, and accumulate dead rows indefinitely.

## Considered options

- **Keep always-on `_deleted = true` and rely on prompt instructions**: matches traditional ETL soft-delete defaults, but cannot
  prevent silent metric inflation by the agent or external MCP clients and leaves dead rows in live tables forever.
- **Hide soft-deleted tables behind clean active views**: hides deleted rows from default reads, but breaks Etlo's
  one-table-per-stream model in DuckDB and still retains unpurged dead rows on disk.

## Consequences

- Default `merge` and `overwrite` tables hold current live rows only, so `select count(*)` is exact across the agent,
  MCP clients, dashboards and table browse views; existing workspaces without `deletes` set keep legacy `'mark'`
  behavior until migrated.
- The per-stream empty-read guard stays in place so a broken API returning zero rows never wipes a table.
- Streams opted into `deletes: 'mark'` cluster on `(_deleted, <date>)` so filtered queries prune dead row groups
  cheaply.
