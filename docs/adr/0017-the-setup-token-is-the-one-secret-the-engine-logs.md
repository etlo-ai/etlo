# ADR 0017: The setup token is the one secret the engine logs

When started with `--auth` and no owner exists yet, the engine intentionally logs its one-time setup token at `info` because a headless self-hosted engine has no other operator channel.

- **Do not redact this startup log line** — it is the sole deliberate exception to "no secrets in logs."
- Freshly minted on each start until an owner is created and invalidated immediately on setup; logs are as sensitive as the owner account until setup finishes.
