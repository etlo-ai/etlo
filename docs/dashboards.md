# Dashboards

`dashboards/<id>.json` is a list of `blocks`, read top to bottom. A block is a widget (one SELECT) or a text block
(`{ "id", "type": "text", "markdown" }`). The fields are described in the shape a save takes,
`packages/engine/src/workspace/dashboard-shape.ts`, which is what the agent reads; the ones it leaves undescribed
are below. Widgets are run against their query when they're saved.

Beside the blocks, a dashboard has a `title` (one line, not blank), an optional `description` (a sentence or two
under the title, at most 280 characters), `currency`, `syncColors`, `seriesColors` and `filters`. Setting
`syncColors: true` assigns each series or slice key one consistent color across charts in block order (funnels stay
monochromatic unless pinned); `seriesColors` maps specific series or slice keys to `chart-1` … `chart-5` or a CSS
color across the dashboard (per-widget `columns.<key>.color` overrides it). A save refuses a title, description or
`seriesColors` value that breaks these.

A file is checked when it is read, against the shape a save takes
(`packages/engine/src/workspace/dashboard-shape.ts`). One that fails is an unreadable dashboard: broken JSON, or
any value the shape doesn't hold, such as a widget type, a filter type or a number format this version doesn't
have, a `width` that is none of the sizes, a widget without a `title`, or `null` for a field that is left out
when it has no value (only a filter's `default` may be `null`). It stays in the sidebar under its file name;
opening it names the file and, for a value, the field; the other dashboards work as before, and it can be deleted
there. Keys this version doesn't know are kept on the dashboard and its widgets; a
text block keeps only `id`, `markdown` and `width`.

## Widgets

Types: `kpi`, `bar`, `line`, `area`, `pie`, `table`, `pivot`, `funnel`, `waterfall`, `scatter`, `cohort`. Charts take `x` and `y`.

| Option | Effect |
|---|---|
| `series` | one line, bar or scatter color group per value of a column (long rows, single `y`, up to 12); a pivot's column labels (up to 12); a cohort's period offset (up to 24) |
| `size` | numeric column: bubble area on `scatter`, or starting cohort size on `cohort` (adds a Size column and weights the Average row) |
| `label` | `scatter`: item name column shown in tooltips and beside points when `labels: true` |
| `stacked` | `true` or `"percent"` for bar and area charts |
| `orientation` | bar charts: `vertical` or `horizontal`. Unset, a chart of bars alone (no line, no right axis) turns horizontal when a category label is long (over 10 characters) |
| `curve` | line and area charts: `linear` (the default), `smooth` or `step` |
| `legend` | `bar`, `line`, `area`, `pie` and `scatter`: `bottom` (default), `top`, `right` or `none` |
| `missing` | `line` and `area`: how null points draw — `gap` (default), `connect` across gaps, or `zero` |
| `donut` | `pie`: `true` (default, donut ring with center total) or `false` (full pie) |
| `format`, `decimals`, `compact`, `unit` | how numbers print: number, currency or percent; digits after the point (0–4); always short (`true`) or always in full (`false`); a word after a plain number. Labels on the marks are short unless `compact` is `false`; axis ticks are always short and carry no unit; a KPI's change badge keeps its own precision |
| `columns` | per column: `label`, `color`, the number options above, and `mark`, `axis`, `dashed`, `style` (`heat`, `bar` or `sparkline`), `total` (`sum`, `avg`, `min`, `max`, `count` or `none`) or `rules` |
| `palette` | the widget's colors (`chart-1` … `chart-5`) in every type and both appearances: `default`, `sunset` or `neon` tell series apart; `ocean`, `forest` and `mono` are tonal, for one series or a stack. Any other name is refused. The default palette is the viewer's theme's chart colors; the others keep their hues in every theme and are shifted in lightness to reach 3 to 1 on its card, sunset's and neon's also to stay told apart side by side (`paletteColors` in `packages/theme/src/palettes.ts`, which holds their colors). A column's CSS `color` is drawn as set, in every theme |
| `visible`, `sort`, `pageSize` | tables: the columns shown and their order; the starting sort (viewers re-sort by clicking a header); rows per page, 50 when unset (sorting acts on every row, not the page) |
| `rules` | per numeric table column: a `tone` (good, bad or warning) for values `below`, `above` or between the two; the first rule that matches wins |
| `referenceLines`, `xAxis`, `yAxis` | horizontal goal lines (`{ value, label }`), shaded goal bands (`{ value, to, label }`, `to > value`), and vertical event markers (`{ x, label }`); axis titles (`xAxis.label`, `yAxis.label`, `yAxis.rightLabel`); fixed Y range (`yAxis.min`, `yAxis.max`), kept even where the data passes it |
| `heat`, `totals` | `pivot`: color cells on a scale (default `false`) and show a total row/column (default `true`); `cohort`: heat scale (default `true`, `0..1` for percent) and Average summary row (default `true`); `table`: `totals: true` adds a summary row over numeric columns (each defaults to `sum`, or `none` for percent; override with `columns.<c>.total`) |
| `limit` | keep the top N bars or slices and sum the rest into "Other" |
| `clock` | `"day"` or `"hour"`, so a time-relative result expires |
| `ignoresFilters`, `completePeriodsOnly` | `true` to run on all filter defaults, or a list of filter IDs to fix only those filters to their defaults; `completePeriodsOnly` drops the bucket that is still running, which is otherwise drawn hatched (bars) or dashed (lines) |

A KPI returns `value`, and optionally `previous` for the change (`lowerIsBetter` flips the colors). `goal` (or a
`goal` column, which wins) draws a progress bar towards it under the number: green once reached, or for a
lower-is-better number a ceiling, red only once passed.

A `scatter` shows how two measures move together, and which rows sit apart: one row per point, with a numeric `x`
and one numeric `y` (`select days_to_close, amount, seats, company, segment from deals`). `series` colors the
points by a category, `size` makes it a bubble chart and `label` names each point.

A `cohort` shows retention, or any behavior repeated over periods: one row per cohort and period, with the cohort
in `x`, the period offset (0, 1, 2, …) in `series` and the cell value in one numeric `y`, a share from 0 to 1 by
default (`select cohort_month, month_offset, retained / cohort_size as retention, cohort_size from …`). Leave the
periods a cohort has not reached out of the result and they stay blank.

## Layout

The order of `blocks` is the layout. `width` is `full`, `two_thirds`, `half`, `third` or `quarter`; narrower
blocks share a row until it's full. `height` is `short`, `medium` or `tall`. Defaults by type are in
`packages/engine/src/workspace/dashboard-file.ts`, so most blocks need neither. Below 640px blocks widen and
editing is off.

In the dashboard's edit mode (**Edit** in the header), a block moves by its header and resizes by its right or
bottom edge (or Space, arrows and Shift+arrows from the keyboard). Each move or resize is one step of the draft
that undo takes back; **Done** saves the draft as one commit that can be undone.

## Filters

`filters` are inputs above the blocks. Widget SQL refers to them with placeholders, which compile into
parameterized SQL (`packages/engine/src/dashboards/filters.ts`); values are never put into the SQL text.

```json
"filters": [
  { "id": "period", "label": "Period", "type": "date_range", "default": "last_30_days" },
  { "id": "owner", "label": "Owner", "type": "select", "multiple": true, "options": "select distinct owner from models.deals" }
]
```

```sql
select sum(amount) as value from models.deals
where is_won and {{period: closed_at}} [[and owner in {{owner}}]]
```

| Syntax | Compiles to |
|---|---|
| `{{owner}}` | a bound parameter; after `in`, a list |
| `{{owner: d.owner}}` | a column predicate (`=`, `in`, `not in`, `(none)` blank matching, and `text` / `number` operators); negative conditions preserve `NULL` rows unless `(none)` is excluded or `is_not_empty` is selected |
| `{{period: closed_at}}` | the date range on that column, or `true` for all time |
| `{{period.previous: closed_at}}`, `{{period.year_ago: closed_at}}` | the comparison period (ADR 0006) |
| `{{grain: created_at}}` | the column truncated to the grain filter's value |
| `[[ … ]]` | an optional part, dropped when a filter inside it has no value |

Filter types are `date_range` (presets like `last_30_days`, or `2026-01-01..2026-03-31`, whose end day is
included and either side of which may be left empty), `select` (options from a SELECT or a list), `text`, `number`
and `grain` (`day` to `year`, or `auto`). A filter with no value outside `[[ ]]` uses its default.

When every widget (and any linked filter options query) reading a `select`, `text`, or `number` filter binds a column
(`{{id: col}}`) or metric dimension, the filter unlocks condition controls in the UI: Include/Exclude and `(none)`
blank matching on `select`, and comparison/text operators on `text` and `number` (with optional `defaultOperator`).

A widget whose SQL uses a comparison period gets it back with its result, as days `from` and `to`: `from` is in
the period and `to` is the first day after it. Both are `null` when the range has no comparison period (all time).

A `select` filter's `options` SQL can reference other filters on the same dashboard using the same placeholder syntax
(`select distinct owner from models.deals where true [[and {{region: region}}]]`). Save rejects cycles and validates
linked option queries with both populated and empty parent values. A widget's and linked filter's cache key holds only
the filters it uses. Filter values live in the URL, so a reload shows the same view.
