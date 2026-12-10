import { BLUR_RANGE, GRADIENT_STOPS, SCENE_LIMIT, SCENE_STILL_RULE, TINT_FLOOR } from './backdrop'
import { CLAY_THEME } from './built-in/clay'
import { COLOR_FORMS } from './color'
import { FONT_NAME_FORM, offeredFor, type FontUse } from './font'
import { RADIUS_RANGE, STOCK_RADIUS } from './radius'
import { DEFAULT_CONTRAST, type ColorRole } from './role'
import { PUBLISHED_SLOTS } from './published-slots'
import { COLOR_ROLES } from './roles'
import { SLOT_DRAWS } from './slot-draws'
import { THEME_VERSION, WORKING_OUT_VERSION } from './theme'
import { THEME_CSS_LIMIT } from './theme-css'

function roleLine(role: ColorRole) {
  if (role.kind === 'surface') return `- ${role.name}`
  const details = [
    role.on.length > 0 ? `on ${role.on.join(', ')}` : undefined,
    role.contrast > 1 ? `held to ${role.contrast} to 1` : undefined,
  ].filter((detail) => detail !== undefined)
  return details.length > 0 ? `- ${role.name} (${details.join(', ')})` : `- ${role.name}`
}

function rolesOfKind(kind: ColorRole['kind']) {
  return COLOR_ROLES.filter((role) => role.kind === kind)
    .map(roleLine)
    .join('\n')
}

export function themeReference() {
  const fonts = (use: FontUse) =>
    offeredFor(use)
      .map((font) => font.name)
      .join(', ')
  return `# A theme

A theme is a named look the whole app is drawn in, dashboards and charts included. It is the person's own, not the project's. A theme is a JSON object:

- "version": ${THEME_VERSION}, and "workingOut": ${WORKING_OUT_VERSION}.
- "id": a plain slug, such as "warm-paper", and "name": what the person sees, such as "Warm paper".
- "seeds": { "accent", "contrast" }. The accent is the color of what is pressed, chosen or focused. The contrast is 0 to 100: ${DEFAULT_CONTRAST} is the usual one, a higher number draws text and lines further from what they lie on.
- "light" and "dark": a variant for each appearance the theme has, at least one. A theme without "dark" is offered only as a light theme. Each variant is { "seeds": { "background", "accent"? }, "colors": {} }: the page's color, an accent for that variant alone if it differs, and the color roles set by hand ({} for none).
- "fonts" (optional): { "interface"?, "code"?, "heading"? }, each ${FONT_NAME_FORM}. "heading" draws titles (page, dialog and sheet titles, the title of an empty state, a dashboard's title and the two largest headings in its text, not widget titles or the numbers in stat widgets) and follows "interface" when it is left out. Bundled with the app, so they draw everywhere: ${fonts('interface')} for the interface; ${fonts('code')} for code; any of ${fonts('heading')} for headings. Another name is a font on the person's machine, and where it isn't installed the stock font is drawn: propose bundled fonts.
- "radius" (optional): the corner radius in pixels, ${RADIUS_RANGE.min} (square) to ${RADIUS_RANGE.max}; the stock look's is ${STOCK_RADIUS}.
- "backdrop" (optional, in a variant): drawn behind the whole window, with the page, the sidebar and cards as tinted glass over it. { "gradient": { "angle", "stops" }, "blur", "tint" }: the angle in degrees (0 runs bottom to top, 90 left to right), ${GRADIENT_STOPS.min} to ${GRADIENT_STOPS.max} stops in order, each { "color", "at" } with "at" from 0 to 100; "blur" in pixels, ${BLUR_RANGE.min} to ${BLUR_RANGE.max}; "tint", how much of their own color the surfaces keep over it, ${TINT_FLOOR} to 100 percent. A gradient is data, never a CSS string. Or { "scene", "blur", "tint" }: "scene" is an SVG picture as text, starting with "<svg", at most ${SCENE_LIMIT / 1024} KB, drawn as an image to cover the window. It may move with CSS (@keyframes and animation in its <style>), and a scene that moves must hold ${SCENE_STILL_RULE}; SMIL (<animate>, <animateTransform>, <animateMotion>, <set>) is refused, since nothing stops it for reduced motion. It runs nothing (no <script>, no on…= handlers, no <foreignObject>) and loads nothing (url() and href point only inside the picture, as url(#paper), or at a data: URL); character references and CSS escapes are read before that is checked. A backdrop can also be an "image" in the theme's folder, which only the person picks: never propose one. Text on the glass is kept readable whatever is behind it.
- "css" (optional): theme CSS, a string drawn after the app's own styles, for what nothing above can express. It may rely only on the published names its own reference lists.

Every color is ${COLOR_FORMS}. Seeds and surfaces are opaque. No other key is read: an unknown key or color role is refused by name.

## How the colors are worked out

Every color role a variant doesn't set by hand is worked out from the seeds: the surfaces from the background, text from the surface it lies on, and the accent's fills from the accent. A role set by hand is drawn as given, and wins over the seeds: a theme that sets a role by hand doesn't follow a change of seed for it. Text and marks are then held to their contrast on every surface they lie on: one that wouldn't read is moved in lightness, keeping its hue, and listed as adjusted. Surfaces are drawn as picked.

Prefer seeds: three colors give a whole look that stays readable. Set a role by hand only for a color the seeds can't give, such as one exact sidebar or card color, or a chart's series. Write CSS last, only for what the seeds, the roles, the fonts, the radius and the backdrop can't do.

A seeded theme, for its shape:

${JSON.stringify(CLAY_THEME, null, 2)}

## The color roles

Surfaces, which everything else lies on:
${rolesOfKind('surface')}

Text, with the surfaces it lies on:
${rolesOfKind('text')}

Marks (lines, rings, a chart's series, status colors), with the surfaces they lie on:
${rolesOfKind('mark')}

A role's name is also the CSS variable the app draws it with (--card for card). chart-1 to chart-5 are the theme's chart colors, the default palette of every chart that names no other.`
}

export function themeCssReference() {
  const slots = PUBLISHED_SLOTS.map((name) => {
    const draws = SLOT_DRAWS[name]
    return draws ? `- [data-slot="${name}"]: ${draws}` : `- [data-slot="${name}"]`
  }).join('\n')
  const variables = COLOR_ROLES.map((role) => `- var(--${role.name})`).join('\n')
  return `# Theme CSS

A theme's "css" is drawn after the app's own styles, in the desktop app's own page only: not in a browser tab, not in a remote engine's page, and never while a screen that confirms where credentials or requests go, signs in, manages members or confirms a deletion is shown. The person can switch it off apart from the rest of the theme, so text it restyles is theirs to keep readable.

It loads nothing: an @import, a url() or src() that isn't a data: URL, image-set() and image() are refused, escapes included, and the page drops any rule that could load and any at-rule it doesn't know (@media, @supports, @container, @layer, @keyframes, @font-face, @property, @scope and @starting-style are known). It holds at most ${THEME_CSS_LIMIT / 1024} KB.

Select by the published names below and color with the color roles' variables. Nothing else is promised: class names, the shape of the markup and Recharts' own classes change between versions without notice, and a published name that changes is said in the release notes. The root element has the class "dark" while the page is dark.

## Slots

Each is an element's data-slot attribute.

${slots}

## Color roles

Each color role is a CSS variable on the root element, worked out from the theme and kept readable (the theme's own reference lists what each is drawn on).

${variables}`
}
