import type * as React from 'react'
import * as ProgressPrimitive from '@ui-sdk/react/progress'
import { cn } from '~/lib/cn'

function Progress({
  className,
  children,
  ...props
}: React.ComponentProps<typeof ProgressPrimitive.Progress>) {
  return (
    <ProgressPrimitive.Progress className={cn('flex w-full flex-col gap-1.5', className)} {...props}>
      {children ?? (
        <ProgressTrack>
          <ProgressIndicator />
        </ProgressTrack>
      )}
    </ProgressPrimitive.Progress>
  )
}

function ProgressTrack({
  className,
  ...props
}: React.ComponentProps<typeof ProgressPrimitive.ProgressTrack>) {
  return (
    <ProgressPrimitive.ProgressTrack
      className={cn('bg-muted relative h-1 w-full overflow-hidden rounded-full', className)}
      {...props}
    />
  )
}

function ProgressIndicator({
  className,
  ...props
}: React.ComponentProps<typeof ProgressPrimitive.ProgressIndicator>) {
  return (
    <ProgressPrimitive.ProgressIndicator
      className={cn(
        'h-full origin-left bg-primary transition-transform not-data-indeterminate:w-full! not-data-indeterminate:scale-x-(--progress-value) data-indeterminate:w-1/3 data-indeterminate:animate-pulse rtl:origin-right',
        className,
      )}
      {...props}
    />
  )
}

function ProgressLabel({
  className,
  ...props
}: React.ComponentProps<typeof ProgressPrimitive.ProgressLabel>) {
  return (
    <ProgressPrimitive.ProgressLabel
      className={cn('text-foreground text-xs font-medium', className)}
      {...props}
    />
  )
}

function ProgressValue({
  className,
  ...props
}: React.ComponentProps<typeof ProgressPrimitive.ProgressValue>) {
  return (
    <ProgressPrimitive.ProgressValue
      className={cn('text-muted-foreground text-xs tabular-nums', className)}
      {...props}
    />
  )
}

export { Progress, ProgressIndicator, ProgressLabel, ProgressTrack, ProgressValue }
