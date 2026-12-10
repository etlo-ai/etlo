# Smoke-testing provider sign-in

The automated tests run the sign-ins on fake CLIs and scripted sessions; nothing in them reaches Anthropic or
OpenAI. Run these steps by hand with a real Claude plan (Pro or above) and a real ChatGPT plan (Plus or above)
before each release that touches provider sign-in or bumps a pin in `packages/engine/src/agent/sign-ins/manifest.ts`.
ADR 0004 says what each step should show.

Use `bun run dev`, the desktop app with the engine as its sidecar: sign-ins are offered on the desktop's own start
only, never on `bun run engine` with `--auth` or on a served engine. The CLIs, Etlo's Codex home and the
CLIs' working folders land in the app's data folder (see `docs/debugging.md`); watch `logs/engine.log` while you
go.

## Claude

1. Open the chat with no agent set up. "Pick an AI to get started" offers three cards, Claude, ChatGPT and API
   key, each with the plans it needs.
2. Pick the Claude card. The download shows its progress, then `cli/claude-code/<version>/.verified` exists. If your
   terminal's Claude Code is already signed in with a plan, the chat is ready without a browser; otherwise the
   browser opens, the chat shows Cancel and the sign-in link, and the chat is ready once you sign in.
3. Settings, Agent shows Claude in use with your email and plan, and a model picker whose list is Claude
   Code's own (its note says so); the first entry is selected. The composer shows the same model's name.
4. Ask: "Make a model of won deals and a bar chart of them by owner." The tool cards, a connector test's progress
   if one runs, streamed text and thinking notes appear as on an API key. The log has no `ANTHROPIC_API_KEY`,
   no MCP token and no line about Claude Code's own tools.
5. History shows one entry for the turn, titled with your message, holding the model and the dashboard. Undo it:
   both are gone together.
6. Ask for something long ("Sync every source and then describe each table"), press Stop while a tool card
   spins. The turn ends; the next message works, and the stopped call reads as interrupted, not as a result.
7. Send a second message in the same thread: it continues the conversation (Claude remembers the first turn).
   Quit and reopen the app, open the thread and send another: it still remembers.
8. Pick a different model in the composer and send a message; the turn runs on it: `select model, input_tokens,
   output_tokens from turns order by ended_at desc limit 3` on `meta.sqlite` names it, with the tokens counted.
   `threads.cli_sign_in` and `cli_session_id` hold the session the thread resumes.

## ChatGPT

Repeat steps 1 to 8 with ChatGPT, with these differences:

- Sign-in always opens the browser once, since Etlo's Codex home is its own: `codex/auth.json` appears
  there after it, and nothing changes in `~/.codex`.
- The model list is Codex's `model/list` for your plan.
- The log may say Codex declined an approval; it must never show a `commandExecution`, `fileChange` or
  `webSearch` item of its own.

## Switching

1. In a thread with a few turns on Claude, switch Settings, Agent to ChatGPT and send a message in the same
   thread: ChatGPT answers knowing the earlier turns (it got them as a transcript).
2. Switch to the API key and send another: the API-key model answers knowing the whole thread.
3. Switch back to Claude: the turn starts a new Claude session from the transcript and carries on.
4. Stop using: Settings, Agent's Stop using goes back to the API key; `claude auth status` in a terminal still
   says you are signed in.

## Sign-in that stops working

1. In a terminal, run `claude auth logout` (it logs out your terminal's Claude Code too), then send a message on
   Claude. The turn ends asking you to sign in again, and the chat switches back to the three cards, without a
   restart. The Claude card runs the login again.
2. For ChatGPT, delete `codex/auth.json` from the app's data folder while the app runs and send a message: the
   same, for ChatGPT.
3. On a plan near its limit, a turn that hits it ends saying when the limit resets and pointing to the API key.

Write down in the release's notes which steps ran, on which plans and platform, and anything that differed.

## The pinned CLIs

Each release of Etlo runs the Claude Code and Codex builds pinned in `PINNED_CLIS`
(`packages/engine/src/agent/sign-ins/manifest.ts`), downloaded when the user picks a sign-in. A release may bump
them; the versions there are the ones the release was tested with.

- **Claude Code** is the version the pinned Claude Agent SDK (`@anthropic-ai/claude-agent-sdk` in
  `packages/engine/package.json`) names as its `claudeCodeVersion`, so the SDK runs the build it was released with.
  Its `oldestUsable` is the same version. Each build is a bare executable from `downloads.claude.ai`, its size and
  SHA-256 from that release's `manifest.json` there, which the SDK's package ships too. The Linux builds are glibc.
- **Codex** is the release whose app-server protocol `codex/cli.ts` speaks (the `app-server-protocol` schema at
  that tag). Each build is a gzipped tar holding one executable, from the `openai/codex` GitHub releases
  (`rust-v<version>`), its size and SHA-256 from the release's asset digests. The Linux builds are musl. Beside it
  comes `codex-code-mode-host` from the same release: the models Codex's catalog marks `code_mode_only` (nearly all
  of them) reach every tool, Etlo's included, through its `exec` tool, which runs the host from the executable's own
  folder, and no thread config switches that off. Its `oldestUsable` is 0.166.0, the oldest version `codex/cli.ts`'s
  protocol and thread config are written for; the releases since, through 0.171.0, only add to it.

A user's app moves to a new pin on its own: a turn on an older version that is still usable starts the pinned one's
download, and once that verifies, the older folders no run holds are deleted. A version below `oldestUsable` is
never run, so raise it when `codex/cli.ts` or the SDK starts relying on something an older build lacks (an older
Codex's folder was verified without the code-mode host it needs).

### Bumping a pin

1. Claude Code: bump the SDK in `packages/engine/package.json` and run `bun install`. Copy the version and each
   platform's `checksum` and `size` from `packages/engine/node_modules/@anthropic-ai/claude-agent-sdk/manifest.json`
   into the manifest, glibc builds only. `manifest.test.ts` fails until the pins match the installed SDK.
2. Codex: read the new tag's `app-server-protocol` schema against what `codex/cli.ts` sends and reads. Take the
   size and digest of each platform's `codex-<target>` and `codex-code-mode-host-<target>` archive from
   `gh api repos/openai/codex/releases/tags/rust-v<version>`.
3. Re-check the tool-result limits in `packages/engine/src/agent/sign-ins/answer.ts` on the new builds:
   - `TOOL_RESULT_TOKENS` (200,000) is how many tokens of one tool result a CLI keeps for the model, passed to
     Claude Code as `MAX_MCP_OUTPUT_TOKENS` and to Codex as `tool_output_token_limit`. By default Claude Code cuts a
     result at 25,000 tokens, saving the rest to a file for a Read tool the agent doesn't have, and Codex at 10,000.
     An API key's tool loop hands the model the whole result, so the value sits above anything Etlo's tools return
     (a large project is about 30,000) and near the models' whole context window, which bounds the API key path too.
   - `TOOL_RESULT_BUDGET` (32,000 characters of compact JSON) is the most one of Etlo's tool results may hold so
     that every sign-in hands it to the model whole. It was measured on Claude Code 2.1.314 and Codex 0.166.0, from
     the source bundled in each binary. Claude Code writes a tool result over 50,000 characters to a file and shows
     the model a 2,000-character preview (an MCP tool's limit, the lower of 100,000 and a 50,000 ceiling), and the
     agent has no tool to open the file. Codex reaches the tools through `exec`, which cuts its output at 10,000
     tokens by default, about 40,000 bytes. The budget is set below both, with room.
4. Run the smoke test above on both plans.
