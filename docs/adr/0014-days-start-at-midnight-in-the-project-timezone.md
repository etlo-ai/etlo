# Days start at midnight in the project timezone, one for everyone, moved in SQL

Every project has one IANA timezone stored in versioned project configuration, defaulting to the host machine's
timezone (falling back to UTC), and every day boundary in models and dashboards starts at midnight there for all
viewers. Timestamps remain stored as naive UTC and are shifted into the project timezone in SQL via DuckDB timezone
helpers rather than by changing database session timezones or shifting in the UI; plain calendar dates are never
shifted. We chose one timezone per project because day boundaries change computed numbers, cached results and
materialized models cannot vary per viewer, and defaulting to UTC on a local-first machine starts nearly every user
with wrong days.

## Considered options

- **A timezone per person**: convenient for travellers, but two people see different numbers for the same widget,
  caches multiply per timezone, and materialized models cannot follow a viewer.
- **A timezone per dashboard**: useful for multi-region teams, but shared models still need one definition of a day;
  per-dashboard overrides remain additive later, whereas per-person timezones would not.
- **Store in local workspace settings instead of versioned project files**: avoids versioning, but a change that shifts
  every metric would have no project history or undo.
- **Default to UTC**: avoids surprises in hosted multi-tenant SaaS where the server does not know the user's location,
  but Etlo runs locally and knows the user's timezone.
- **Store `TIMESTAMPTZ` and set DuckDB session timezone**: requires changing column types across synced tables and
  models, and DuckDB configuration is locked on purpose.
- **Shift timestamps in the UI**: mislabels midnight date buckets a day early west of UTC because the UI cannot
  distinguish a bucket timestamp from an instant.

## Consequences

- Changing the project timezone is a versioned project change that drops cached results and rebuilds models without
  rewriting landed data.
- Only named IANA regions are allowed (never fixed offsets) so DST transitions produce 23- or 25-hour days correctly.
- Viewers in another timezone still see the project's days, with a UI note showing the project timezone.
