import type { KeyboardEvent, Ref } from 'react'
import { SearchIcon, XIcon } from 'lucide-react'
import { Shortcut } from '~/components/shortcut'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '~/components/ui/input-group'
import { cn } from '~/lib/cn'

interface SearchFieldProps {
  value: string
  onValueChange: (value: string) => void
  placeholder: string
  'aria-label': string
  shortcut?: string
  className?: string
  ref?: Ref<HTMLInputElement>
  onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void
}

function focusFieldOf(control: HTMLElement) {
  control.closest('[data-slot="input-group"]')?.querySelector('input')?.focus()
}

export function SearchField({
  value,
  onValueChange,
  placeholder,
  'aria-label': ariaLabel,
  shortcut,
  className,
  ref,
  onKeyDown,
}: SearchFieldProps) {
  const hasValue = value !== ''
  return (
    <InputGroup data-search-field className={cn('w-64', className)}>
      <InputGroupAddon>
        <SearchIcon />
      </InputGroupAddon>
      <InputGroupInput
        ref={ref}
        aria-label={ariaLabel}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onValueChange(event.target.value)}
        onKeyDown={(event) => {
          onKeyDown?.(event)
          if (event.key !== 'Escape' || !hasValue || event.defaultPrevented) return
          event.preventDefault()
          event.stopPropagation()
          onValueChange('')
        }}
      />
      {hasValue && (
        <InputGroupAddon align="inline-end">
          <InputGroupButton
            size="icon-xs"
            aria-label="Clear search"
            tooltip="Clear search"
            onClick={(event) => {
              onValueChange('')
              focusFieldOf(event.currentTarget)
            }}
          >
            <XIcon />
          </InputGroupButton>
        </InputGroupAddon>
      )}
      {!hasValue && shortcut !== undefined && (
        <InputGroupAddon align="inline-end">
          <Shortcut keys={shortcut} />
        </InputGroupAddon>
      )}
    </InputGroup>
  )
}
