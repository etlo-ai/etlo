import { FOCUS_RING } from '~/components/ui/focus'
import { cn } from '~/lib/cn'

export const BOXED_STEP =
  'bg-subtle border-border my-0.5 flex w-full flex-col rounded-xl border p-3 [--text-xs:0.75rem] text-xs/relaxed'

export const STEP_COLLAPSIBLE =
  'h-(--collapsible-panel-height) overflow-hidden transition-[height,opacity] duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] data-ending-style:h-0 data-ending-style:opacity-0 data-starting-style:h-0 data-starting-style:opacity-0'

export const STEP_DISCLOSURE = cn(
  FOCUS_RING,
  'text-muted-foreground hover:text-foreground flex min-w-0 items-center gap-1.5 rounded-sm text-left',
)

export const STEP_QUOTE = 'border-destructive/40 text-muted-foreground border-l-2 pl-3 break-words'
