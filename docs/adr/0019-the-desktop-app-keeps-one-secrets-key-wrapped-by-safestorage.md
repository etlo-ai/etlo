# ADR 0019: Desktop keeps one secrets key wrapped by safeStorage

Desktop encrypts secrets and derives the DuckDB warehouse key from one 32-byte key wrapped by Electron `safeStorage` and passed to the engine on `stdin` (never CLI args).

- **Not one OS keychain item per secret:** per-secret keychain items written by `bun` triggered repeated macOS keychain prompts.
- **Not Chromium's hardcoded Linux fallback:** on Linux without a keyring, store the key unencrypted with user-only permissions rather than creating an illusion of encryption.
- **Caveat:** `safeStorage` binds to the app name — renaming the app breaks access to existing wrapped keys. Changing the key scheme requires migrating existing desktop installs.
