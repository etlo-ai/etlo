# A project copies community connectors in; nothing runs by reference

A project that adds a community connector copies it into the project as a project connector that records its upstream
source, rather than referencing a shipped or hosted catalog at sync time. We chose copying so a project keeps working
offline and stays unchanged until the user updates it, edits work directly on the copy, and community connectors can
ship fixes without an app release. (Built-in code connectors such as databases and files are a separate exception,
recorded in ADR 0022.)

## Considered options

- **A bundled catalog used by reference**: fixes arrive with app updates, but forces a copy-on-edit step and an app
  release per connector fix.
- **A hosted catalog fetched at sync time**: no release per fix, but syncs depend on the network and a connector can
  change under a running project.

## Consequences

- Upstream updates reach a project only when the user takes an update, and an update is refused if the local copy was
  edited since it was added.
- No sync needs the network to load its connector; only browsing the community and taking an update do.
