# The web scraper is a browser transport of the declarative spec, run by a browser host

A web scraper is a project connector using the same declarative spec as an HTTP connector, with a browser transport
executed by an optional browser host (today, Electron's own Chromium in the desktop app). We chose a transport on the
declarative spec over a separate scraping DSL or code scrapers because scrapers still need streams, paging, mapping,
partitions, cursors and checkpoints, and because browser connectors run inside a user's signed-in session — keeping
them data-only avoids giving agent-written code direct access to live session cookies (unlike HTTP stream scripts in
ADR 0015).

## Considered options

- **Built-in TypeScript scrapers per site**: covers any site, at the cost of owning code per site or sandboxing
  agent-written code against signed-in sessions.
- **A separate step-based scraping format** (goto, wait, extract): duplicates paging, mapping, cursors and the agent's
  spec reference.
- **An agent driving the browser on every sync**: costs tokens on every run and drifts in output shape between runs.
- **Bundling Playwright and a second Chromium in the engine**: runs headless without the desktop app, at the cost of
  shipping and updating a second browser; the browser-host protocol leaves room to add a headless host later.

## Consequences

- Browser sources sync only while a browser host is connected (today, while the desktop app is running).
- Declarative browser connectors may be published to the community alongside HTTP connectors; users still confirm `scriptHosts` and stream `posts` locally before syncing.
- Etlo never stores site passwords or solves CAPTCHAs; the user signs in directly in the browser view.
