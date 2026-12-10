# Filter conditions derive capability from widgets and preserve nulls

Dashboard filter conditions (`exclude`, text/number operators, and `(none)` blank matching) run through one shared
predicate compiler across SQL widgets (`{{id: col}}`), governed metric widgets, **explore view**, **rows behind**, and
**linked filter** option queries. The engine derives per-filter condition capability from the widgets reading each
filter—advertising condition controls to the UI only when every widget reading that filter binds a column or metric
dimension—and compiles negative conditions (`exclude`, `is_not`, `neq`, `does_not_contain`) to preserve `NULL` rows
(`IS NULL OR ...`) unless the viewer explicitly excludes `(none)` or picks `is_not_empty`. Widgets own partial filter
exemption via `ignoresFilters: boolean | string[]`, and **linked filters** pin stale selections with `(outside filter)`
instead of mutating the URL.

## Considered options

- **Always show Exclude and operators in the UI**: fails at runtime on widgets written with bare `{{id}}` (such as
  `WHERE region IN {{region}}`), because rewriting arbitrary SQL around a bare placeholder breaks on CTEs, aliases, and
  subqueries (ADR 0013).
- **Require explicit opt-in flags on `DashboardFilter` (e.g. `allowExclude`)**: forces every dashboard and agent turn
  to set boilerplate flags and leaves existing `{{id: col}}` dashboards without condition controls until edited.
- **Standard SQL three-valued logic for negative filters (`<>`, `NOT IN`, `NOT ILIKE`)**: silently drops `NULL` rows
  whenever a viewer excludes a category or text match, making totals appear smaller without warning.
- **Filter-owned widget target lists**: creates two-way coupling between filters and widget IDs, risking
  stale or inverted targeting when widgets are duplicated, renamed, or deleted.
- **Auto-clear stale linked filter selections from the URL**: loses viewer state on temporary parent switches, breaks
  browser Back predictability, and risks wiping valid filters during transient empty option responses.

## Consequences

- `sql-lint` nudges authors and agents from bare `= {{id}}` / `IN {{id}}` toward `{{id: col}}` so SQL widgets
  automatically unlock condition-level filtering.
- Negative conditions keep `NULL` rows by default, while `(none)` on condition-capable select filters and
  `is_empty` / `is_not_empty` on text and number filters make blank-row filtering explicit and one click away.
- Deleting a filter in the dashboard editor prunes its ID from widgets' `ignoresFilters` arrays; save-time validation
  still rejects unknown filter IDs from hand-edited JSON or agent calls.
- Filter values stay JSON-serialized in the URL and HTTP `filters` parameter so structured conditions and literal `null`
  (distinct from `"null"` or `"(none)"`) round-trip losslessly.
