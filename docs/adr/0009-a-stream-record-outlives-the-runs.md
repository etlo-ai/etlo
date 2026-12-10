# A stream's health comes from a record that outlives the runs

Each stream keeps its own persistent health record in `meta.sqlite`, updated inside the same transaction that records a
sync run, rather than deriving stream health by scanning run history. We chose a separate record because run history is
pruned per source, so a stream's last success or how long it has been failing cannot be read reliably from kept runs —
and escalating persistent failures to "needs you" depends on knowing when failures started.

## Considered options

- **Computing health from kept runs on every read**: no extra table, but gives wrong answers once older runs are pruned
  and scans every kept run on every overview read.
- **A JSON map column on source runtime state**: fewer rows, but prevents updating, reading or deleting a single
  stream's record independently.
- **Retaining every failed run forever**: couples history pruning to stream state and still recomputes health on every
  read.

## Consequences

- The stream record is the source of truth for stream health; sync runs are history.
- Applying a run's outcomes or deleting a source must happen inside the matching transaction (whereas manual actions
  such as saving a fix, removing a stream or signing in update records directly).
