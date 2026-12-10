# ADR 0034: Filter conditions derive capability from widgets and preserve nulls

Negative dashboard filter conditions (`exclude`, `is_not`, `neq`, `does_not_contain`) intentionally compile to preserve `NULL` rows (`IS NULL OR ...`), per-filter capability is derived from reading widgets, widgets own exemptions (`ignoresFilters`), and linked filters pin stale selections as `(outside filter)`.

- **Not standard SQL 3VL (`<>`, `NOT IN`, `NOT ILIKE`):** silently drops `NULL` rows whenever a viewer excludes a category, shrinking totals without warning.
- **Not always-on Exclude UI or explicit `allowExclude` flags:** rewriting arbitrary SQL around bare `{{id}}` breaks on CTEs/aliases/subqueries, while explicit flags add boilerplate and leave existing `{{id: col}}` dashboards without operators.
- **Not filter-owned target lists or auto-clearing stale linked selections:** filter-owned lists create two-way coupling on widget rename/delete; auto-clearing URL state breaks browser Back and wipes valid filters on transient empty responses.
