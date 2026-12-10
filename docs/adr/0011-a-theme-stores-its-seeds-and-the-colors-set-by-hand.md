# A theme stores its seeds and the colors set by hand; every other color is worked out

A theme file stores only its seeds (accent, contrast, and per-variant background/optional accent) plus any color roles
set by hand; every other role is derived from the seeds at draw time and never written back. A readability solver then
adjusts non-exempt roles at draw time for every theme (built-in, hand-made, imported or agent-proposed). We chose this
over storing every resolved color because stored outputs cannot be regenerated from
seeds without losing hand-set overrides, and because new color roles added in later versions automatically get colors
in older themes.

## Considered options

- **Every color role stored**: the file states exact drawn colors with no runtime derivation, but every new role still
  needs a fallback rule and seeds can only be guessed back from resolved colors.
- **Readability checked in the editor only**: picked colors are always drawn as-is, which lets hand-written built-ins
  and imported themes ship unreadable contrast.

## Consequences

- A drawn color can differ from the picked color when the readability solver adjusts it; the solver version is recorded
  in the theme file because changing derivation rules changes how existing themes look.
- Any cached resolved colors used for first paint are disposable output, never the theme source of truth.
