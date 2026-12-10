# Coding standards

Judgment calls automated checks cannot make. Anything mechanically checkable belongs in `tooling/oxlint-plugin/` instead of here.

## Interfaces
- Write the interface or typed options object first. Put units in names, and represent states as union members rather than meanings attached to `null`.
- Be suspicious of optional members: make them required, or name the absent case in the type.
- Prefer deep modules (small interface hiding substantial work); fold shallow wrappers back into callers.
- One job per module and per method; split long sequences into private methods on the owning class.
- Pass dependencies in (database, clock, API client); return results rather than mutating hidden state.

## Front-end state and UI
- Read [docs/frontend-state.md](docs/frontend-state.md) before writing or reviewing UI state/effects.
- Desktop UI composes `~/components/ui/*` (shadcn on UI SDK) and follows [apps/desktop/DESIGN.md](apps/desktop/DESIGN.md).

## Errors
- Write error messages for the reader (user or agent) and state what to do next.

## Suppressions
- A suppression of a correctness rule marks a bug and leaves when fixed; the third identical style suppression becomes config in `.oxlintrc.json`.
