# Scenes from other projects

The SVG scenes some built-in themes draw as their backdrop (`scene` in GLOSSARY.md's Backdrop). Each file builds
one SVG string and is kept close to its source, comments included, so a newer upstream version can be compared and
taken. The comment rule (ADR 0020) and `curly` are off for this folder in `.oxlintrc.json`: an exception of this
folder's own, which ADR 0020 and ADR 0028 record.

| File | Source | License | Changed for Etlo |
|---|---|---|---|
| `halftone-dawn.ts` | [anthropics/claude-plugins-official](https://github.com/anthropics/claude-plugins-official), `plugins/theme-examples/hooks/scenes/halftone-dawn.ts` at `73c8cf3e` | Apache-2.0, `LICENSE-theme-examples` | A license line at the top; formatted by the repo's formatter |
| `blueprint.ts` | the same, `hooks/scenes/blueprint.ts` | Apache-2.0, `LICENSE-theme-examples` | The same |
| `departure-board.ts` | the same, `hooks/scenes/departure-board.ts` | Apache-2.0, `LICENSE-theme-examples` | The same |
| `vector-range.ts` | the same, `hooks/scenes/vector-range.ts` | Apache-2.0, `LICENSE-theme-examples` | The same |
| `bubblegum-fizz.ts` | [HemalathaMadeswaran18/bubblegum-fizz](https://github.com/HemalathaMadeswaran18/bubblegum-fizz), `hooks/register.tsx` at `91513ca2` | MIT, `LICENSE-bubblegum-fizz` | Only the scene is taken, as a function. It takes the variant, light or dark, and writes that variant's colors, where the source switched them on `prefers-color-scheme`: inside an SVG picture that follows the system, and Etlo's appearance can differ from it. The plugin's registration and its app colors are not taken; the theme's colors are in `../bubblegum-fizz.ts` |

The scenes were composed for another app's layout, Claude's desktop window: their focal points sit where that
window leaves room, not where Etlo's sidebar and widget grid do.

The themes that draw them (`../halftone.ts`, `../blueprint.ts`, `../departure-board.ts`, `../vector-range.ts`,
`../bubblegum-fizz.ts`) are Etlo's: their seeds and chart colors are worked out for Etlo's color roles from each
scene's inks and the glass tint its source gives it. The source's glass strength is not taken: it draws its panels
at 34 to 60 % opacity over a blur of 14 to 22 px, and Etlo's draw at a tint of 80 % with no blur, since a tint has
a floor of 60 % and text on glass is kept readable. Halftone Dawn and Halftone Dusk, two themes at the source, are
the light and the dark variant of one theme here.
