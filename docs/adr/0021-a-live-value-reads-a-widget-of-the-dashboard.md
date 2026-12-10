# A live value reads a widget of the dashboard, not a query of its own

Inline data values in dashboard text blocks read the result of a visible widget on the same dashboard (or one of its
filters); text blocks hold no SQL query and trigger no engine query of their own. We chose this so prose always agrees
with the widget beside it, every cited number has visible evidence on the page, and live values reuse existing widget
results and formatters with zero extra query or cache cost.

## Considered options

- **Give text blocks their own SQL query**: lets prose cite arbitrary numbers, but duplicates
  metric SQL and allows text and adjacent KPIs to drift apart silently.
- **One query per inline value**: same drift problem plus a query per number in a paragraph.
- **Hidden feeder widgets**: the first option by another name; refused so every cited widget is visible to the reader.

## Consequences

- A live value inherits its widget's formatting and comparison period rather than declaring its own.
- Deleting a widget is allowed even when text blocks reference it; broken live values are surfaced in the UI rather
  than blocking deletion.
- Because formatting lives in the desktop app, the engine validates and resolves live values as raw values only.
