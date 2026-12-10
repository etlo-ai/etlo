# ADR 0012: Theme CSS is allowed, but never on trust screens

Raw user- and agent-proposed theme CSS is intentionally allowed because deep customization is the point of theming; blast radius stays bounded to reversible cosmetics via no external loads, an independent toggle, and disabling CSS + backdrops window-wide on trust screens.

- **Not data-only themes / typed styling DSL:** caps customization or invents a second styling language.
- **Not banning agent CSS:** removes the highest-value use case when trust-screen and no-load boundaries already contain prompt-injection impact.
- **Caveats:** Disable CSS window-wide (not scoped around a dialog) on trust screens because CSS can overlay/inherit; never run theme CSS on browser tabs or remote engine pages; published slot names and color CSS variables are a compatibility promise.
