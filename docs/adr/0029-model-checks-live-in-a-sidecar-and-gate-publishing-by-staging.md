# ADR 0029: Model checks live in a JSON sidecar and stage in-schema

Model metadata/checks live in `models/<name>.json` so `models/<name>.sql` stays plain SQL; rebuilds stage under `models.__stage_*` and atomically swap via same-schema `ALTER TABLE RENAME` only after blocking checks pass.

- **Not `-- @check` SQL comments:** invents a fragile comment DSL for multi-line SQL checks and breaks plain SQL tooling.
- **Not a separate `_stage` schema:** DuckDB refuses cross-schema `ALTER TABLE RENAME`, forcing every full rebuild to copy every row twice.
- **Not publish-and-warn:** lets fan-out joins or broken keys silently corrupt live dashboards. Unreadable sidecars intentionally fail closed.
