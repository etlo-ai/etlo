# ADR 0023: Logical replication is a bounded sync on a server-capped slot

Logical replication drains WAL up to a captured LSN, commits before acking the slot, and exits — and **refuses** to create a slot unless the server caps WAL retention (`max_slot_wal_keep_size` or Postgres 18+ `idle_replication_slot_timeout`).

- **Why mandatory server caps (not a warning):** a local-first desktop app is frequently closed; an uncapped slot with an absent consumer retains WAL indefinitely and can fill a production database's disk. Users click through warnings.
- **Not always-on streaming / temp per-session slots / key-range reconciliation:** sync schedules, health, and stall watchdogs assume bounded runs; per-session slots force full re-snapshots on every launch; key-range reconciliation carries high correctness risk.
- **Caveat:** Slot/publication DDL is the *only* write a database connector performs on the source DB (user-approved once); a server-dropped slot falls back cleanly to a fresh snapshot.
