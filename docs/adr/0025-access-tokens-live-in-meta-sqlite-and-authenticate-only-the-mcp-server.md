# Access tokens live in meta.sqlite and authenticate only the MCP server

Workspace **access tokens** are hashed opaque bearer tokens stored in the workspace's `meta.sqlite`, used identically
in local and served modes, and accepted only on the **MCP server** route — never on `/api/*`. We chose a workspace
store over Better Auth's `api-key` plugin because local mode runs without Better Auth, so delegating to Better Auth
would split token storage into two implementations and complicate moving a workspace between local and served modes.
Keeping access tokens off the shared HTTP authenticator guarantees an external MCP client can reach only the MCP
server's explicit tool allow-list and never `/api/chat` (the owner's LLM credentials), drafts or undo.

## Considered options

- **Better Auth `api-key` plugin in served mode + a separate local store**: keeps served-mode keys inside Better Auth
  at the cost of two token stores, extra auth migrations and workspace portability friction.
- **Accept access tokens on the shared HTTP authenticator**: allows one token to call `/api/*` REST endpoints, at the
  cost of exposing `/api/chat` and every REST route to outside MCP clients.

## Consequences

- Supersedes Better Auth's `api-key` plugin for workspace MCP tokens (OAuth 2.1 for cloud-originated remote connectors
  remains Better Auth's job later).
- In served mode, tokens check live workspace membership and role on every request, so removing or demoting a member
  immediately revokes or caps their tokens.
- Plain-HTTP access tokens are refused in normal served mode outside loopback and tailnet peers, unless explicitly
  opted into insecure LAN cookies.
