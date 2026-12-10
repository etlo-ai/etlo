# The desktop app keeps one secrets key, wrapped by safeStorage

The desktop app encrypts saved secrets (and derives the DuckDB warehouse key from) a single random 32-byte key stored
outside the git workspace, wrapped by Electron's `safeStorage` and passed to the engine subprocess on `stdin` at launch
(rather than storing one OS keychain item per secret inside the engine, as standalone engine runs do). We chose one
app-owned key because per-secret keychain items written by the engine's `bun` binary caused repeated macOS keychain
prompts.

## Considered options

- **One keychain item per secret owned by the engine**: no key file to lose, but triggers repeated macOS access prompts
  per secret for the `bun` binary.
- **Passing the key via CLI arguments**: visible to other local processes on the machine.

## Consequences

- `safeStorage` binds its keychain item to the app name, so renaming the app breaks access to existing keys.
- If the wrapped key cannot be unwrapped, the encrypted secrets file and warehouse are set aside so the user re-enters
  secrets and resyncs.
- On Linux without an OS keyring, the key is stored unencrypted with user-only permissions rather than wrapped under
  Chromium's hardcoded fallback password, which only creates an illusion of encryption.
- Changing the key scheme requires migrating every desktop installation's key file.
