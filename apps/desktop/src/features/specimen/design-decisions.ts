export type DecisionNumber = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10

export interface Decision {
  readonly number: DecisionNumber
  readonly name: string
  readonly rule: string
}

export const DECISIONS: readonly Decision[] = [
  {
    number: 1,
    name: 'Ink carries hierarchy',
    rule: 'Three ink levels (`text-foreground`, `text-muted-foreground`, `text-faint-foreground`), four chrome sizes (11, 12, 13, 14px) plus the 24px document title, two weights (400, 500). Importance is a step of ink, never a bigger size.',
  },
  {
    number: 2,
    name: 'Two lines, two fills',
    rule: '`border-border` frames a thing and `border-divider` separates what is inside it. `bg-subtle` is hover and header strips, `bg-muted` is selected and pressed. No opacity modifier on a neutral.',
  },
  {
    number: 3,
    name: 'One spacing ladder, one job per step',
    rule: '2 label to help, 4 popup padding, 6 icon to label, 8 siblings, 12 groups and heading to content, 16 inside a frame, 24 gutters and sections, 32 title to first section, 48 empty states.',
  },
  {
    number: 4,
    name: 'Two densities',
    rule: 'In the page body, controls are 30px and rows 36px. Inside menus, popovers, rails and side panels, controls are 24px and rows 28px. A menu takes the density of where it opens from: 28px rows from inside a page (a row\'s menu, a select, a context menu), 36px rows (`size="lg"`) from the app frame (the account and connection menus).',
  },
  {
    number: 5,
    name: 'Three levels of depth',
    rule: "On the page, `Panel` frames rows and `Card` is a separate tile (both `rounded-xl`). A popup is `POPUP_SURFACE`, a modal `MODAL_SURFACE`. Only floating layers cast shadows; the one exception is a card's soft 1px shadow in light themes.",
  },
  {
    number: 6,
    name: 'One page skeleton',
    rule: 'A list or workbench view is the 48px `PageHeader` (title and at most one filled action; no subtitle describing the view), then one toolbar row (tabs, search, filters), then `Section`s in the centred column. A document page keeps the same 48px bar, holding only a labelled `BackButton` (`← Metrics`) where the list title sat, with `PageTitle` over its content below. Back never floats in the page body.',
  },
  {
    number: 7,
    name: 'Say a fact once',
    rule: 'One `Status` per row, one title per view, one count per list. Colour marks a state only beside a label or icon that says the same thing.',
  },
  {
    number: 8,
    name: 'One component per job',
    rule: 'If a shared part fits, use it as it is; `className` only places it (margin, flex or grid placement, width, truncation). A look it lacks becomes a variant on the primitive.',
  },
  {
    number: 9,
    name: 'One set of states',
    rule: 'Hover `bg-subtle` (instant on rows), selected `bg-muted`, focus `FOCUS_RING`, disabled 50%, pending a spinner inside the button with its label unchanged. Nothing animates longer than 200ms.',
  },
  {
    number: 10,
    name: 'One place for feedback per scope',
    rule: 'A view that failed to load is `Empty` with a retry; a failure inside a loaded view is `Alert`; inside a `Panel` it is `PanelNotice`; a failed action is a toast; loading is a `Skeleton` in the final shape.',
  },
]

export const TIE_BREAKER = {
  name: 'When two of them pull apart, keep the air and the depth',
  rule: 'streamlining changes which values exist, never how roomy a page is. Do not shrink a height, a padding or a gap, do not merge tiles into one frame, and snap off-ladder spacing up. Where this file is silent, copy the nearest existing view and record the gap in `components/ui/README.md` rather than inventing a value.',
} as const

export interface LadderStep {
  readonly px: 2 | 4 | 6 | 8 | 12 | 16 | 24 | 32 | 48
  readonly job: string
}

export const SPACING_LADDER: readonly LadderStep[] = [
  { px: 2, job: 'label to help' },
  { px: 4, job: 'popup padding' },
  { px: 6, job: 'icon to label' },
  { px: 8, job: 'siblings' },
  { px: 12, job: 'groups and heading to content' },
  { px: 16, job: 'inside a frame' },
  { px: 24, job: 'gutters and sections' },
  { px: 32, job: 'title to first section' },
  { px: 48, job: 'empty states' },
]

export function decisionOf(number: DecisionNumber): Decision {
  const found = DECISIONS.find((decision) => decision.number === number)
  if (!found) throw new Error(`No design decision ${number}; add it to design-decisions.ts.`)
  return found
}
