import type { StepDirection } from '@etlo/calendar'
import { ChevronLeftIcon, ChevronRightIcon, GlobeIcon, XIcon } from 'lucide-react'
import { Button } from '~/components/ui/button'
import { FILTER_CHIP_SURFACE } from '~/components/ui/filter-chip'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import {
  draftShown,
  filterDraftReducer,
  type FilterDraft,
  type FilterDraftLetGo,
} from '~/features/dashboard/filters/filter-draft-reducer'
import { useDaysNote } from '~/features/dashboard/filters/project-today'
import { useEffectStore, useSelector } from '~/lib/effect-store'
import { cn } from '~/lib/cn'

export function DaysNote() {
  const note = useDaysNote()
  if (note === null) return null
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span />}
        className="text-muted-foreground hover:text-foreground -mr-0.5 inline-flex shrink-0 items-center"
      >
        <GlobeIcon className="size-3.5" aria-hidden />
        <span className="sr-only">{note}</span>
      </TooltipTrigger>
      <TooltipContent side="bottom">{note}</TooltipContent>
    </Tooltip>
  )
}

export function StepButton({
  direction,
  onStep,
  inert = false,
}: {
  direction: StepDirection
  onStep: (direction: StepDirection) => void
  inert?: boolean
}) {
  const back = direction === 'back'
  const name = back ? 'Previous period' : 'Next period'
  return (
    <Button
      variant="outline"
      size="icon"
      className={cn(FILTER_CHIP_SURFACE, back ? 'rounded-r-none' : '-ml-px rounded-l-none')}
      aria-label={inert ? undefined : name}
      aria-hidden={inert || undefined}
      tabIndex={inert ? -1 : undefined}
      tooltip={inert ? undefined : name}
      onClick={() => onStep(direction)}
    >
      {back ? <ChevronLeftIcon /> : <ChevronRightIcon />}
    </Button>
  )
}

export function FilterClearButton({ label, onClear }: { label: string; onClear: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label={`Reset ${label}`}
      tooltip={`Reset ${label}`}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.stopPropagation()
        onClear()
      }}
      className="absolute top-1/2 right-1 z-10 -translate-y-1/2"
    >
      <XIcon />
    </Button>
  )
}

export function useFilterDraft<Entered>(committed: string) {
  const store = useEffectStore(filterDraftReducer<Entered>, (): FilterDraft<Entered> => undefined, {})
  const report = store.dispatch
  const shown = useSelector(store, (draft) => draftShown(draft, committed))
  const enter = (entered: Entered) => report({ type: 'draft-entered', entered, committed })
  const letGo: (event: FilterDraftLetGo) => void = report
  return { shown, enter, letGo }
}
