export const EXPLORING = `Explore:
- Metric widgets derive explore automatically. For new/edited SQL widgets, declare rows (ungrouped SELECT with filters) + sql reading rows (and previous_rows/year_ago_rows for comparison KPIs), plus breakdowns: [{ column }] with {{breakdown}} and series on bar/line/area/scatter charts (omit default breakdown to stay single-series on the dashboard; omit rows on tables and multi-set/waterfall/funnel/cohort).
- For "Why is <point> <value>?": query rows narrowed by breakdown columns, compare to prior period, cite top 2–3 drivers with numbers.`
