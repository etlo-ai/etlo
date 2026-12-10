# A backdrop may be a scene: an SVG picture held as text and drawn as an image

A theme backdrop may be a **scene** — an animated SVG picture stored as text in the theme file (alongside `image` and
`gradient` backdrops), with its own size limit separate from theme CSS. A scene is only ever rendered as a `data:` URL
in `background-image`, never inserted into the DOM as inline markup or an iframe. We chose image-mode rendering because
Chromium draws SVG images in secure animated mode — running no script, firing no event handlers and loading no external
resources regardless of markup — backed by a static text check that rejects external loads, page-only tags, SMIL
animation and CSS animations lacking a `prefers-reduced-motion` rule (the check verifies the rule's presence, not what
it stops).

## Considered options

- **Embed the scene inside theme CSS**: requires no new backdrop kind, but larger scenes exceed theme CSS's size cap
  and toggling theme CSS off would disable the backdrop too.
- **Inline SVG in a shadow root or sandboxed iframe**: inline SVG can execute event handlers and an iframe adds an
  extra document per window for isolation that image rendering provides natively.
- **Store scenes as separate image files**: adds another binary/file type to the theme store for data a theme file can
  carry directly.

## Consequences

- Inside an SVG drawn as an image, `prefers-reduced-motion` follows the OS setting (`--force-prefers-reduced-motion` in
  Chromium), not DevTools media emulation — testing reduced motion via DevTools emulation gives a false negative.
- Scenes are disabled on trust screens with the rest of the backdrop, stay active when theme CSS is toggled off, and
  overlaid panels avoid live `backdrop-filter` blur so animated scenes are not re-blurred every frame.
- Vendored upstream scenes keep their original comments so upstream updates remain diffable, exempted from
  `etlo/no-comments` in `.oxlintrc.json` (ADR 0020).
