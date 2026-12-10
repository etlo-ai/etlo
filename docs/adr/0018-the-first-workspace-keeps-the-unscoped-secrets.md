# The first workspace keeps the unscoped secrets

When an engine serves multiple workspaces from one secret store (keychain or encrypted secrets file), every workspace
prefixes its secret scopes with `<workspaceId>/` except the first workspace passed on the command line, which keeps
unscoped keys. We chose this so existing single-workspace installs (desktop and served) keep finding their secrets
without migrating OS keychain entries or encrypted files, and because source IDs forbid `/` so plain and prefixed
scopes cannot collide.

## Consequences

- The order of `--workspace` flags decides which workspace owns the unscoped secrets; reordering them hands the first
  workspace's secrets to another workspace.
- Scoping the first workspace later requires a stored-secrets migration, not a code-only change.
