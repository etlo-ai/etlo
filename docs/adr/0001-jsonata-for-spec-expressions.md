# JSONata for every computed value in a connector spec

A connector spec computes values in many places (request parameters, headers, bodies, hosts, auth, computed fields,
record filters, page cursors and conditional parameters), and what APIs compute is a long tail of dates, fallbacks,
string and list operations, casts and conditionals. Every template is therefore one JSONata expression inside `{{ }}`,
with no I/O and capped in steps and time, because a handful of named mechanisms would miss the tail while existing
`{{ config.key }}` placeholders are already valid JSONata. The community's connectors are written in it, which makes
it costly to change.

## Considered options

- **CEL**: non-Turing-complete by design with the strongest safety story, but weak on date formatting and strings,
  which are most of what specs compute.
- **Our own grammar**: we would own every edge case and every gap the agent runs into.
- **A named mechanism per kind** (date format, fallback, concat, …): six to ten mechanisms that would still miss
  the tail.
