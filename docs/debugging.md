# Debugging the user's app

Where to look when the user reports a problem in the installed app (a stuck sync, a connector the in-app agent
built). Read these before reading engine code: the engine log usually names the cause. Everything here is
read-only; don't write to the app's files while it runs.

## Files

The installed app keeps its data in `~/Library/Application Support/Etlo/` (macOS). Quote the path, it has a
space.

| What | Path under that folder |
| --- | --- |
| Engine log (rotates to `engine.log.1` at 5 MB); its `DuckDB runs with …` line at each start says the memory, threads and syncs at once the engine settled on | `logs/engine.log` |
| Bookkeeping: sync runs, threads, agent turns | `workspace/meta.sqlite` |
| A source's config (which connector, its options, its schedule) | `workspace/sources/<source>.json` |
| A connector's spec, as the in-app agent wrote it | `workspace/connectors/<connector>/connector.json` |
| The config the agent tested the connector with | `workspace/connector-tests/<connector>.json` |
| A provider sign-in's CLI, downloaded when picked (`.verified` once its checksum matched) | `cli/<claude-code or codex>/<version>/` |
| Etlo's own Codex home: `config.toml`, and the ChatGPT sign-in Codex keeps there (never read by Etlo; `codex login status` with `CODEX_HOME` set to it tells) | `codex/` |
| The folder each CLI's agent turns run in, emptied as each turn starts (Claude Code keeps its sessions by this folder's path, under `~/.claude/projects/`) | `cli-turns/<claude or chatgpt>/` |

`bun run engine` uses `.etlo/` in the repo as its workspace and prints its log to the terminal; `logs/` is
written by the desktop app.

The manual smoke test of the Claude and ChatGPT sign-ins is in `docs/provider-sign-in.md`.

Secret values are stored encrypted in `secrets.json.enc`, not in the files above. Anything copied out of a log or
config into code or an error message still goes through `redact`.

## Useful queries on `meta.sqlite`

The app holds the database open, so read it with `sqlite3`; WAL mode lets reads run alongside it. Table and column
definitions live in `packages/engine/src/db/meta-schema.ts` (`table_revisions`, `models`, `widget_cache`, `sync_runs`,
`turns`, `threads`, `source_runtime`, etc.), plus `table-changes-store.ts` (`model_build_state`),
`model-checks-store.ts` (`model_check_runs`), and `stream-records.ts` (`stream_records`) — check those instead of
guessing column names.

- Recent runs of a source: `select started_at, finished_at, status, records, error, notes from sync_runs where
  source_id = '<source>' order by started_at desc limit 10`. A failed or `partial` run's `error` names each
  stream that didn't sync and why (`broken failed: HTTP 404 …; broken_detail skipped (its parent broken
  failed)`); `streams` holds each stream's ending (`status`, `error`, `failure`) and counts as JSON, and
  `peak_memory_bytes` the most memory the connector's process used. The source card's Copy report has the same
  per-stream list, under Streams.
- What a Fix with agent chat started from: the engine writes its first message from the failed stream's entry in
  `streams` and the run's trace (`run_traces`), the requests that stream made last.
- Stall state and paused schedules: `select * from source_runtime`.
- How long each stream has been failing, its last success and whether it is held out of scheduled syncs:
  `select * from stream_records where source_id = '<source>'`. It outlives the runs it was counted from.
- What agent turns cost and how much of their input the prompt cache served: `select ended_at, model,
  input_tokens, cache_read_tokens, cache_write_tokens, output_tokens from turns order by ended_at desc limit 20`.
  `input_tokens` is the whole input, the cache reads and writes included; `cache_read_tokens` and
  `cache_write_tokens` are null where the provider didn't report them (turns from before November 2026, and cache
  writes on the OpenAI and Codex paths). The share cached: `sum(cache_read_tokens) * 1.0 / sum(input_tokens)` over
  the turns where `cache_read_tokens is not null`.
- The in-app agent's conversation: `thread_messages.messages` is one JSON array per thread, often several hundred KB.
  Write it to the scratchpad and read it with a script; don't print it. Its reasoning parts are summaries or empty,
  so the agent's reasons can only be inferred from its text and tool calls.

## Live progress

A running sync's progress is not stored: it goes only to the UI over `GET /api/events` (server-sent events). The
installed app starts its engine with a fresh token each launch, which isn't written anywhere you can read, so
against the installed app, follow `logs/engine.log` and `sync_runs` instead. Against `bun run engine` (port 4317,
token `dev`): `curl -N -H 'authorization: Bearer dev' http://localhost:4317/api/events`.
