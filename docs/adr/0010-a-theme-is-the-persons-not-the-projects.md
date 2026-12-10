# A theme is the person's, kept by their desktop app, not by the project

A theme restyles the whole app, dashboards included, and belongs to the person who picked it: themes live in the
desktop app outside every workspace and apply to every engine that person opens. Dashboards store no theme and
reference colors only by semantic role and palette, so two people on the same engine see the same dashboard in their
own theme. We chose this over project- or engine-stored themes because visual taste is personal while projects are
shared, local engines have no user accounts, and remote engines are separate origins that cannot share browser storage.

## Considered options

- **A theme per dashboard in the project**: guarantees every viewer sees the author's look, but
  forces light-only dashboards on dark-mode users; keeping dashboards on semantic color roles leaves room for
  external-sharing themes later without rewriting dashboards.
- **A theme per account in the engine**: needs per-person storage local engines lack and still does not follow a person
  across separate engines.
- **Browser origin storage**: zero backend work, but forces re-configuring the theme separately for every engine.

## Consequences

- The agent runs in the engine and cannot write themes directly; a proposed theme arrives as a chat preview that the
  user chooses to keep, outside project history.
- Plain browser tabs without the desktop app only get appearance settings and built-in themes.
