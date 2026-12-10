# ADR 0022: Database connectors are built-in drivers in the connector subprocess

Database connectors ship built-in inside the connector subprocess (ADR 0002) and dial only through the runtime's guarded dialer/tunnels (enforced by `etlo/connector-dials`), keeping community connectors data-only (ADR 0015).

- **Not DuckDB's `postgres` extension:** DuckDB runs with external access disabled and config locked (`ATTACH`/`INSTALL` fail on purpose), its errors can quote connection strings, it lacks mid-statement checkpointing, and unsigned extension loading complicates macOS signing.
- **Not `COPY` to file + `read_csv`:** weakens external-access lockdown and writes unencrypted customer rows to disk beside an encrypted warehouse.
- **Not `postgres.js` or Bun's built-in SQL client:** `postgres.js` acknowledges replication LSNs before warehouse commit; Bun's client lacks replication and custom tunnel stream injection.
- **Not a generic DB kit up front:** defer shared DB abstractions until a second database engine exists.
