// Recharts: a chart is drawn as SVG, so theme CSS styles a chart slot through its stroke, fill, opacity and text.
export const SLOT_DRAWS: Readonly<Record<string, string>> = {
  widget:
    'A widget’s card on a dashboard; `data-widget` says its type (kpi, line, area, bar, pie, table, pivot, funnel, waterfall, scatter, cohort).',
  'widget-title': 'A widget’s title, at the top of its card.',
  chart: 'The box a chart is drawn in, inside a widget’s card.',
  'chart-line':
    'A line chart’s line for one series (an SVG path: stroke, stroke-width, stroke-dasharray); `data-series` is the series’ place, from 0. A series with a period still running is drawn in up to three paths.',
  'chart-area':
    'An area chart’s area for one series: its fill and its top line, each an SVG path; `data-series` is the series’ place, from 0.',
  'chart-bar':
    'One bar of a bar chart (an SVG path: fill, opacity); `data-series` is its series’ place, from 0. A dense chart draws a series’ bars as one path. A waterfall’s bars are these too, without `data-series`.',
  'chart-slice': 'One slice of a pie chart (an SVG path); `data-series` is its place, from 0.',
  'chart-slice-label': 'The value written on a pie slice, when the widget shows labels.',
  'chart-point':
    'One point of a scatter chart (an SVG group: opacity), holding its dot and hover ring; `data-series` is its series’ place, from 0.',
  'chart-point-dot':
    'The dot of a scatter point (an SVG circle: fill, fill-opacity, stroke); a bubble chart sizes it by a column.',
  'chart-point-label': 'The name written beside a scatter point, when the widget shows labels (SVG text).',
  'chart-axis-title':
    'The title of a scatter chart’s horizontal or vertical axis: the column it plots (SVG text: fill, font).',
  'chart-grid': 'One line of a chart’s grid, behind the marks (an SVG line: stroke).',
  'chart-x-axis':
    'One label along a chart’s horizontal axis (SVG text: fill, font). The axis line itself is not drawn.',
  'chart-y-axis':
    'One label along a chart’s vertical axis, the left or the right one (SVG text). The axis line itself is not drawn.',
  'chart-goal': 'A goal line across a chart (an SVG line: stroke, stroke-dasharray).',
  'chart-goal-label': 'The text of a goal line, when it has one.',
  'chart-legend': 'A chart’s legend under it.',
  'chart-legend-item': 'One series in a chart’s legend; `data-series` is its place, from 0.',
  'chart-legend-swatch': 'The square of a series’ color in a legend item.',
  'chart-tooltip': 'The box that shows a chart’s values under the pointer.',
  'kpi-value': 'A KPI’s number.',
  'kpi-change':
    'A KPI’s change against the period before, as a pill, on the KPI and in a sentence that reads it; `data-tone` is good, bad or flat.',
  'live-value':
    'A value in a text block’s sentence, read from a widget or a filter; `data-live-value` is value, change, no-value or broken. A change inside it is a `kpi-change` pill.',
  'kpi-comparison': 'What a KPI is compared with, beside its change.',
  'kpi-goal': 'A KPI’s bar towards its goal, and how far along it is.',
  'kpi-sparkline': 'A KPI’s trend line under its number (an SVG path).',
  'app-header': 'The bar along the top of a page.',
  backdrop: 'The layer behind the window a theme’s backdrop is drawn in.',
  'theme-editor': 'The theme editor’s panel.',
  'data-grid': 'A table of rows: a source’s data, a query’s result, a table widget.',
}
