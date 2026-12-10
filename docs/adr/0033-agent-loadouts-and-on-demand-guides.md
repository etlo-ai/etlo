# Agent capabilities compose as loadouts with one rule source across modes, and heavy situational instructions load on demand

Etlo's in-app agent, its **dashboard editor** mode, and its read-only **MCP server** assemble their tools and prompts from
composed **capability loadouts** rather than separate hand-maintained lists. Each capability module owns three things
together: its tools, its role and mode gate, and its prompt slice (or on-demand guide entry). Shared warehouse and domain
rules—DuckDB 2.0 dialect, **project timezone** (`local_time`), `_deleted` and `append_history` handling, sargable time
predicates, **metrics**, and **project context**—live in one shared module rendered into every mode that needs them,
while the MCP server stays within its 4,096-character instruction ceiling.

The always-on system prompt keeps only the lean core used on routine analytics, model, metric, and dashboard turns,
tightened to remove prose that restates tool schemas or rules the engine enforces mechanically. Heavy situational
domains—**connector** authoring (~13 KB), **browser transport** / **site inspection** (~2.5 KB), syncing and database
**source** management (~3.5 KB), and **theme** authoring (~2.2 KB)—leave the always-on prompt and load on demand:

- Declarative connector authoring and scraping rules fold into `connector_reference` (`core` and its topics), keeping the
  existing version-token refusal (`formatRefusal`) on `save_connector` and `save_stream` so connector builds pay zero
  extra tool calls while non-connector turns drop ~15 KB of irrelevant context.
- Operational and styling guides (`syncing`, `themes`, and any future situational domain) load through a small
  `read_guide` tool, exposed only when the active loadout includes at least one matching capability, triggered by a
  one-line pointer in the base prompt and backed by self-correcting tool refusals rather than hard gates.

Mechanical enforcement and self-correcting tool feedback carry invariants whenever possible:

- **Hard refusals** reject unambiguous bugs and state the exact fix in the vocabulary of the widget or resource being
  edited (never surfacing SQL-placeholder or `rows` errors on a metric-backed **widget**), so reliability does not
  depend on deeply nested parameter descriptions across different **agent providers**.
- **Mechanical SQL and dashboard lint warnings** (`lintWarnings: [{ code, where, message, fix }]`) run on `save_model`,
  `save_dashboard`, `add_block`, and `update_block` using DuckDB's typed SQL AST (ADR 0026), warehouse catalog metadata,
  and `EXPLAIN (FORMAT JSON)`—catching forgotten `_deleted` filters, UTC `TIMESTAMP` bucketing without `local_time`,
  non-sargable time `WHERE` predicates, `SELECT *` on wide tables, join fan-out, nested-loop joins, `ROW_NUMBER()`
  deduplication, missing `clock` on `now()`, and redundant `filterMap` entries at the exact moment they occur.

## Considered options

- **Keep flat instruction lists in `agent.ts` and trim prose ad hoc:** smaller initial diff, but leaves chat mode, the
  dashboard editor, and the MCP server free to drift whenever a tool or widget capability changes (for example exposing
  metric-backed widgets in the editor without their authoring rules, or duplicating DuckDB/timezone rules across files).
- **Move all dashboard and widget rules behind on-demand guides too:** shrinks the base prompt even further, but adds a
  guaranteed tool round-trip and cache break on the most common turns (building or editing dashboards and charts) where
  those rules are needed immediately.
- **Hard-gate every domain write tool (`sync_source`, `propose_theme`, `site_open`) until its guide is read:** guarantees
  the guide was loaded, but penalizes trivial single-call requests ("sync stripe", "switch to a darker palette") with an
  extra round-trip; reserving hard gating for complex declarative spec saves (`save_connector`, `save_stream`) balances
  safety and latency.
- **Merge `connector_reference` into `read_guide`:** one fewer tool name, but mixes a version-hashed spec contract
  (`format` token required by `save_connector`/`save_stream`) with non-gated operational guides and churns existing
  connector scenarios without improving accuracy.

## Consequences

- Automated tests in `bun run check` enforce loadout parity (every mode exposes no tool without its prompt slice or
  guide trigger, and loads no prompt slice for a tool it cannot call) alongside character-budget ceilings for owner chat,
  dashboard editor, and MCP server instructions.
- Prompt trimming and progressive disclosure are validated empirically—never by guesswork—through `bun run agent:scenarios`
  with `--repeat 3` across both Claude and Codex/OpenAI runners using a three-way ablation (baseline vs tightened loadouts
  + guides vs ultra-minimal prose), tracking pass rate, save retries, tool calls, latency, and input tokens.
- Shared warehouse rules change in one file and propagate automatically to chat, the dashboard editor, and the MCP server
  (subject to the MCP 4,096-character budget test).
- Any new tool or widget capability added to Etlo must join a capability loadout so its permissions, prompt slice, and
  self-correcting refusals stay coupled by construction.
