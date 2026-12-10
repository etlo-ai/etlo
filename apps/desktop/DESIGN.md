# Etlo Design System (judgment calls)

Mechanical token, typography, spacing-ladder, icon, and primitive checks are enforced by `etlo/design-values`, `etlo/ui-components`, `etlo/type-scale`, `etlo/etlo-icons`, and `colors.test.ts`. Follow these design decisions:

## The ten decisions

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

## Copy & layout judgment calls
- **Copy:** "New X" for things created in place; "Add X" for things brought in from outside. No article in a button or dialog title. Trailing `…` only when a dialog needs more input. Search inputs use `SearchField` (`~/components/search-field`, placeholder `Search <things>…`).
- **One padding per level:** page gutter, then frame, then row; no padded box inside a padded box.
- **Heading proximity:** gap above a section heading (24px) is at least twice the gap below it (12px).
- **Relative time:** `timeAgo(…, 'narrow')` in rows/cards/meta lines; `'long'` only in sentences.
