# Security (domain boundaries)

The in-app agent reads untrusted data (synced records, API responses, web pages). Assume prompt injection into anything its tools allow; enforce hard boundaries in `Engine` and runtime code, never only in prompts or HTTP route handlers.

## Irreducible invariants
- **Engine-owned permissions:** Enforce `assertPermission` on `Engine` methods (not only HTTP routes) so HTTP, MCP, and agent callers share one authorization boundary.
- **Secret redaction:** Secret values never reach logs, errors, UI, or agent/HTTP responses. Pass anything that may contain a secret through `redact` (which masks raw, URL-encoded, JSON-escaped, auth-header, URI user-info password, and `password=` forms).
- **User-only approvals:** Agent tools and project files cannot set file paths, `confirmedHosts`, `acceptedHostKeys`, `_replication`, `scriptHosts`, or `approvedPosts`. All live in the encrypted credentials store and require explicit user confirmation in UI forms.
- **No mode branches in core logic:** Express local vs LAN vs self-hosted differences at named seams (`Authenticator`, `SecretStore`, `ConnectorLauncher`), never scattered `if (served)` checks.
- **Security refusal probes:** Every new HTTP route, permission boundary, or agent tool ships with refusal probes under `packages/engine/src/security/`.

## Explicit non-goals
- The in-app agent executes its allowed tools without per-call user prompts.
- On desktop, a user-confirmed private host is dialed/fetched by hostname without IP blocklist checks.
- A connector subprocess provides crash/memory isolation, not a hostile-code sandbox.
