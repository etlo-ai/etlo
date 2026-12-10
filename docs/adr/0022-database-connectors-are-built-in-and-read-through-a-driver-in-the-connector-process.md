# Database connectors are built in, and read through a driver in the connector process

Database connectors (starting with Postgres) are built-in code shipped with the app rather than agent-authored
declarative specs. They read through a database driver inside the connector subprocess (ADR 0002) and stream data back
to the runtime, which still owns storage, checkpoints, confirmed host/port checks and SSH tunneling; connectors never
open sockets directly. We chose built-in code because databases require raw sockets, wire protocols and production
credentials, while community connectors stay data-only (ADR 0003, ADR 0015), and there are few enough database engines
to own each directly. This narrows ADR 0005 ("projects copy connectors in from the community") to community API
connectors.

## Considered options

- **A database transport in the declarative spec** (like the browser transport in ADR 0008): chunked reads, type
  mapping and logical replication are driver logic rather than declarative settings.
- **DuckDB's `postgres` extension**: fast reads, but the warehouse runs with external access disabled and configuration
  locked (`ATTACH`/`INSTALL` fail on purpose), its errors can quote connection strings, it offers no mid-statement
  checkpointing, and unsigned extension loading complicates macOS signing.
- **`COPY` to a file and `read_csv` into DuckDB**: requires loosening warehouse external access, writes unencrypted
  customer rows to disk beside an encrypted warehouse, and duplicates normalization rules in SQL.
- **A generic database connector kit before a second database exists**: what Postgres and MySQL truly share is clearer
  once a second database is built; only runtime primitives (guarded dialing, tunnels, TLS, staged tests) are shared up
  front.
- **`postgres.js` or Bun's built-in client**: `postgres.js` acknowledges replication changes before warehouse commit,
  and Bun's client lacks replication support and custom tunnel stream injection.

## Consequences

- Fixes to database connectors ship with app releases rather than through the community.
- A lint rule forbids built-in connectors from importing socket, TLS or HTTP modules directly so every connection goes
  through the runtime's guarded dialer and tunnels.
