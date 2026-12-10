# Logical replication is a bounded sync run, on a replication slot the server caps

A database source using logical replication runs as a bounded sync run rather than an always-on streaming consumer:
each run drains WAL changes up to the LSN captured when the change drain begins across all replicated tables together,
commits them to the warehouse, acknowledges the slot only after commit, and exits. Etlo refuses to create a replication
slot unless the server caps WAL retention (`max_slot_wal_keep_size`, or `idle_replication_slot_timeout` on Postgres
18+), drops its slot if the server removes that cap or no tables remain to follow, and treats a server-dropped slot as
a normal fallback to a fresh snapshot.

We chose bounded runs and mandatory server-side caps because a local-first desktop app is frequently closed. An
uncapped slot with an absent consumer retains WAL indefinitely and can fill a production database's disk, whereas with
a server cap the worst outcome of a closed laptop is an expired slot and a clean re-snapshot.

## Considered options

- **An always-on streaming connector**: fresher data while the app is open, but sync runs, schedules, stream health and
  the stall watchdog all assume bounded runs; streaming can be layered on top later.
- **Allowing uncapped slots behind a warning**: users who click through warnings are rarely prepared for a full
  production disk.
- **A temporary slot per app session**: avoids idle WAL retention, but forces a full re-snapshot on every app launch.
- **Key-range reconciliation after a dropped slot**: avoids full re-snapshots at the cost of much higher correctness
  risk.
- **Manual SQL for slot creation too**: would send users back to their database every time an idle slot expires.

## Consequences

- Replicated freshness matches the source's sync schedule.
- Creating the slot and publication is the only write a database connector performs on the source database (never row
  writes), approved once by the user; if the database is unreachable on teardown, Etlo shows the cleanup SQL and relies
  on the server's cap to bound WAL growth.
- An uncapped server cannot use logical replication: setup refuses it in favour of query-based reads, and removing the
  cap from an already-replicated source fails the sync after dropping its slot until a cap is restored.
