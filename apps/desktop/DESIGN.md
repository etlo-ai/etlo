---
version: alpha
name: Etlo Desktop
description: Quiet, high-density local-first desktop interface built with shadcn on UI SDK and Tailwind v4.
omitted:
  - section: spacing
    reason: Spacing is a ladder of Tailwind v4 default utilities with one role per step (see Spacing below), not a named token scale.
  - section: components
    reason: Component styling is owned by vendored shadcn/UI SDK primitives in apps/desktop/src/components/ui rather than flat component token maps.
colors:
  background: "#ffffff"
  foreground: "#1f2328"
  card: "#ffffff"
  card-foreground: "#1f2328"
  popover: "#ffffff"
  popover-foreground: "#1f2328"
  primary: "#1f2328"
  primary-foreground: "#ffffff"
  secondary: "#f6f6f6"
  secondary-foreground: "#1f2328"
  muted: "#eef0f2"
  muted-foreground: "#656d76"
  accent: "#f6f7f8"
  accent-foreground: "#1f2328"
  border: "#e4e5e5"
  input: "#e4e5e5"
  input-hover: "#cfd3d7"
  input-focus: "#6e7781"
  ring: "#6e7781"
  link: "#0969da"
  overlay: "oklch(0 0 0 / 30%)"
  popover-outline: "#e9e9ea"
  sidebar: "#f6f8fa"
  sidebar-foreground: "#1f2328"
  sidebar-primary: "#1f2328"
  sidebar-primary-foreground: "#ffffff"
  sidebar-accent: "#eceef0"
  sidebar-accent-foreground: "#1f2328"
  sidebar-border: "#e4e5e5"
  sidebar-ring: "#6e7781"
  sidebar-raised: "#eceef0"
  sidebar-raised-hover: "#e5e8eb"
  sidebar-raised-border: "#e4e5e5"
  destructive: "#cf222e"
  destructive-foreground: "#cf222e"
  success: "#1a7f37"
  success-foreground: "#1a7f37"
  info: "oklch(0.606 0.25 292.717)"
  info-foreground: "#8a4fff"
  warning: "#9a6700"
  warning-foreground: "#9a6700"
  invert: "#1f2328"
  invert-foreground: "#ffffff"
  message: "#f6f8fa"
  message-foreground: "#1f2328"
  code: "#ffffff"
  code-foreground: "#1f2328"
  code-keyword: "#cf222e"
  code-string: "#0a3069"
  code-number: "#0550ae"
  code-function: "#8250df"
  code-comment: "#6e7781"
  code-tag: "#116329"
  code-variable: "#953800"
  code-invalid: "#82071e"
  chart-1: "#216ee1"
  chart-2: "#02a573"
  chart-3: "#df7b0c"
  chart-4: "#8c51d9"
  chart-5: "#e4405e"
  chart-goal: "oklch(0.65 0.25 355)"
  chart-axis: "#656d76"
  chart-grid: "#e4e5e580"
  agent-arc: "#2a1d94"
  frame-halo: "#f1eeff"
typography:
  sans:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif'
  heading:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif'
    fontSize: 0.875rem
    fontWeight: 500
    lineHeight: 1.4286
  mono:
    fontFamily: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace'
  read:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif'
    fontSize: 0.9375rem
    lineHeight: 1.6
  ui:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif'
    fontSize: 0.8125rem
    lineHeight: 1.5385
  xs:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif'
    fontSize: 0.75rem
    lineHeight: 1.3333
  2xs:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif'
    fontSize: 0.6875rem
    lineHeight: 1.4545
  3xs:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif'
    fontSize: 0.625rem
    lineHeight: 1.4
rounded:
  xs: 0.125rem
  sm: 0.375rem
  md: 0.5rem
  lg: 0.625rem
  xl: 0.875rem
  2xl: 1.125rem
  3xl: 1.375rem
  4xl: 1.625rem
---

# Designing Etlo's desktop UI

## Overview

Local-first desktop analytics UI on shadcn / UI SDK (`ui-sdk-mira`) and Tailwind v4: quiet chrome with one value per role and room around the content, on Etlo's own themeable tokens. Mechanical rules live in `tooling/oxlint-plugin/` (`etlo/ui-components`, `etlo/type-scale`, `etlo/design-values`, `etlo/no-ui-sdk-outside-primitives`); this file states the values and the judgment.

## The ten decisions

Everything below this section is reference for these ten. Each is shown live, with the pages it shapes, on the design specimen (`/?specimen`, or "Design system" in the command palette of a dev build).

1. **Ink carries hierarchy.** Three ink levels (`text-foreground`, `text-muted-foreground`, `text-faint-foreground`), four chrome sizes (11, 12, 13, 14px) plus the 24px document title, two weights (400, 500). Importance is a step of ink, never a bigger size.
2. **Two lines, two fills.** `border-border` frames a thing and `border-divider` separates what is inside it. `bg-subtle` is hover and header strips, `bg-muted` is selected and pressed. No opacity modifier on a neutral.
3. **One spacing ladder, one job per step.** 2 label to help, 4 popup padding, 6 icon to label, 8 siblings, 12 groups and heading to content, 16 inside a frame, 24 gutters and sections, 32 title to first section, 48 empty states.
4. **Two densities.** In the page body, controls are 30px and rows 36px. Inside menus, popovers, rails and side panels, controls are 24px and rows 28px. A menu takes the density of where it opens from: 28px rows from inside a page (a row's menu, a select, a context menu), 36px rows (`size="lg"`) from the app frame (the account and connection menus).
5. **Three levels of depth.** On the page, `Panel` frames rows and `Card` is a separate tile (both `rounded-xl`). A popup is `POPUP_SURFACE`, a modal `MODAL_SURFACE`. Only floating layers cast shadows; the one exception is a card's soft 1px shadow in light themes.
6. **One page skeleton.** A list or workbench view is the 48px `PageHeader` (title and at most one filled action; no subtitle describing the view), then one toolbar row (tabs, search, filters), then `Section`s in the centred column. A document page keeps the same 48px bar, holding only a labelled `BackButton` (`← Metrics`) where the list title sat, with `PageTitle` over its content below. Back never floats in the page body.
7. **Say a fact once.** One `Status` per row, one title per view, one count per list. Colour marks a state only beside a label or icon that says the same thing.
8. **One component per job.** If a shared part fits, use it as it is; `className` only places it (margin, flex or grid placement, width, truncation). A look it lacks becomes a variant on the primitive.
9. **One set of states.** Hover `bg-subtle` (instant on rows), selected `bg-muted`, focus `FOCUS_RING`, disabled 50%, pending a spinner inside the button with its label unchanged. Nothing animates longer than 200ms.
10. **One place for feedback per scope.** A view that failed to load is `Empty` with a retry; a failure inside a loaded view is `Alert`; inside a `Panel` it is `PanelNotice`; a failed action is a toast; loading is a `Skeleton` in the final shape.

**When two of them pull apart, keep the air and the depth:** streamlining changes which values exist, never how roomy a page is. Do not shrink a height, a padding or a gap, do not merge tiles into one frame, and snap off-ladder spacing up. Where this file is silent, copy the nearest existing view and record the gap in `components/ui/README.md` rather than inventing a value.

## Colors

Reference semantic roles from `packages/theme` (`apps/desktop/src/styles/app.css`) so light, dark, custom themes, and glass backdrops (`[data-backdrop]`) work uniformly.

| Role | Use |
| --- | --- |
| Ink, primary | `text-foreground` |
| Ink, secondary | `text-muted-foreground` |
| Ink, faint (placeholders, "·" separators, disabled text, resting decorative icons) | `text-faint-foreground` |
| Status ink | `text-warning-foreground`, `text-info-foreground`, `text-success-foreground`, `text-destructive-foreground` |
| Hairline: frames, inputs, cards, panels | `border-border` |
| Hairline: dividers inside a frame, row separators | `border-divider`, `divide-divider` |
| Fill: hover on rows and quiet controls, tinted strips, panel headers, zebra | `bg-subtle` |
| Fill: selected, pressed, resting control fill | `bg-muted` |
| Fill: sidebar hover / sidebar selected | `bg-sidebar-hover` / `bg-sidebar-accent` |
| Fill: highlighted item inside a floating menu | `bg-accent` |

- Never: `opacity-NN` on text, bare `text-warning` / `text-info` / `text-success` or `/NN` on a status ink, `bg-accent` on in-page rows, and `bg-foreground/NN`, `bg-card/NN` or `bg-accent/NN` as a fill.
- `faint-foreground`, `divider`, `subtle` and `sidebar-hover` are derived in `app.css` from a theme's own roles; a theme never sets them.
- Primary CTAs stay neutral (`primary` / `primary-foreground`); `info` is for agent and syncing activity; `destructive` / `warning` / `success` are status only.
- Text fields use `input` / `input-hover` / `input-focus` borders; `popover-outline` rings floating layers only.
- `chart-1`–`chart-5` for series, `chart-goal` for targets.

## Themes

The YAML frontmatter records the stock light appearance (`:root`). Stock dark mode (`.dark`) overrides the following semantic tokens while sharing typography and corner radius with light mode:

| Token | Light (`:root`) | Dark (`.dark`) |
| --- | --- | --- |
| `background` | `#ffffff` | `#121417` |
| `foreground` | `#1f2328` | `#f2f4f7` |
| `card` | `#ffffff` | `#1c1f24` |
| `card-foreground` | `#1f2328` | `#f2f4f7` |
| `popover` | `#ffffff` | `#22262c` |
| `popover-foreground` | `#1f2328` | `#f2f4f7` |
| `primary` | `#1f2328` | `#eceff3` |
| `primary-foreground` | `#ffffff` | `#121417` |
| `secondary` | `#f6f6f6` | `#272b31` |
| `secondary-foreground` | `#1f2328` | `#f2f4f7` |
| `muted` | `#eef0f2` | `#272b31` |
| `muted-foreground` | `#656d76` | `#969da8` |
| `accent` | `#f6f7f8` | `#272b31` |
| `accent-foreground` | `#1f2328` | `#f2f4f7` |
| `border` | `#e4e5e5` | `oklch(1 0 0 / 10%)` |
| `input` | `#e4e5e5` | `oklch(1 0 0 / 15%)` |
| `input-hover` | `#cfd3d7` | `oklch(1 0 0 / 25%)` |
| `input-focus` | `#6e7781` | `oklch(1 0 0 / 35%)` |
| `ring` | `#6e7781` | `#6e7681` |
| `link` | `#0969da` | `#6ea8ff` |
| `overlay` | `oklch(0 0 0 / 30%)` | `oklch(0 0 0 / 40%)` |
| `popover-outline` | `#e9e9ea` | `#383b41` |
| `sidebar` | `#f6f8fa` | `#0d0f12` |
| `sidebar-foreground` | `#1f2328` | `#f2f4f7` |
| `sidebar-primary` | `#1f2328` | `#eceff3` |
| `sidebar-primary-foreground` | `#ffffff` | `#121417` |
| `sidebar-accent` | `#eceef0` | `#272b31` |
| `sidebar-accent-foreground` | `#1f2328` | `#f2f4f7` |
| `sidebar-border` | `#e4e5e5` | `oklch(1 0 0 / 10%)` |
| `sidebar-ring` | `#6e7781` | `#6e7681` |
| `sidebar-raised` | `#eceef0` | `oklch(1 0 0 / 5%)` |
| `sidebar-raised-hover` | `#e5e8eb` | `oklch(1 0 0 / 7%)` |
| `sidebar-raised-border` | `#e4e5e5` | `oklch(1 0 0 / 10%)` |
| `destructive` | `#cf222e` | `oklch(0.704 0.191 22.216)` |
| `destructive-foreground` | `#cf222e` | `oklch(0.704 0.191 22.216)` |
| `success` | `#1a7f37` | `oklch(0.696 0.17 162.48)` |
| `success-foreground` | `#1a7f37` | `oklch(0.696 0.17 162.48)` |
| `info` | `oklch(0.606 0.25 292.717)` | `oklch(0.606 0.25 292.717)` |
| `info-foreground` | `#8a4fff` | `#a07dff` |
| `warning` | `#9a6700` | `oklch(0.795 0.184 86.047)` |
| `warning-foreground` | `#9a6700` | `oklch(0.815 0.165 84)` |
| `invert` | `#1f2328` | `#f2f4f7` |
| `invert-foreground` | `#ffffff` | `#0d0f12` |
| `message` | `#f6f8fa` | `#272b31` |
| `message-foreground` | `#1f2328` | `#f2f4f7` |
| `code` | `#ffffff` | `#151515` |
| `code-foreground` | `#1f2328` | `#e1e4e8` |
| `code-keyword` | `#cf222e` | `#f97583` |
| `code-string` | `#0a3069` | `#9ecbff` |
| `code-number` | `#0550ae` | `#79b8ff` |
| `code-function` | `#8250df` | `#b392f0` |
| `code-comment` | `#6e7781` | `#76808a` |
| `code-tag` | `#116329` | `#85e89d` |
| `code-variable` | `#953800` | `#ffab70` |
| `code-invalid` | `#82071e` | `#fdaeb7` |
| `chart-1` | `#216ee1` | `#5a9cff` |
| `chart-2` | `#02a573` | `#3bc896` |
| `chart-3` | `#df7b0c` | `#e6ac45` |
| `chart-4` | `#8c51d9` | `#b185ff` |
| `chart-5` | `#e4405e` | `#ef6f8c` |
| `chart-goal` | `oklch(0.65 0.25 355)` | `oklch(0.76 0.2 355)` |
| `chart-axis` | `#656d76` | `#a0a7b2` |
| `chart-grid` | `#e4e5e580` | `oklch(1 0 0 / 5%)` |
| `agent-arc` | `#2a1d94` | `#ddd8ff` |
| `frame-halo` | `#f1eeff` | `oklch(0.606 0.25 292.717 / 8%)` |

When a theme activates a glass backdrop (`:root[data-backdrop]`), `sidebar-inner`, `sidebar-pane`, `card`, and `widget` switch to translucent `--glass-*` tokens; trust screens strip `data-backdrop` so surfaces return to full opacity.

## Typography

Bind all text to `font-sans`, `font-heading`, `font-mono` and the named scale (`antialiased` on `body`).

| Role | Class |
| --- | --- |
| Labels, row titles, nav, control text, menu items | `text-ui` (13px) |
| Meta, help text, descriptions, data cells, chart ticks, `Button size="sm"` text | `text-xs` (12px) |
| Counts, kbd, badges | `text-2xs` (11px) |
| Section title, `PageHeader` title, card, empty and dialog titles | `text-sm font-medium` (14px), from the primitive |
| Long-form reading (chat, markdown) | `text-read` (15px) |
| Document page title | `PageTitle`: `text-2xl font-medium tracking-[-0.01em]` |

- Nothing else in chrome: no larger steps, no `text-[Npx]` and no em-relative sizes (markdown excepted). `text-3xs` (10px) is defined and nothing uses it.
- Field labels and titles are 500; object names (sources, tables, models, columns) and badges are 400. `font-semibold` only on display numerals and markdown headings.
- No `uppercase` and no wide tracking. Large titles tighten with `tracking-[-0.01em]` only.
- `font-mono` for SQL, code, file paths, hostnames, versions and data types: the identifier only, never the sentence around it. `text-balance` on headings, `text-pretty` on body copy, `truncate` on dense labels.
- **Numbers:** `tabular-nums` wherever numbers stack or change in place. A numeric column is right-aligned together with its header, with one precision and one unit down the column. Format through `~/lib/format` (counts, bytes, durations, relative time), never an inline `toLocaleString` or `toFixed`.

## Layout

- **Control height:** 30px is the default size (`h-7.5`) of `Button`, `Input`, `SelectTrigger`, `TabsList variant="bar"` and search. 24px is `size="sm"`, in menus, popovers, rails, side panels, dense panel headers and toolbars, and table cells. 20px (`size="xs"`) only inline in a row of text or a badge. Sibling controls on one row share one height. Sidebar rows are 32px (`SidebarMenuButton`), the raised sidebar actions 34px (`size="raised"`) and the account row 48px (`size="lg"`).
- **Header bars:** the 48px page bar (`PageHeader`) and the 36px `PanelHeader`. Nothing else. Secondary metadata goes in a `Popover`, never a second header strip or an inline fold-out.
- **Icons:** 14px in every control, nav row, menu and tab; 12px only for glyphs inline in text or a badge; never 10px. No `strokeWidth` on lucide icons and no `size-*` on an icon inside a `Button`.
- **Stable geometry:** boxes keep their size across states. `Spinner` only in a pending button or for active work; never a "Loading…" row.
- **Window chrome:** keep the titlebar draggable; add `[-webkit-app-region:no-drag]` on interactive controls and floating portals. Never `h-screen`.

## Spacing

**Ladder (px): 2, 4, 6, 8, 12, 16, 24, 32, 48** = Tailwind `0.5, 1, 1.5, 2, 3, 4, 6, 8, 12` on `gap-*`, `p*-*`, `m*-*` and `space-*`, with no step between them and no arbitrary `[...]` value. An off-ladder value snaps up: 10 → 12, 14 → 16, 20 → 24, 28 → 32.

| Step | Role |
| --- | --- |
| 2 (`0.5`) | label to the help text under it; optical nudges; keys of one shortcut |
| 4 (`1`) | padding of a popup around its rows; tabs in a bar; a 12px glyph beside its label in a badge or 20px control |
| 6 (`1.5`) | icon to label inside a control (`Button`, `Toggle`, `SelectTrigger`, a `size="sm"` tab); a count or dot beside its label |
| 8 (`2`) | siblings in a row (controls in a toolbar, badges, an icon button beside a button); icon to label in rows, menu items and 30px tabs; horizontal padding of 28px rows, `sm` tabs, toggles and selects, `xs` buttons and badges |
| 12 (`3`) | groups in a toolbar; cards or rows stacked inside one section; a section heading to its content; text inset of 30px controls and fields; horizontal padding of 36px and two-line rows; padding of a popover and a toast |
| 16 (`4`) | padding inside a `Card`, a `Panel` body and a `Dialog`; `PanelHeader`, `PanelFooter`, `PanelNotice` and the edge cells of a table in a `Panel` (`px-4`); field to field in a form; label column to value |
| 24 (`6`) | page gutter (`px-6 py-6`), side-panel gutter, section to section |
| 32 (`8`) | a document page's `PageTitle` block to its first section (`PageBody` adds it) |
| 48 (`12`) | the vertical breathing room of an `Empty`, nowhere else |

- **Controls:** `Button`, `TabsTrigger`, `Toggle`, a chip, `Input`, `SelectTrigger` and `Textarea` inset their text 12px at 30px (`Button size="lg"` 16px). `Button size="sm"` keeps 12px with 8px on an icon's side; `xs` buttons, `sm` tabs, toggles and selects, and `Badge` use 8px. Icon-only buttons are square (`size="icon"`, `icon-sm`, `icon-xs`).
- **Rows:** a 28px row is `h-7 px-2` with no vertical padding (`ItemButton size="row"`), or `min-h-7 px-2 py-1` where the label may wrap (menu and select items). A 36px list row is `min-h-9 px-3`; a two-line row `px-3 py-2`; the default `Item` `px-3 py-3`. Only 28px rows and the settings nav's 30px row (`size="nav"`) take their height from `h-*` alone.
- **Gaps:** use the parent's `gap-*`, not child margins.
- **One padding per level:** page gutter, then frame, then row. A list inside a `Panel` runs to the panel's edges and its rows carry the padding; no padded box inside a padded box.
- **Left edges line up:** the `PageHeader` title, the section headings and the frames below share one x; `PageHeader width` equals the `PageBody width` under it.
- **A heading belongs to what follows it:** the gap above a section heading (24) is at least twice the gap below it (12).
- **Not spacing:** derived insets (`--card-spacing`, the calendar's `--cell-size`, the centred-column gutter inside `PageHeader`), the sidebar's `gap-px`, `mt-px` nudges, em padding in markdown and percentage padding in artwork.

## Elevation & Depth

- In-page surfaces: `Panel` (`border-border`, header and footer on `bg-subtle` behind a `border-divider`) or `Card` (`ring-1 ring-border`; its shadow is off in dark). Never double-box controls or border a read-only legend.
- Popup (menu, popover, select, toast): `POPUP_SURFACE` = `rounded-lg bg-popover shadow-md ring-1 ring-popover-outline`.
- Modal and floating panel: `MODAL_SURFACE` = `rounded-xl bg-popover shadow-2xl ring-1 ring-popover-outline`.
- Import both from `~/components/ui/surface`; never write the literals. The scrim is `bg-overlay` (40% black in dark, no blur); the search palette has none.

## Shapes

All radii derive from `--radius`.

- Controls and rows: `rounded-md`. The chat composer's Send and Stop are the one round control (`Button shape="round"`). Rows inside a `p-1` popup or list: `rounded-sm` (concentric: inner = outer − padding).
- In-page containers (`Card`, `Panel`, `Empty`, `Skeleton` by default): `rounded-xl`. `Alert` and any smaller bordered box inside the page: `rounded-lg`.
- Popups `rounded-lg` (tooltip `rounded-md`); modals and floating panels `rounded-xl`. `Badge` is a `rounded-full` pill.
- A bordered box nested in a `Card` or `Panel` breaks the concentric rule; frame it once.

## States & Motion

- **Hover / selected / pressed:** the two fills apply alike to rows, tabs, toggles, chips, ghost buttons and steppers, and hover is always the lighter; the sidebar has its own pair (see Colors). No `cursor-pointer` on desktop chrome.
- **Applied filter:** a `FilterChip` whose filter is applied (`active`) carries a wash and border of `primary`, so applied filters read at a glance in any theme. Hovering a chip, applied or not, deepens its fill and never changes its border; only text fields change their border on hover.
- **Focus:** every interactive element carries `FOCUS_RING` (`~/components/ui/focus`: `outline-none focus-visible:ring-2 focus-visible:ring-ring/30`); the sidebar uses the same ring in `sidebar-ring/30`. Text fields keep border-only focus (`border-input-focus`, also the bottom border of `InputGroup variant="flush"`). Never `outline-none` without a replacement.
- **Disabled:** `opacity-50`, nothing else.
- **Pending:** `<Button pending>` disables the button and puts the spinner in place of its leading icon. No `animate-spin` outside `Spinner`.
- **Tooltip:** every icon-only button has `aria-label` and `tooltip="Label"` on `Button`. No native `title=`.
- **Motion:** rows and menu items change instantly; controls use `transition-colors` with no `duration-*`. Animate colour, opacity and transforms only (`Progress` scales its bar), never `transition-all`. The three layout exceptions are the sidebar collapse, a collapsible panel's height and a stacked toast's height (a toast behind a shorter one would otherwise show under it; a transform cannot clip it).

## Components

Compose from `apps/desktop/src/components/ui/` and the shared components below, never raw HTML where one of them exists (`Kbd`, `Separator`, `Progress`, `Spinner`, `Alert`, `Badge`, `Card`); import `@ui-sdk/*` only inside `components/ui/`. Record primitive extensions in `apps/desktop/src/components/ui/README.md`.

- **Page:** `PageHeader` (`PageHeaderTitle`, `PageHeaderSubtitle`, `PageHeaderActions`) is the bar of every list and workbench view (Data, Metrics, Community, Connectors, History, Table, SQL); these views have no `<h1>` in the body. Beside the one `variant="default"` action, the rest are `outline` or `ghost`. The bar holds nothing but the title, its `PageHeaderSubtitle` (which draws its own "·" separator: never paste one) and those actions. `PageTitle` (`~/components/page-title`) is the only in-body title, for document pages (dashboard, explore, metric detail, community connector). `PageBody` (`~/components/page-body`, `width="wide" | "prose" | "full"`) is the only page shell.
- **Sections:** `Section` (`~/components/section`) is the only section heading and `SectionTitle`, from the same file, the only 14px title where a pane, panel or dialog section lays out its own header; `GroupLabel` (`~/components/group-label`) the only group label.
- **Containers:** `Panel` (`PanelHeader`, `PanelFooter`) frames anything holding rows or a grid; `Card` is a free-standing tile (score card, widget), never a `Card` with its padding undone. `PanelNotice` (`~/components/panel-notice`) is the edge-to-edge tinted strip inside a `Panel`.
- **Rows:** `ItemButton` is the clickable list row: `size="list"` (36px, in-page lists), `size="row"` (28px, menus, popovers, rails and side panels) or `size="sm"` (two lines, in both), `selected`, and `trailing` for an action revealed on hover and focus. A row that holds its own controls (a toggle, a badge with a tooltip) is `ItemRow`, the same row with the click target laid under its content, where links, buttons and tooltip triggers still take the pointer; `flush` runs it to a `Panel`'s edges. No raw `<button>` rows and no wrapper element to host a trailing action. `TableRow` for tabular data.
- **Switching views:** `TabsList variant="bar"` (`size="sm"` inside dense panels), counts in `TabCount`. `ChipGroup` only for value pickers in editor side panels; never `CHIP_CLASS` on tabs.
- **Buttons:** `default` (one per view), `outline`, `ghost`, `destructive`, `secondary`, and the text variants `plain` / `text` / `link` with `size="inline"`. Agent-powered actions lead with `<AgentIcon />` and a plain verb.
- **Status:** `Status` (`~/components/status`: `tone`, `label`, `pending`), never dot, pill, tinted text and tinted box stacked. Live work is the one exception, because it is the only state that moves: a table being read takes a `Spinner` in its icon slot and a `bg-info/6` wash, "Syncing…" or its partition count in the trailing column in place of the updated time; its sub-tables take the wash alone; and its source `Panel` runs the sync bar (`data-sync-bar`) along its top edge. `Badge` is 20px, 11px, weight 400; `mono` for code-like values.
- **Empty:** `Empty` (`variant="default" | "bordered" | "dashed"`, `size="sm"` inside panels and popovers) with an icon and at most one action.
- **Dialogs:** `DialogContent size="sm" | "md" | "lg" | "xl"`. Deleting is confirmed with `ConfirmDeleteDialog` (`~/components/confirm-delete-dialog`).
- **Small parts:** `SearchField` (`~/components/search-field`, placeholder `Search <things>…`), `BackButton`, `Shortcut` (`keys="Mod-K"`), `KeyValueRow`, `PopoverContent variant="default" | "list"`, `InputGroup`, `Field*`, `Kbd`, `Spinner`, `Separator`, `Progress`.
- **`className` only places:** this holds on `Button`, `Badge`, `ItemButton`, `Input`, `SelectTrigger`, `TabsList`, `TabsTrigger`, `DialogTitle`, `DropdownMenuItem` and siblings, `Kbd`, `Card`, `Panel` and `Empty`, through `cn` from `~/lib/cn`. It never sets height, text size, weight, colour, background, radius, padding or shadow. Take the nearest existing variant before adding one.
- **UI SDK specifics:** `render={<Button />}` (never Radix `asChild`); `@import "@ui-sdk/core/layer.css";` line 1 of `styles/app.css`; `data-closed:fill-mode-forwards` with `data-closed:animate-out`; `multiple` on `ToggleGroup`; `checked="indeterminate"` on `Checkbox`; `data-[selected]:` for boolean states; `select-none` chrome with `select-text` via `data-slot`.
- **Proof:** verify visual changes in the running app with `bun run proof` (`gridlines`, `specimen`).

## Copy

- "New X" for things created in place (metric, dashboard, theme, token); "Add X" for things brought in from outside (source, filter, checks). No article in a button or in the title of the dialog it opens.
- One label per action: "Sync now", "Stop sync", "Resync…". A trailing "…" only when a dialog needs more input.
- Relative time is `timeAgo(…, 'narrow')` ("5d ago") in rows, cards and meta lines; `'long'` only in sentences.
