# Code carries no prose: a name, a type or a test says it, and a comment is one of six forms

TypeScript in this repo bans prose comments outright via `etlo/no-comments`, allowing only six verifiable forms
(detailed in `CODING_STANDARDS.md`, with public JSDoc limited to the connector SDK's builder and exercise exports). We
chose a flat ban because comments are an unchecked second statement of what the code does: they routinely drift as code
moves and mislead coding agents that read them as truth. Explanations belong where they stay live — in names, types,
tests, ADRs or tickets.

## Considered options

- **Header comments and JSDoc on every export**: makes code readable without reading bodies, but one-line JSDocs repeat
  symbol names and module headers rot as soon as responsibilities move.
- **Deleting only obviously bad comments** (tautologies, stale comments, excuses): leaves internal "why" comments in
  place where nothing verifies they remain true.
- **Treating internal HTTP routes or desktop bridge exports as public JSDoc surface**: unnecessary because their types
  and clients derive directly from internal definitions read only inside this repo, unlike the connector SDK exports
  used by external connector authors in an editor.

## Consequences

- Every `// ADR NNNN` comment is checked by lint against `docs/adr/`, and external-constraint prefixes must be
  registered in `.oxlintrc.json`.
- Non-TypeScript files (shell, CSS, SQL, YAML, config files) and vendored third-party scenes (ADR 0028) are exempted in
  `.oxlintrc.json`.
