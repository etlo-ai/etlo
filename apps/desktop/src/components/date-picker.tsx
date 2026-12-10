import { CalendarIcon } from '~/components/icons'
import { createDatePickerStore } from '~/components/date-picker-store'
import { Button } from '~/components/ui/button'
import { Calendar } from '~/components/ui/calendar'
import { Popover, PopoverContent, PopoverTrigger } from '~/components/ui/popover'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { formatCalendarDay } from '~/lib/format'
import { cn } from '~/lib/cn'

export function toDay(date: Date) {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function fromDay(day: string): Date | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day)
  return match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : undefined
}

export function DatePicker({
  value,
  onChange,
  placeholder = 'Pick a date',
  autoFocus,
  className,
  'aria-label': ariaLabel,
}: {
  value: string
  onChange: (day: string) => void
  placeholder?: string
  autoFocus?: boolean
  className?: string
  'aria-label'?: string
}) {
  const store = useLocalStore(createDatePickerStore)
  const open = useStore(store)
  const selected = fromDay(value)
  return (
    <Popover open={open} onOpenChange={store.setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="outline"
            autoFocus={autoFocus}
            aria-label={ariaLabel}
            className={cn('min-w-0 flex-1 justify-start', className)}
          >
            <CalendarIcon data-icon="inline-start" />
            <span className={cn('truncate', !selected && 'text-faint-foreground')}>
              {selected ? formatCalendarDay(selected) : placeholder}
            </span>
          </Button>
        }
      />
      <PopoverContent variant="list" align="start" className="w-auto">
        <Calendar
          mode="single"
          deselectable
          value={selected ? value : null}
          defaultMonth={selected ? value.slice(0, 7) : undefined}
          onValueChange={(next) => store.pick(typeof next === 'string' ? next : '', onChange)}
        />
      </PopoverContent>
    </Popover>
  )
}
