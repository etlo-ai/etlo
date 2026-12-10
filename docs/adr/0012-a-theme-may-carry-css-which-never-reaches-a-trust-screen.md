# A theme may carry CSS, which never reaches a trust screen

A theme may carry custom CSS on top of its color roles, including CSS proposed by the agent, under four hard rules: it
loads no external resources, it never reaches a trust screen, only published component slot names and color variables
are stable across versions, and it can be toggled off independently of the rest of the theme. We allow CSS despite the
maintenance and prompt-injection risks because deep customization is the point of theming, and those rules bound what
malicious or broken CSS can affect to reversible cosmetics.

## Considered options

- **No CSS, themes are data only**: eliminates selector breakage and CSS injection, at the cost of capping themes at
  the predefined color, font, radius and backdrop knobs.
- **Typed settings declared by themes** (like Obsidian Style Settings): safer than raw selectors, but requires
  designing a second styling language and still falls short of full customization.
- **Forbid the agent from writing theme CSS**: closes the prompt-injection path, but removes the highest-value use of
  theme CSS when the trust-screen and no-load rules already contain the blast radius.

## Consequences

- While any trust screen is shown, theme CSS and backdrops are switched off for the entire window (not scoped around
  the dialog), because CSS can overlay or inherit into elements it cannot select directly.
- Theme CSS runs only inside the desktop app's own page, never in a browser tab or a remote engine's page, because an
  older or foreign page cannot be trusted to enforce the trust-screen boundary.
- Published slot names and color variables are a compatibility promise; renaming one is a breaking change for themes.
