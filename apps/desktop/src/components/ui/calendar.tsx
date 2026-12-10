import type * as React from 'react'
import * as CalendarPrimitive from '@ui-sdk/react/calendar'
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon } from 'lucide-react'
import { buttonVariants, type Button } from '~/components/ui/button'
import { cn } from '~/lib/cn'

function Calendar({
  className,
  months = 1,
  showOutsideDays = true,
  captionLayout = 'label',
  buttonVariant = 'ghost',
  weekdayFormat,
  children,
  ...props
}: React.ComponentProps<typeof CalendarPrimitive.Calendar> & {
  captionLayout?: 'label' | 'dropdown'
  buttonVariant?: React.ComponentProps<typeof Button>['variant']
}) {
  return (
    <CalendarPrimitive.Calendar
      months={months}
      showOutsideDays={showOutsideDays}
      weekdayFormat={weekdayFormat}
      className={cn(
        'group/calendar w-fit bg-background p-3 [--cell-radius:var(--radius-md)] [--cell-size:--spacing(6)] in-data-[slot=card-content]:bg-transparent in-data-[slot=popover-content]:bg-transparent',
        className,
      )}
      {...props}
    >
      {children ?? (
        <div className="relative flex flex-col gap-4 md:flex-row">
          <div className="absolute inset-x-0 top-0 flex w-full items-center justify-between gap-1">
            <CalendarPrimitive.CalendarPrevious
              className={cn(
                buttonVariants({ variant: buttonVariant }),
                'z-10 size-(--cell-size) p-0 select-none data-disabled:opacity-50',
              )}
            >
              <ChevronLeftIcon />
            </CalendarPrimitive.CalendarPrevious>
            <CalendarPrimitive.CalendarNext
              className={cn(
                buttonVariants({ variant: buttonVariant }),
                'z-10 size-(--cell-size) p-0 select-none data-disabled:opacity-50',
              )}
            >
              <ChevronRightIcon />
            </CalendarPrimitive.CalendarNext>
          </div>
          {Array.from({ length: months }, (_, offset) => (
            <CalendarMonth
              key={offset}
              offset={offset}
              months={months}
              captionLayout={captionLayout}
              shortWeekdays={weekdayFormat === undefined}
            />
          ))}
        </div>
      )}
    </CalendarPrimitive.Calendar>
  )
}

function CalendarMonth({
  offset,
  months,
  captionLayout,
  shortWeekdays,
}: {
  offset: number
  months: number
  captionLayout: 'label' | 'dropdown'
  shortWeekdays: boolean
}) {
  return (
    <CalendarPrimitive.CalendarGrid offset={offset} className="w-full border-collapse">
      {(grid) => (
        <>
          <caption className="mb-4">
            <div className="flex h-(--cell-size) w-full items-center justify-center px-(--cell-size)">
              {captionLayout === 'dropdown' && offset === 0 ? (
                <span className="flex h-(--cell-size) w-full items-center justify-center gap-1.5 text-ui font-medium">
                  <CalendarDropdown kind="month" />
                  <CalendarDropdown kind="year" />
                </span>
              ) : offset === 0 ? (
                <CalendarPrimitive.CalendarHeading
                  className={cn('text-ui font-medium select-none', months > 1 && 'sr-only')}
                />
              ) : null}
              {months > 1 && captionLayout === 'label' && (
                <span aria-hidden="true" className="text-ui font-medium select-none">
                  {grid.label}
                </span>
              )}
            </div>
          </caption>
          <CalendarPrimitive.CalendarWeekdays className="[&>tr]:flex">
            {(index) => (
              <CalendarPrimitive.CalendarWeekday
                index={index}
                className="flex-1 rounded-(--cell-radius) text-xs font-normal text-muted-foreground select-none"
              >
                {shortWeekdays ? (state) => state.label.slice(0, 2) : undefined}
              </CalendarPrimitive.CalendarWeekday>
            )}
          </CalendarPrimitive.CalendarWeekdays>
          <CalendarPrimitive.CalendarWeeks className="[&>tr]:mt-2 [&>tr]:flex [&>tr]:w-full [&>tr>td]:flex-1">
            {(cell) => <CalendarDay value={cell.date} />}
          </CalendarPrimitive.CalendarWeeks>
        </>
      )}
    </CalendarPrimitive.CalendarGrid>
  )
}

function CalendarDropdown({ kind }: { kind: 'month' | 'year' }) {
  const Select =
    kind === 'month' ? CalendarPrimitive.CalendarMonthSelect : CalendarPrimitive.CalendarYearSelect

  return (
    <Select
      aria-label={kind === 'month' ? 'Month' : 'Year'}
      className="absolute inset-0 bg-popover opacity-0"
      render={(props, state) => (
        <span className="relative rounded-(--cell-radius) border border-input transition-colors has-focus:border-input-focus [&:hover:not(:has(:focus))]:border-input-hover">
          <select {...props} />
          <span
            aria-hidden="true"
            className="flex h-7 items-center gap-1 rounded-(--cell-radius) bg-input/20 pr-1.5 pl-2 text-ui font-medium select-none dark:bg-input/30 [&>svg]:size-3.5 [&>svg]:text-muted-foreground"
          >
            {state.options.find((option) => option.value === state.value)?.label ?? state.value}
            <ChevronDownIcon className="size-4" />
          </span>
        </span>
      )}
    />
  )
}

function CalendarDay({
  className,
  children,
  ...props
}: React.ComponentProps<typeof CalendarPrimitive.CalendarDay>) {
  return (
    <CalendarPrimitive.CalendarDay
      className={cn(
        'group/day relative aspect-square h-full w-full rounded-(--cell-radius) p-0 text-center outline-none select-none',
        '[&:first-child[data-selected]>span]:rounded-l-(--cell-radius) [&:last-child[data-selected]>span]:rounded-r-(--cell-radius)',
        'data-range-start:isolate data-range-start:z-0 data-range-start:rounded-l-(--cell-radius) data-range-start:bg-muted data-range-start:after:absolute data-range-start:after:inset-y-0 data-range-start:after:right-0 data-range-start:after:w-4 data-range-start:after:bg-muted',
        'data-range-middle:rounded-none',
        'data-range-end:isolate data-range-end:z-0 data-range-end:rounded-r-(--cell-radius) data-range-end:bg-muted data-range-end:after:absolute data-range-end:after:inset-y-0 data-range-end:after:left-0 data-range-end:after:w-4 data-range-end:after:bg-muted',
        'data-unavailable:line-through data-disabled:text-muted-foreground data-disabled:opacity-50',
        className,
      )}
      {...props}
    >
      {(state) => {
        const isRange = state.rangeStart || state.rangeEnd || state.inRange
        const isMiddle = state.inRange && !state.rangeStart && !state.rangeEnd
        const isEndpoint = (isRange || state.selected) && !isMiddle

        return (
          <span
            data-selected-single={state.selected && !isRange}
            data-range-start={state.rangeStart}
            data-range-end={state.rangeEnd}
            data-range-middle={isMiddle}
            className={cn(
              buttonVariants({ variant: 'ghost', size: 'icon' }),
              (state.outside || state.disabled) && !isEndpoint ? 'text-muted-foreground' : 'text-foreground',
              state.today && !isEndpoint && 'inset-ring inset-ring-border',
              'relative isolate z-10 flex aspect-square size-auto w-full min-w-(--cell-size) flex-col gap-1 border-0 leading-none font-normal group-focus-visible/day:relative group-focus-visible/day:z-10 group-focus-visible/day:border-ring group-focus-visible/day:ring-2 group-focus-visible/day:ring-ring/30 data-[range-end=true]:rounded-(--cell-radius) data-[range-end=true]:rounded-r-(--cell-radius) data-[range-end=true]:bg-primary data-[range-end=true]:text-primary-foreground data-[range-end=true]:hover:bg-primary data-[range-end=true]:hover:text-primary-foreground data-[range-middle=true]:rounded-none data-[range-middle=true]:bg-muted data-[range-middle=true]:text-foreground data-[range-start=true]:rounded-(--cell-radius) data-[range-start=true]:rounded-l-(--cell-radius) data-[range-start=true]:bg-primary data-[range-start=true]:text-primary-foreground data-[range-start=true]:hover:bg-primary data-[range-start=true]:hover:text-primary-foreground data-[selected-single=true]:bg-primary data-[selected-single=true]:text-primary-foreground data-[selected-single=true]:hover:bg-primary data-[selected-single=true]:hover:text-primary-foreground [&>span]:text-xs [&>span]:opacity-70',
            )}
          >
            {typeof children === 'function' ? children(state) : (children ?? state.label)}
          </span>
        )
      }}
    </CalendarPrimitive.CalendarDay>
  )
}

export { Calendar, CalendarDay }
