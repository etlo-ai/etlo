import { colorParts, colorText, type ColorParts } from '@etlo/theme'
import { createColorFieldStore, displayedColorText } from '~/components/color-field-store'
import { FOCUS_RING } from '~/components/ui/focus'
import { Input } from '~/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '~/components/ui/popover'
import { Slider } from '~/components/ui/slider'
import { cn } from '~/lib/cn'
import { useLocalStore, useStore } from '~/lib/effect-store'

const MAX_CHROMA = 0.37

interface ColorFieldProps {
  value: string
  onChange: (color: string) => void
  'aria-label': string
  drawn?: string
  translucent?: boolean
  layout?: 'field' | 'swatch'
}

function Tracks({
  parts,
  onPick,
  label,
}: {
  parts: ColorParts
  onPick: (parts: ColorParts) => void
  label: string
}) {
  const { l, c, h } = parts
  return (
    <div className="flex flex-col gap-3">
      <Slider
        aria-label={`${label} lightness`}
        value={l}
        min={0}
        max={1}
        step={0.001}
        onValueChange={(next) => onPick({ ...parts, l: next })}
        track={`linear-gradient(to right in oklch, oklch(0 ${c} ${h}), oklch(1 ${c} ${h}))`}
      />
      <Slider
        aria-label={`${label} chroma`}
        value={Math.min(c, MAX_CHROMA)}
        min={0}
        max={MAX_CHROMA}
        step={0.001}
        onValueChange={(next) => onPick({ ...parts, c: next })}
        track={`linear-gradient(to right in oklch, oklch(${l} 0 ${h}), oklch(${l} ${MAX_CHROMA} ${h}))`}
      />
      <Slider
        aria-label={`${label} hue`}
        value={h}
        min={0}
        max={360}
        step={0.1}
        onValueChange={(next) => onPick({ ...parts, h: next })}
        track={`linear-gradient(to right in oklch longer hue, oklch(${l} ${c} 0), oklch(${l} ${c} 360))`}
      />
    </div>
  )
}

export function ColorField({
  value,
  onChange,
  'aria-label': label,
  drawn = value,
  translucent = false,
  layout = 'field',
}: ColorFieldProps) {
  const store = useLocalStore(createColorFieldStore)
  const typed = useStore(store)
  const text = displayedColorText(typed, value)
  const parts = colorParts(value, { translucent }) ?? { l: 0.5, c: 0, h: 0 }
  const field = (
    <Input
      aria-label={label}
      value={text}
      spellCheck={false}
      aria-invalid={colorParts(text, { translucent }) === undefined}
      className="font-mono"
      onChange={(event) => store.edit(event.target.value, { translucent, onChange })}
      onBlur={store.blur}
    />
  )
  return (
    <div className="flex items-center gap-2">
      <Popover>
        <PopoverTrigger
          aria-label={`Pick ${label}`}
          className={cn(FOCUS_RING, 'ring-border size-7.5 shrink-0 rounded-md ring-1 ring-inset')}
          style={{ background: drawn }}
        />
        <PopoverContent side="left" align="start" className="w-64">
          {layout === 'swatch' && field}
          <Tracks parts={parts} onPick={(next) => onChange(colorText(next))} label={label} />
        </PopoverContent>
      </Popover>
      {layout === 'field' && field}
    </div>
  )
}
