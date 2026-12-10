---
name: launch-app
description: Launch Etlo from a worktree (headless proof, browser tab, or Electron), with mock agent, fake provider sign-ins, or auth. Use when asked to open, run, or screenshot the app.
disable-model-invocation: true
---

# Launching Etlo

Pick the mode:
- **Self-check / code-review proof / chat screenshots:** `bun run proof` (auto-starts a warm headless daemon; ~1.2 s/run; auto-collects console/page/HTTP/CSP errors and DOM layout audits on `snap()`).
- **User wants to open or click around:** `dev:isolated --electron`, or T3 `preview_open` on a deep link.
- **Changes under `apps/desktop/electron/` or sidecar/browser-host lifecycle:** must verify in Electron (`dev:isolated --electron`).

## Fast headless proof (`bun run proof`)

- One-liners: `proof inspect "<url>"`, `proof snapshot "<url>"`, `proof snap "<url>" [--selector '[role="dialog"]' --expand-scroll] [--light|--dark]`, `proof specimen`, `proof patterns "<url>"`, `proof run [targets...] [--built]`, `proof walk [path] [--built]`. Pass `--fresh` to bypass the warm daemon; `proof up <flags>` / `proof down` for manual control.
- Inline multi-step (1 turn, no scratch file):
  ```bash
  bun run --cwd <worktree> proof - <<'EOF'
  await goto('/?view=data') // must call goto() first
  await snap('Data view')
  assertNoErrors()
  EOF
  ```
  In-scope helpers: `page` (1.5 s timeout), `goto`, `settled`, `go`, `openSettings`, `inspect`, `snapshot`, `act`, `query`, `checkPattern`, `auditPatterns`, `uiSdkReport`, `audit`, `snap`, `gridlines`, `errors` (`{ console, page, http, csp }`), `assertNoErrors`, `api`, `mockApi`, `newPage`.
- Deep links: `/?dashboard=<id>[&widget=<id>]`, `/?view=data|connectors|community|history|chat`, `/?table=<name>`, `/?settings=general|agent|members|mcp-server|appearance|engine|about`, `/?specimen`.

## Interactive browser or Electron (`dev:isolated`)

Flag rules: `--mock-agent` and `--fake-sign-ins` combine; `--auth` combines with neither; `--electron` combines with none of the three. Add `--private-network` for loopback/Postgres hosts in browser mode (pair with `--auth` when the source has a password so credentials stay out of the keychain).

- `--mock-agent`: scripted agent (`packages/engine/scripts/scripted-agent.ts`), no API key.
- `--fake-sign-ins`: `ETLO_DEV.fakeSignIns` holds a stage dir per provider. Finish a started sign-in with `cp <stage>/plan.json <stage>/finish`. Reset a finished sign-in: delete `<stage>/finish` and write `{"loggedIn": false}` to Claude's `status.json` or delete `.etlo-dev/sign-ins/data/codex/auth.json`. Return to API key: `POST <engine>/api/settings` with `{"runsOn": "apiKey"}`.
- `--auth`: `ETLO_DEV.signIn` has owner credentials; invite other roles via `POST <engine>/api/invitations` (`{email, role}`) then open `<web>/?invitation=<id>` signed out.

Steps:
1. Run `bun run --cwd <worktree> dev:isolated <flags>` in the background and wait for the `ETLO_DEV` JSON line (`{"web", "engine", ...}` or `{"electron", ...}`).
2. For browser mode with `preview_*`, resize to `1600×1000` (`mode: 'freeform'`) — the dashboard Edit button disables below `1436px` with the sidebar open.
3. Setup state via `<engine>/api/*` with `authorization: Bearer dev` (works with `--auth` too).
4. Stop the background process and close any opened preview tab when done.

Workspaces: browser uses `.etlo` (+ `.etlo-dev`); Electron uses `.etlo-electron` (separate encrypted warehouse — don't mix). Leave `bun run dev` and `bun run prod` to the user.

## Remote engine in Electron

Build UI (`bun run --cwd <worktree>/apps/desktop build`), start engine with `ETLO_PLAIN_WAREHOUSE=1 bun <worktree>/packages/engine/src/startup/main.ts --workspace <dir> --port <port> --token dev --ui <worktree>/apps/desktop/dist --auth --auth-insecure-cookies --origin http://127.0.0.1:<port> --secrets-key-file <dir>/secrets.key`, seed owner via `POST /api/setup`, and connect in Electron Settings → Engine (start Electron with `--remote-debugging-port=<p>` to inspect the remote page).
