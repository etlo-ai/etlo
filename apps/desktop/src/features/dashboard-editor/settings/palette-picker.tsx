import { CHIP_CLASS } from '~/components/ui/chip-group'
import { SwatchStrip } from '~/components/ui/swatch'
import { ToggleGroup, ToggleGroupItem } from '~/components/ui/toggle-group'
import { CHART_COLORS, PALETTE_IDS, PALETTES, paletteScope } from '~/features/dashboard/widgets/palettes'
import type { WidgetData, WidgetDef, WidgetPalette } from '~/lib/engine'
import { cn } from '~/lib/cn'

export function PaletteSwatches({ palette, className }: { palette: WidgetPalette; className?: string }) {
  return (
    <span {...paletteScope(palette)} className="contents">
      <SwatchStrip colors={CHART_COLORS} className={className} />
    </span>
  )
}

export const paletteOf = (widget: WidgetDef): WidgetPalette => widget.palette ?? 'default'

const PALETTE_COLOR = /^chart-[1-5]$/

export function palettePatch(palette: WidgetPalette, widget: WidgetDef): Partial<WidgetDef> {
  const patch: Partial<WidgetDef> = { palette: palette === 'default' ? undefined : palette }
  const columns = Object.entries(widget.columns ?? {})
  if (!columns.some(([, column]) => column.color && !PALETTE_COLOR.test(column.color))) return patch
  const kept = columns.flatMap(([name, { color, ...rest }]) => {
    const column = color && PALETTE_COLOR.test(color) ? { ...rest, color } : rest
    return Object.keys(column).length > 0 ? [[name, column] as const] : []
  })
  return { ...patch, columns: Object.fromEntries(kept) }
}

export function sliceCount(widget: WidgetDef, data: WidgetData | undefined) {
  return widget.type === 'pie' ? data?.result?.rows.length : undefined
}

export function PalettePicker({
  value,
  onValueChange,
  slices,
}: {
  value: WidgetPalette
  onValueChange: (palette: WidgetPalette) => void
  slices?: number
}) {
  const shades = CHART_COLORS.length
  const tooMany = slices !== undefined && slices > shades
  return (
    <>
      <PaletteCards value={value} onValueChange={onValueChange} setAsideTonal={tooMany} />
      {tooMany && (
        <p className="text-muted-foreground text-xs">
          {`This pie has ${slices} slices and a tonal set ${shades} shades: slices past the ${shades}th take other colors and break its order.`}
        </p>
      )}
    </>
  )
}

function PaletteCards({
  value,
  onValueChange,
  setAsideTonal,
}: {
  value: WidgetPalette
  onValueChange: (palette: WidgetPalette) => void
  setAsideTonal: boolean
}) {
  return (
    <ToggleGroup
      aria-label="Palette"
      value={[value]}
      onValueChange={(next) => {
        // UI SDK: pressing the pressed card again gives an empty `next`, which leaves the palette as it is.
        const [picked] = next
        if (picked !== undefined) onValueChange(picked as WidgetPalette)
      }}
      spacing={2}
      className="grid w-full grid-cols-2"
    >
      {PALETTE_IDS.map((id) => {
        const { name, tonal } = PALETTES[id]
        const setAside = setAsideTonal && tonal
        return (
          <ToggleGroupItem
            key={id}
            value={id}
            aria-label={name}
            data-set-aside={setAside ? '' : undefined}
            className={cn(CHIP_CLASS, 'flex h-auto flex-col items-stretch gap-2 p-3 text-left')}
          >
            <PaletteSwatches palette={id} className={setAside ? 'opacity-50' : undefined} />
            <span
              className={cn(
                'flex items-center justify-between text-xs font-medium',
                setAside && 'text-faint-foreground',
              )}
            >
              {name}
              {tonal && <span className="text-muted-foreground font-normal">Tonal</span>}
            </span>
          </ToggleGroupItem>
        )
      })}
    </ToggleGroup>
  )
}
