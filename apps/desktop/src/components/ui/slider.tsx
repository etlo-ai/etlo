import type { CSSProperties } from 'react'
import {
  Slider as SliderPrimitive,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from '@ui-sdk/react/slider'
import { cn } from '~/lib/cn'

interface SliderProps {
  value: number
  min: number
  max: number
  step: number
  onValueChange: (value: number) => void
  'aria-label': string
  track?: string
  className?: string
}

export function Slider({ value, min, max, step, onValueChange, track, className, ...props }: SliderProps) {
  const trackStyle: CSSProperties | undefined = track ? { background: track } : undefined
  return (
    <SliderPrimitive
      value={value}
      min={min}
      max={max}
      step={step}
      onValueChange={(next) => onValueChange(Array.isArray(next) ? (next[0] ?? value) : next)}
      className={cn('w-full touch-none select-none', className)}
    >
      <SliderControl className="flex h-5 w-full items-center">
        <SliderTrack
          className={cn(
            'relative h-2.5 w-full rounded-full ring-1 ring-border ring-inset',
            !track && 'bg-muted',
          )}
          style={trackStyle}
        >
          {!track && <SliderIndicator className="h-full rounded-full bg-primary" />}
          <SliderThumb
            aria-label={props['aria-label']}
            className={cn(
              'border-background ring-foreground/40 has-[:focus-visible]:ring-ring/30 size-4 rounded-full border-2 shadow-sm ring-1 outline-none has-[:focus-visible]:ring-2',
              track ? 'bg-transparent' : 'bg-primary',
            )}
          />
        </SliderTrack>
      </SliderControl>
    </SliderPrimitive>
  )
}
