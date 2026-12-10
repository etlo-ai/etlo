# ADR 0025: Access tokens live in meta.sqlite and authenticate only MCP

Hashed opaque bearer tokens (`etlo_mcp_`) live in workspace `meta.sqlite` across both local and served modes and are accepted **only** on `/mcp` — never on `/api/*`.

- **Not Better Auth's `api-key` plugin:** local mode runs without Better Auth, so using it would split token storage into two implementations and break workspace portability between local and served modes (OAuth 2.1 for cloud remote connectors remains Better Auth's job later).
- **Not shared HTTP auth:** guarantees external MCP clients can reach only the read-only MCP allowlist and never `/api/chat` (the owner's LLM keys), drafts, or undo.
