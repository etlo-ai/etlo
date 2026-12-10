# Agent scenarios: the in-app agent on a real model

`bun run agent:scenarios` gives the in-app agent (its instructions, its tools and the connector reference it reads)
scenario prompts and runs them on a real model, with no desktop window. Each scenario serves a fake API on this
machine, and the agent builds, tests or fixes a connector against it. The run then reports which of the
scenario's checks held. The repo's agent tests run a scripted model, so they can't show what this shows: an error a
model can't act on, a fact missing from the reference, or a reference topic that doubles a build.

It is not part of `bun run check`, and no commit runs it. The check runs only the tests of its checks, report and
arguments, on recorded outcomes, and of how it reads a turn, on a scripted model
(`packages/engine/scripts/agent-scenarios/*.test.ts`).

## When to run it

Run it after a change to any of these:

- the agent's instructions (`packages/engine/src/agent/agent.ts`);
- a tool or a tool's description;
- the connector reference (`packages/connector-sdk/src/declarative/reference.ts`);
- the format behind the reference.

Run only the scenarios the change touches with `--only`. Run them all before merging a change to the
instructions.

## What it needs and costs

- **The model.** With `ANTHROPIC_API_KEY` set, the run goes through the engine's API-key path, on the default model,
  and the key is checked by listing models first. Otherwise it runs on the Claude plan that Claude Code is signed
  in with on this machine (`claude`, then `/login`), as the desktop app's sign-in does. That path needs the pinned
  Claude Code build. The run copies it from the installed Etlo app when there is one. Otherwise the engine's own
  downloads fetch it once from downloads.claude.ai (about 360 MB) and check its sha256. It is kept in
  `~/.cache/etlo/agent-scenarios/cli`, or in `$ETLO_AGENT_SCENARIOS_CLI` when that is set. When none of this works,
  the command refuses before the first scenario and says what to do.
- **Time and tokens.** A scenario takes ~20 seconds to 5 minutes (full suite runs 20+ minutes and millions of input
  tokens). On a plan, that comes out of its usage limits. On a key, it is billed.
- **Side effects.** Claude Code keeps each turn's session under `~/.claude/projects/` (named after a temporary
  folder). Nothing else outside the temporary workspaces is written, apart from `--out`.
- **Private network.** The engines run with `allowPrivateNetwork`, so the fake APIs on loopback can answer. A
  connector the model writes may then reach any private or LAN address its `hosts` declare, during its tests and
  syncs, not only the fake API. That is accepted here because the scenario text and the fake APIs are the only
  things steering the model; a scenario never points it at another address.

## Options

- `--only <name…>` runs these scenarios only. `--help` lists them, each with what it is about.
- `--repeat <n>` runs each scenario n times and reports how many runs passed. One run of a model tells little, so
  repeat a scenario before calling a change a fix or a regression.
- `--out <dir>` keeps the results in that folder. Without it they go to a new temporary folder, which the report
  names.

## Reading the report

The run prints one line per scenario:

```
PASS  signed-requests  1/1 checks · 4 calls · 0 saves · 0 tests · 20 s · 125k in, 1.2k out · <dir>/signed-requests.json
      note: the answer may not say that the signature can’t be made: "The connector format lacks HMAC support."
FAIL  csv-export       0/1 checks · 7 calls · 1 save · 1 test · 49 s · 221k in, 2.1k out · <dir>/csv-export.json
      ✗ no connector is left in the project: found payrollo (streams: employee)
```

- **The verdict.** PASS means every check held and every turn ended. With `--repeat`, PASS means every run
  passed, the tally says how many did (`2/3 runs passed`), each measure becomes a range, and each failed check
  line names its run.
- **A failed check.** Each one is listed under its scenario with what the run found instead. `!` marks a turn that
  failed outright: one that ended in an error (a usage limit, a refused sign-in), was stopped, was cut off (the
  model ran out of output, or the turn reached its step limit with a tool call pending; the line names the finish
  reason) or ran past its time, which stops the model.
- **A note.** `note:` marks a remark about the wording of the final answer that didn't hold, with the sentences it
  looked at. A note never fails a run or changes the exit status: read the sentence and judge it yourself.
- **The measures.** Tool calls, saves (`save_connector`, `save_stream`, `save_model`, and `save_dashboard`), connector tests, seconds, and input and
  output tokens. They never fail a run, but they show what a change cost. One example is a build that saves and
  tests twice to add setup steps.
- **The result file.** It holds everything the run recorded:
  - the prompts and every tool call with its input and output;
  - the final answer;
  - each connector's files after the turn and after the setup;
  - the sources and their last sync;
  - each model's SQL, checks, check status, row count, columns and error, and each dashboard's widget errors, broken live values and blocked models;
  - every request the fake API saw, with its status, body and time;
  - the usage per turn and the engine's warnings;
  - each note that showed (`notes`).

  The key from `ANTHROPIC_API_KEY` is masked as `***` in a failed turn's error and in the engine's warnings.
- **Exit status.** The command exits 0 when every run passed, 1 when one failed or the model couldn't be set up,
  and 2 for bad arguments. It also writes the report to `report.txt` in the results folder.

A check that fails because the agent did the wrong thing is a finding about the agent, the reference or a tool,
not about the check. File it (`docs/agents/issue-tracker.md`) and keep the check.

## Adding a scenario

Scenarios live in `packages/engine/scripts/agent-scenarios/scenarios/` (run `--help` to list all registered scenarios).
Each scenario calls `defineScenario({...})` (see `scenario.ts`, `checks.ts`, and `project-checks.ts` for the full type
and check helpers):

- `api`: returns a fresh fake API (`fetch(request, url)`) per run; keep any mutable counter/map inside `api()` so
  `--repeat` starts clean.
- `prompt`: include the API docs in full (the agent cannot read docs served on loopback).
- `checks`: judge the outcome (saved spec, API requests, test result, landed data, or answer facts), never which tools
  ran or in what order. Use `anyOf` when multiple outcomes are valid.
- `notes`: wording observations (`answerNote`) that never fail a run; state checks carry the scenario.

Run a new scenario until its fake API, its setup and its checks are right. A setup that throws costs no tokens:
the run stops before the first turn.
