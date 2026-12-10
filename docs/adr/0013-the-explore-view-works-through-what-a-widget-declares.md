# The explore view works through what a widget declares

Because a widget's query is an arbitrary `SELECT`, the engine cannot reliably infer its time column, valid breakdown
dimensions or underlying rows. Explore controls therefore work strictly through what the widget explicitly declares
(grain placeholder, breakdown placeholder + allowed breakdown columns, and widget rows); widgets without those
declarations still open in explore without those controls. We chose explicit declarations because declared controls are
instant, cached, deterministic, usable by viewers without an agent, and built to draw drill-down rows from the same
declared source as the widget's query (validated for source match and point reachability rather than recomputing the
aggregate) — and because the agent authors widgets, declaring costs the user nothing.

## Considered options

- **Parse and rewrite arbitrary widget SQL**: works on existing widgets, but breaks on CTEs, joins and window functions
  and risks silently returning wrong numbers.
- **Have the agent rewrite SQL on each click**: handles any widget, but adds latency and token cost, fails for viewers
  without an agent provider, and can slice the same widget inconsistently across sessions.
- **Build a full metrics layer first**: gives explore controls for free, but blocks explore behind a much larger
  design; widget declarations can later be promoted into metrics.
- **A separate free-form detail query per widget**: more flexible, but nothing keeps the detail rows reconciled with
  the widget's aggregate query.

## Consequences

- Breakdown and narrowing columns are SQL identifiers, not bound parameters, so the engine accepts only columns declared
  on the widget or inspected from its declared rows.
- A widget that computes across multiple row sets declares no single rows source and offers no drill-down rows.
