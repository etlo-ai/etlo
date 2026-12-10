# Model checks live in a sidecar and gate publishing by same-schema staging

A **model** stays a plain SQL file (`models/<name>.sql`), while model metadata such as **model checks** and incremental
partition config lives in an optional JSON sidecar (`models/<name>.json`). Rebuilds stage new rows in the `models`
schema under a reserved `__stage_` prefix, run blocking checks against the full post-publish view (including untouched
live partitions on incremental rebuilds, so checks still catch cross-partition conflicts), and publish only if every
blocking check passes (via atomic same-schema `ALTER TABLE RENAME` for full rebuilds, or partition replacement for
incremental models); on failure the previous live table stays intact.

We chose a JSON sidecar so model SQL stays plain SQL with no custom comment DSL, and we chose same-schema staging
because DuckDB refuses cross-schema `ALTER TABLE RENAME` while same-schema rename is an atomic metadata swap without
copying rows twice.

## Considered options

- **Inline `-- @check` comments in `models/<name>.sql`**: keeps one file per model, but invents a fragile comment DSL
  for multi-line SQL checks and breaks plain SQL tooling.
- **Stage in a separate `_stage` schema and copy back**: keeps staging isolated by schema, but copies every row twice
  on every full rebuild.
- **Publish first and warn on failure**: simpler, but lets a fan-out join or broken key silently corrupt dashboards.

## Consequences

- `models.__stage_` is a reserved prefix ignored by table listings and dependency tracking and swept on engine startup
  after crashes.
- An unreadable sidecar fails closed as a blocking failure on that model so a JSON typo never silently disables checks.
- Check run outcomes and offending-row samples stay in `meta.sqlite` (masked for secrets), never in git.
