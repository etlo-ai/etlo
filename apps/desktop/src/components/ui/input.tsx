import * as React from 'react'
import { Input as InputPrimitive } from '@ui-sdk/react/input'
import { cn } from '~/lib/cn'

function Input({
  className,
  size = 'default',
  type,
  ...props
}: Omit<React.ComponentProps<typeof InputPrimitive>, 'size'> & {
  size?: 'sm' | 'default'
}) {
  return (
    <InputPrimitive
      type={type}
      data-size={size}
      className={cn(
        'w-full min-w-0 rounded-md border border-input bg-input/20 py-0.5 text-ui transition-colors outline-none data-[size=default]:h-7.5 data-[size=default]:px-3 data-[size=sm]:h-6 data-[size=sm]:px-2 file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-xs file:font-medium file:text-foreground placeholder:text-faint-foreground hover:not-aria-invalid:border-input-hover focus-visible:not-aria-invalid:border-input-focus disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive/60 focus-visible:aria-invalid:border-destructive dark:bg-input/30 dark:aria-invalid:border-destructive/50 dark:focus-visible:aria-invalid:border-destructive',
        className,
      )}
      {...props}
    />
  )
}

export { Input }
