# ADR 0018: The first workspace keeps the unscoped secrets

In multi-workspace engines, every workspace prefixes secret scopes with `<workspaceId>/` **except** the first `--workspace` flag, which keeps unscoped keys so existing single-workspace installs work without migrating keychains or encrypted files (source IDs forbid `/`, preventing collisions).

- **Caveat:** `--workspace` flag order decides which workspace owns unscoped secrets; reordering flags hands them to another workspace. Scoping the first workspace later requires a stored-secrets migration, not a code-only change.
