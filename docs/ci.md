# Continuous Integration & PR Workflow

All changes target `main` through pull requests. Local hooks (`.githooks/`) keep inner-loop feedback fast, while GitHub Actions provides hermetic enforcement for every PR (including external open-source contributions that do not run local hooks).

## Workflows

### 1. PR & `main` CI (`.github/workflows/ci.yml`)

Runs with minimal `contents: read` / `pull-requests: read` permissions and **zero secrets** (safe for untrusted fork PRs) on every pull request targeting `main` and every push to `main`.

On `push` to `main`, every job runs unconditionally. On pull requests, heavy jobs (`Postgres live suite`, `Electron build & conformance`, `Docker build`) are path-filtered to relevant changes and gated on `Static checks` passing first so lint/type errors never burn macOS (10× billing multiplier while private) or Docker minutes.

| Job | Runner | Runs on PRs when | What it verifies |
|---|---|---|---|
| **Static checks** | `ubuntu-latest` | Always | `bun run check:static` (frozen lockfile install, TS 7 typecheck, `oxlint` + `tsgolint` + custom plugin rules, `oxfmt --check`, `knip`) |
| **Unit & integration tests** | `ubuntu-latest` | Any non-doc change | `bun run test` (unit, DuckDB integration, security refusal, and UI tests) plus `bun run test:budgets` (subprocess resource-budget probes) |
| **Seeded DST (Tier 1)** | `ubuntu-latest` | Sync, DB, model, connector, or DST changes (after Static passes) | `bun run test:dst` (deterministic adversarial sync/crash simulation) |
| **Mutation gate** | `ubuntu-latest` | PRs touching `auth/`, `http/`, `mcp/`, `sync/`, `connector-sdk/`, or `tooling/mutate/` (after Static passes) | `bun run mutate --changed` (zero-tolerance on critical security/durability mutants + monotonic baseline ratchet) |
| **Postgres live suite** | `ubuntu-latest` | Postgres, dial/TLS, tunnel, lockfile, or CI changes (after Static passes) | `bun run test:postgres` against real Postgres 14 & 19 Docker containers (`packages/engine/src/testing/postgres/`) |
| **Electron build & conformance** | `macos-15` | Electron, desktop shared/conformance, browser host, theme, lockfile, or CI changes (after Static passes) | `bun apps/desktop/scripts/build-electron.ts` and `bun run test:electron` against a real Electron binary |
| **Docker build** | `ubuntu-latest` | `deploy/`, `packages/`, `apps/desktop/`, patches, lockfile, or CI changes (after Static passes) | Full self-hosted image build from `deploy/Dockerfile` with GitHub Actions Buildx caching |

All jobs cache `~/.bun/install/cache` (and `~/Library/Caches/electron` on macOS) keyed on `bun.lock`.

### 2. Nightly Verification (`.github/workflows/nightly-verify.yml`)

Scheduled daily at `04:00 UTC` on `main` (and runnable via `workflow_dispatch`). Automatically skips scheduled nights when `main` has no new commits since the last green nightly run.

This workflow is for **deep verification** (static + full tests, resource budgets, Postgres live, Electron conformance, Tier-2 30-seed chaotic DST, full security/sync mutation sweep, and optional `agent:scenarios`) — separate from any Canary/Stable release workflow (`release.yml`).

To enable nightly `agent:scenarios` evals on `main`, configure the repository secret `ANTHROPIC_API_KEY` and set the repository variable `ETLO_NIGHTLY_AGENT_SCENARIOS=true`.

## Branch Protection & Open-Source Checklist

One-time settings in GitHub (**Settings → Rules / Branches → `main`**):
1. Require pull requests before merging to `main` (no direct pushes).
2. Require these status checks to pass before merging (GitHub treats path-skipped jobs on PRs as passing):
   - `Static checks`
   - `Unit & integration tests`
   - `Postgres live suite`
   - `Electron build & conformance`
   - `Docker build`
3. When opening the repo to external pull requests as feature/bug requests, flip `PRs as a request surface` in `docs/agents/issue-tracker.md` from `no` to `yes`.
