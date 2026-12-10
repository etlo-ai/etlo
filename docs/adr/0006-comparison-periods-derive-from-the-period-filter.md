# Comparison periods derive from the period filter, to date by rule

A widget compares values against an earlier period through SQL placeholders on the dashboard's date filter (previous
period or year ago), rather than through a dashboard-level compare-with filter or a per-widget full-period toggle.
Running presets compare to date by rule ("this month" on the 17th against the 1st–17th of last month). We chose this
because a comparison belongs to the metric rather than the whole dashboard, one rule is easier for the agent to write
reliably in dashboard SQL than an extra per-widget option, and comparing a partial period against a whole one is the
mistake people make by hand.

## Considered options

- **A dashboard-level compare-with filter**: prevents a YoY KPI and a MoM KPI from sharing one dashboard, and leaves
  the widget's SQL silent about what it compares with.
- **A per-widget `full | to_date` option**: covers the rare full-period case at the cost of an extra field on every KPI
  and a wrong default either way.
