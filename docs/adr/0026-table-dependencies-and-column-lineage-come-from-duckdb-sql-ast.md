# Table dependencies and column lineage come from DuckDB's own SQL AST

Table dependencies and column-level lineage are extracted by calling DuckDB's built-in `json_serialize_sql` rather than
a JavaScript SQL parser or regular expressions, keeping the regex tokenizer only as an internal fallback when SQL has a
syntax error or uses dynamic table functions. We chose DuckDB's own parser because DuckDB 2.0 syntax (lambdas,
`EXCLUDE`/`REPLACE`, `FILTER`, custom macros) outpaces third-party JS parsers, `json_serialize_sql` runs safely with
external access disabled and configuration locked, and its AST distinguishes shadowed CTEs from base tables and
preserves star exclusions and expression spans.

## Considered options

- **Extend the regex tokenizer**: synchronous and needs no database connection, but cannot distinguish shadowed CTEs
  from base tables or trace column provenance.
- **Bundle a third-party JS SQL parser**: synchronous, but lags DuckDB syntax and fails on valid DuckDB 2.0 queries.

## Consequences

- Dependency extraction is asynchronous and requires a warehouse connection (with internal tokenizer fallback only when
  parsing fails or dynamic table calls appear).
- Column lineage tracks projection outputs separately from `WHERE`/`JOIN`/`GROUP BY` filter inputs so filter
  bookkeeping columns do not pollute output column ancestry.
