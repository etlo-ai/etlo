# Declarative dynamic schemas and stream templates stay declarative, widen evolved columns only, and keep evolved nested values as JSON

A declarative connector may discover columns at sync time (**dynamic schema**) and instantiate zero or more streams
at discover time (**stream template**) without JavaScript discovery code. Metadata-driven discovery (`schemaFrom`)
runs inside `discover(ctx, { landed })` using a hidden metadata stream or config, reuses Postgres's `landed` /
`sourceNames` / `onShapeChange: 'read-again'` machinery, merges onto any static `schema.properties`, and exposes
the discovered field list to the stream's request templates and stream scripts. Data-driven discovery
(`schemaDrift: "evolve"`) infers columns on the first non-null value during `read()`, adds columns live in DuckDB,
widens **evolved columns only** in place along a safe lattice (`BIGINT → DOUBLE → VARCHAR`,
`DATE → TIMESTAMP → VARCHAR`, `BOOLEAN → VARCHAR`), and stores evolved nested objects and arrays as `JSON`.

We kept discovery strictly declarative (extending ADR 0015's boundary that stream scripts never decide which
streams or columns exist) so dynamic connectors stay inspectable without executing arbitrary code, remain
publishable to the community, and work on a future cloud runner without a sandbox.

We split type-widening policy between declared and evolved columns because their failure modes differ. For an
explicitly declared column, silent widening destroys downstream SQL guarantees (turning an integer id into
`DOUBLE` or `VARCHAR` breaks joins and arithmetic), so Etlo keeps declared columns strict with misfits in
`_sync_errors`. For a data-inferred column on a spreadsheet, arbitrary CSV or schemaless event stream, row 1 often
looks like an integer while row 5,000 holds text; widening evolved columns in place (including in `append_history`,
without rebuilding history) prevents mass misfits while recording every widening in the sync trace and run
warnings.

We keep evolved nested objects and arrays in `JSON` columns rather than dynamically flattening them or spawning
dynamic child tables because schemaless event APIs carry deeply nested, highly variable payloads that would
otherwise explode DuckDB with unpredictable tables and hundreds of sparse columns.

## Considered options

- **Project-only JavaScript "discover scripts"**: unblocks exotic metadata parsing, but keeps every CRM, report
  builder and spreadsheet connector out of the community and breaks static spec tooling.
- **Metadata-driven discovery only (no `schemaDrift: "evolve"`)**: leaves Google Sheets, arbitrary CSV exports and
  schemaless event APIs trapped inside `_extra` JSON when no metadata endpoint exists.
- **Strict non-widening on evolved columns too**: causes high misfit rates on real CSVs and sheets whenever early
  rows happen to be numeric or ISO dates and later rows contain free text.
- **Dynamic child tables for evolved arrays**: creates unstable table sets that break downstream SQL models and
  blow past column/table limits on schemaless event payloads.

## Consequences

- Standard preset reports remain regular static `streams`, while custom report builders (Facebook Ads, GA4, Google
  Ads, Bing Ads, Google Search Console) compose a **structured list** setting (whose sub-fields may use static
  options or live option streams) with a **stream template**.
- Static validation relaxes `streams.min(1)`, non-empty `schema.properties`, and static `primaryKey`/`cursorField`
  column checks **only** when a stream or connector declares dynamic columns or stream templates; those invariants
  are checked at `discover()` and `test_connector` time instead.
- Community table snapshots (`tables.json`) snapshot static base columns and stream template ids (marking dynamic
  entries) so breaking changes to declared base columns or template ids still require a major version bump.
- Runaway caps guard DuckDB: at most 500 discovered streams per connector and 500 evolved columns per table (excess
  evolved fields route to `_extra` with a warning). Removing a custom report or unticking a discovered stream keeps
  its landed warehouse table; an explicitly selected upstream stream that disappears returns `unavailable` so it
  fails cleanly alone.
