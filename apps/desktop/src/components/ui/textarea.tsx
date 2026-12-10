import * as React from 'react'
import { cn } from '~/lib/cn'

function Textarea({ className, ...props }: React.ComponentProps<'textarea'>) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        'flex field-sizing-content min-h-16 w-full resize-none rounded-md border border-input bg-input/20 px-3 py-2 text-ui/relaxed transition-colors outline-none placeholder:text-faint-foreground hover:not-focus-visible:not-disabled:not-aria-invalid:border-input-hover focus-visible:not-aria-invalid:border-input-focus disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive/60 focus-visible:aria-invalid:border-destructive dark:bg-input/30 dark:aria-invalid:border-destructive/50 dark:focus-visible:aria-invalid:border-destructive',
        className,
      )}
      {...props}
    />
  )
}

export { Textarea }
