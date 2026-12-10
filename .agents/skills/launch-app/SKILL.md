---
name: launch-app
description: Launch Etlo from a worktree, in the desktop window (Electron) or a browser tab, with a scripted agent, accounts or fake provider sign-ins when the change needs one. Use when asked to open, run or screenshot the app, or to see a change working in it.
disable-model-invocation: true
---

# Launching the app

Pick the mode:

- **You** check your own change, run a code-review Proof, or capture screenshots for chat: **fast headless proof** (`bun run proof`). Runs an entire multi-step Playwright script in one Bun command against system Chrome (~1.2–1.5 s warm, ~5–7 s cold instead of minutes of turn-by-turn MCP clicks), with `1600×1000` Retina viewport, instant animations, 1.5 s fail-fast timeouts + live diagnostics, auto-collected console/page/HTTP errors, an automatic 1 ms DOM/layout audit (`occluded-control`, `hard-clipped-control`, `text-clipped-no-ellipsis`, `sibling-overlap`, `horizontal-overflow`) on every `snap()`, and full-resolution cropped/full-scroll PNGs.
- **The user** asks to open, run or click around in the app: the desktop window (`dev:isolated --electron`), or T3 `preview_open` to a deep-link URL (`/?view=data`, `/?dashboard=sales`, `/?settings=agent`).
- **A change under `apps/desktop/electron/`**, or in how the window runs the engine (the sidecar, the browser host,
  syncs started from the window): Electron, whoever looks. It is done once it has run there.

## Fast headless proofing (`bun run proof`)

Prefer this over `preview_*` whenever the user is not driving the tab:

1. **Auto-warmed daemon** (first `bun run proof` call auto-starts a detached warm daemon with a 10 min idle exit so follow-up runs finish in ~1.2 s without manual setup):
   - Manual control if needed: `bun run --cwd <worktree> proof up <flags>` (same flags as `dev:isolated`: `--mock-agent`, `--fake-sign-ins`, `--auth`, `--private-network`) and `bun run --cwd <worktree> proof down`.
   - Pass `--fresh` (or set `ETLO_PROOF_NO_AUTO_DAEMON=1`) to run against a one-shot ephemeral Engine + Chrome (using an ~8 ms APFS clone of `.etlo`) that tears down immediately.
2. **One-liner inspect / snapshot / screenshot** (no script needed):
   - `bun run --cwd <worktree> proof inspect "/?view=data"` — prints compact JSON state & visible controls.
   - `bun run --cwd <worktree> proof snapshot "/?view=data"` — prints the semantic UI SDK component snapshot (`ref`, `component`, `label`, `value`, `items`, `actions`).
   - `bun run --cwd <worktree> proof snap "/?dashboard=sales"` — saves a full-resolution PNG plus its `capture.audit` layout check (`--selector '[role="dialog"]' --expand-scroll` captures a tall dialog cleanly; pass `--light` or `--dark` for color scheme).
   - `bun run --cwd <worktree> proof specimen` — runs all UI SDK `checkPattern()` ARIA/keyboard checks, opens & audits interactive overlays, and captures gridlines on `/?specimen` (exits non-zero on any failure).
   - `bun run --cwd <worktree> proof patterns "/?dashboard=sales"` — auto-discovers live WAI-ARIA widgets on any route, runs `checkPattern()` on each, and reports `@ui-sdk/core` dev kernel warnings/relays/layers with `data-review-loc` source locations.
   - `bun run --cwd <worktree> proof run [targets...] [--built] [--rebuild] [--concurrency N]` — discovers and runs checked-in `*.proof.ts` suites in parallel `BrowserContext`s; `--built` serves the real `VITE_PROOF_BRIDGE=1` production bundle (`vite build`) with live CSP violation detection (`errors.csp`).
   - `bun run --cwd <worktree> proof walk [path] [--steps 60] [--seed 1337] [--no-shrink] [--fail-on-warnings] [--built]` — deterministic UI SDK semantic walker that explores valid component actions across routes, runs layout/CSP/UI-SDK oracles on every step, and delta-debug shrinks any hard failure to a minimal runnable repro script.
3. **Inline multi-step proof (fastest — 1 turn, no scratch file needed):**
   ```bash
   bun run --cwd <worktree> proof - <<'EOF'
   await goto('/?view=data') // MUST call goto() first; deep links: /?view=data, /?dashboard=sales
   await page.getByRole('button', { name: 'Add source' }).click()
   await page.getByRole('dialog').getByRole('button', { name: /Postgres/ }).click()
   await page.getByLabel('Host').fill('db.example.internal')
   await snap('Postgres form', { selector: '[role="dialog"]', expandScroll: true })
   await page.keyboard.press('Escape')
   await go({ kind: 'dashboard', id: 'sales' })
   await snap('Sales dashboard')
   await openSettings('agent')
   await snap('Agent settings', { selector: '[role="dialog"]' })
   assertNoErrors()
   return { tables: (await api.query('show all tables')).rows.length }
   EOF
   ```
   - Also accepts `--stdin` (with flags like `--light`, `--auth`, `--mock-agent`, `--fresh`) or a scratch file using `defineProof` (`bun run --cwd <worktree> proof /abs/path/to/scratch-proof.ts <flags>`).
   - **Cheat sheet:** all context helpers (`page`, `goto`, `settled`, `go`, `openSettings`, `inspect`, `snapshot`, `act`, `query`, `checkPattern`, `auditPatterns`, `uiSdkReport`, `telemetry`, `resetTelemetry`, `freezeClock`, `audit`, `snap`, `gridlines`, `errors`, `clearErrors`, `assertNoErrors`, `api`, `mockApi`, `newPage`) are already in scope; `act([{ ref, action, args }])` drives UI SDK components atomically (including behind closed tabs/sections and `expect` assertions) for fast setup, while Playwright clicks/keys remain best for hit-testing, focus, and visual proof; `checkPattern(selector, pattern)` and `auditPatterns(scope?)` run `@ui-sdk/core/testing` ARIA + keyboard contract checks in the real browser; `uiSdkReport()` reads live `@ui-sdk/core` dev kernel warnings, relays, and layer stack; `page` has a 1.5 s action timeout; `errors` is `{ console, page, http, csp }` (not a function); `snap()` runs `audit()` on the real rendered layout before any `expandScroll` unlock and prints `captures[*].audit.violations` (with `data-review-loc` source locations) + PNG paths in JSON. Wrap risky clicks in `try/catch` so one broken control does not abort remaining checks, then inspect the saved full-resolution PNGs by reading them in parallel in one turn.

**Dev-only deep links & `window.__etlo`:**
- URL params: `/?dashboard=<id>`, `/?dashboard=<id>&widget=<id>`, `/?view=data|connectors|community|history|chat`, `/?table=<name>`, `/?settings=general|agent|members|mcp-server|appearance|engine|about`, `/?specimen` (dev only).
- `window.__etlo`: `go(view)`, `openSettings(section)`, `closeSettings()`, `openSearch()`, `toggleAgent()`, `state()`, `settled()`, `inspect(scope?)`, `snapshot()`, `act(steps)`, `query(options)`, `checkPattern(selector, pattern)`.

## Interactive browser or Electron (`dev:isolated`)

Pick the state the browser tab starts in, by what the change touches. `--mock-agent` and `--fake-sign-ins` combine;
`--auth` combines with neither, and `--electron` with none of the three.

- **The chat, the Agent page or the dashboard editor's agent**: `--mock-agent`. A scripted agent answers, with no
  API key; `packages/engine/scripts/scripted-agent.ts` is what it plays.
- **A Claude or ChatGPT sign-in** (its steps in the chat and in Settings → Agent): `--fake-sign-ins`, the sign-ins
  on the tests' fake CLIs, signed out at every start. `ETLO_DEV` gains `fakeSignIns`, a stage folder per sign-in.
  - A sign-in started in the page waits until its stage holds a file `finish`:
    `cp <stage>/plan.json <stage>/finish` ends it with a plan.
  - A finished sign-in stays signed in until the script starts again, so the next Use skips its steps. To see them
    again sooner, pick Stop using, delete `<stage>/finish` and sign the fake out: write `{"loggedIn": false}` to the
    Claude stage's `status.json`, or delete `.etlo-dev/sign-ins/data/codex/auth.json` for ChatGPT. The other
    sign-in has its own stage and needs neither.
  - A turn on a finished sign-in answers "ok", with `--mock-agent` too: the scripted agent answers only while the
    agent runs on an API key. `.etlo` keeps the sign-in the agent runs on across starts, and a start signs it out,
    so the agent is then not set up. Stop using (`POST <engine>/api/settings` with `{"runsOn": "apiKey"}` and the
    token) puts it back on its API key.
- **Signing in or out, members, invitations, or what a role sees**: `--auth`. `ETLO_DEV` gains `signIn`, the
  owner's email and password, created on the first start. For another role, `POST <engine>/api/invitations` with
  `{email, role}` and the token, then open `<web>/?invitation=<id>` signed out. The page reaches the engine through
  Vite, at its own origin; the `engine` URL still takes the token. Its secrets are a file in `.etlo-dev/auth` where
  the other starts use the keychain, so a credential saved in one (a source's, the agent's key) is missing in the
  other.
- **Anything else**: no flag. The demo workspace, with no agent.

Add `--private-network` to any of these when a source's typed host is on this machine: a database connector's
form, table picker or sync against the Postgres live suite's containers (`docker port etlo-live-postgres-19`), or a
connector against a loopback API. Without it the browser's engine takes public hosts only and refuses `127.0.0.1`
before anything is sent; the window's engine reaches this machine already. Pair it with `--auth` when the source
has a password: the other browser starts save it in the keychain.

1. Start `bun run --cwd <worktree> dev:isolated <flags>` (browser) or `bun run --cwd <worktree> dev:isolated --electron`
   in the background.
2. Wait in the background for its `ETLO_DEV` line (an `until grep` loop that also stops on `rror`). The browser's
   is `{"web": …, "engine": …}` and the state's keys. Electron's is `{"electron": …}`, printed once the window's
   engine listens.
3. Drive the `web` URL with T3 Code's preview tools (`preview_open`, `preview_resize`, `preview_evaluate`, `preview_act`,
   `preview_snapshot`, `t3_preview_close`, loaded via tool search if deferred):
   `preview_open` it (`open: false` for a check of your own), then `preview_resize` it (`mode: 'freeform'`,
   1600 × 1000): a tab opens 1280 px wide, and a dashboard's Edit button is disabled below 1436 px with the sidebar
   open (its tooltip: "Widen the window to edit the dashboard"). Read the page with `preview_evaluate`;
   `preview_snapshot` gives the refs `preview_act` clicks and types by. In a session without these tools, open the
   URL in Chrome.
4. Keep it running for the whole task. Vite reloads the page or window when UI code changes. In the browser the
   engine restarts by itself, on the same port, when its code changes; in Electron, restart the script after an
   engine or `electron/` change.
5. Stop the background process when the task is done, and close the tab with `t3_preview_close`.

The browser's workspace is the worktree's `.etlo`, whatever the state; the flags keep what else they need in
`.etlo-dev`. Electron keeps everything (workspace, secrets, logs in `.etlo-electron/logs`) in `.etlo-electron`.
The two stay apart: the window encrypts its warehouse under its own secrets key, which the browser's engine can't
open. `.etlo` and `.etlo-electron` are seeded with the demo on first start, the browser and Electron can run at once,
and deleting a folder while the script is stopped starts it clean. Leave `bun run dev` (5173, the user's app data)
and `bun run prod` (production UI bundle against the user's app data) to the user.

A state to test (a source, a failed sync) is set up through the engine's API in the browser mode: the token is
`dev`, sent as `authorization: Bearer dev` to the `engine` URL, with `--auth` too. In Electron, set it up through
the window.

## A remote engine in the desktop window

A remote view loads the engine's own page, and neither `dev:isolated` engine serves one. Build the UI
(`bun run --cwd <worktree>/apps/desktop build`), then start an engine with accounts that serves it, on a port and a
workspace of your own: `bun <worktree>/packages/engine/src/startup/main.ts --workspace <dir> --port <port> --token dev
--ui <worktree>/apps/desktop/dist --auth --auth-insecure-cookies --origin http://127.0.0.1:<port> --secrets-key-file
<dir>/secrets.key`, with `ETLO_PLAIN_WAREHOUSE=1`. Give it an owner (`POST /api/setup` with the token and
`{name, email, password}`), type `http://127.0.0.1:<port>` in the window's Settings → Engine, and sign in there.
To read the remote page, start Electron yourself with `--remote-debugging-port=<port of your own>` (as
`runInElectron` in `scripts/dev-isolated.ts` does, with that switch before `.`): each page, the remote one
included, is then a target at `http://127.0.0.1:<port>/json`.
