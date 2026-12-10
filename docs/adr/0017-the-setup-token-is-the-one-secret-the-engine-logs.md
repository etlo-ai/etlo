# The setup token is the one secret the engine logs

Secret values never reach logs, with one deliberate exception: an engine started with `--auth` and no owner account yet
writes its one-time setup token to the log at `info`. We allow this because a headless self-hosted engine has no other
channel to its operator before an owner exists; the token is freshly minted on each start while no owner exists and is
invalidated immediately once setup completes.

## Consequences

- Any other secret in logs is a bug; this single startup log line is intentional and must not be redacted.
- A served engine's logs are as sensitive as the owner account until initial setup finishes, after which the logged
  token is worthless.
